import { app, WebContentsView, BrowserWindow, session, shell, clipboard, net, Menu, type MenuItemConstructorOptions } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { DatabaseManager } from './db/database';
import type { MediaManager } from './media/media-manager';
import type { SqliteResource } from './db/types';
import { handleDesktopInputEvent } from './shortcuts';

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserEvent =
  | { type: 'loading'; isLoading: boolean; viewId: string }
  | { type: 'navigation'; url: string; title: string; canGoBack: boolean; canGoForward: boolean; viewId: string }
  | { type: 'title'; title: string; viewId: string }
  | { type: 'new-window'; url: string; viewId: string }
  | { type: 'fullscreen'; isFullScreen: boolean; viewId: string }
  | { type: 'error'; errorCode: number; errorDescription: string; validatedURL: string; viewId: string }
  | { type: 'captured'; captureType: 'TEXT' | 'IMAGE' | 'URL'; resource: SqliteResource; title: string; viewId: string }
  | { type: 'capture-error'; error: string; viewId: string }
  | { type: 'new-tab'; url: string; viewId: string };

export function sanitizeNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'about:blank';

  // If already has a scheme
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed;
  }

  // If looks like a domain name (contains a dot and no spaces)
  if (trimmed.includes('.') && !trimmed.includes(' ')) {
    return `https://${trimmed}`;
  }

  // Fallback to web search
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

export interface PooledBrowserView {
  id: string;
  view: WebContentsView;
  currentUrl: string;
  title: string;
  lastAccessed: number;
  workspaceId?: string | null;
  parentNodeId?: string | null;
}

export class DesktopBrowserManager {
  private pool: Map<string, PooledBrowserView> = new Map();
  private activeViewId: string | null = null;
  private activeWorkspaceId: string | null = null;
  private activeParentNodeId: string | null = null;
  private readonly MAX_POOL_SIZE = 4;
  private sessionConfigured = false;
  private lastBounds: BrowserBounds | null = null;
  private windowListenersCleanup: (() => void) | null = null;
  private isVisible = true;
  private isHtmlFullScreen = false;

  constructor(
    private getMainWindow: () => BrowserWindow | null,
    private dbManager?: DatabaseManager,
    private mediaManager?: MediaManager
  ) {}

  public setManagers(dbManager: DatabaseManager, mediaManager: MediaManager) {
    this.dbManager = dbManager;
    this.mediaManager = mediaManager;
  }

  public configureSession() {
    if (this.sessionConfigured || !app.isReady()) return;
    this.sessionConfigured = true;

    const browserSession = session.fromPartition('persist:mindspace_browser');

    // Strip Electron from User-Agent for web compatibility
    const defaultUa = browserSession.getUserAgent();
    const cleanUa = defaultUa.replace(/Electron\/\S+\s?/, '');
    browserSession.setUserAgent(cleanUa);

    browserSession.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen');
    browserSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'fullscreen'));
  }

  public getActiveEntry(): PooledBrowserView | null {
    if (!this.activeViewId) return null;
    return this.pool.get(this.activeViewId) || null;
  }

  public isRegisteredWebContents(webContents: Electron.WebContents): boolean {
    for (const entry of this.pool.values()) {
      if (!entry.view.webContents.isDestroyed() && entry.view.webContents === webContents) {
        return true;
      }
    }
    return false;
  }

  private sendEvent(event: BrowserEvent) {
    const mainWindow = this.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop:browser-event', event);
    }
  }

  private sendNavigationState(entry?: PooledBrowserView | null) {
    const active = entry || this.getActiveEntry();
    if (!active || active.view.webContents.isDestroyed()) return;

    const url = active.view.webContents.getURL() || active.currentUrl;
    const title = active.view.webContents.getTitle() || active.title;
    const canGoBack = active.view.webContents.navigationHistory.canGoBack();
    const canGoForward = active.view.webContents.navigationHistory.canGoForward();
    active.currentUrl = url;
    active.title = title;

    this.sendEvent({
      type: 'navigation',
      url,
      title,
      canGoBack,
      canGoForward,
      viewId: active.id,
    });
  }

  private getEffectiveBounds(bounds: BrowserBounds): BrowserBounds {
    const mainWindow = this.getMainWindow();
    const zoomFactor =
      mainWindow && !mainWindow.isDestroyed()
        ? mainWindow.webContents.getZoomFactor()
        : 1;

    return {
      x: Math.round(bounds.x * zoomFactor),
      y: Math.round(bounds.y * zoomFactor),
      width: Math.max(1, Math.round(bounds.width * zoomFactor)),
      height: Math.max(1, Math.round(bounds.height * zoomFactor)),
    };
  }

  private setupWindowListeners() {
    if (this.windowListenersCleanup) return;
    const mainWindow = this.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;

    const onResizeOrZoom = () => {
      const active = this.getActiveEntry();
      if (!active || active.view.webContents.isDestroyed()) return;

      if (this.isHtmlFullScreen) {
        const { width, height } = mainWindow.getContentBounds();
        active.view.setBounds({ x: 0, y: 0, width, height });
      } else if (this.lastBounds) {
        active.view.setBounds(this.getEffectiveBounds(this.lastBounds));
      }
    };

    mainWindow.webContents.on('zoom-changed', onResizeOrZoom);
    mainWindow.on('resize', onResizeOrZoom);
    mainWindow.on('enter-full-screen', onResizeOrZoom);
    mainWindow.on('leave-full-screen', onResizeOrZoom);

    this.windowListenersCleanup = () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.removeListener('zoom-changed', onResizeOrZoom);
        mainWindow.removeListener('resize', onResizeOrZoom);
        mainWindow.removeListener('enter-full-screen', onResizeOrZoom);
        mainWindow.removeListener('leave-full-screen', onResizeOrZoom);
      }
    };
  }

  private evictOldestIfNeeded(excludeId?: string) {
    if (this.pool.size < this.MAX_POOL_SIZE) return;

    const mainWindow = this.getMainWindow();
    let oldestId: string | null = null;
    let oldestTime = Infinity;

    for (const [id, entry] of this.pool.entries()) {
      if (id !== this.activeViewId && id !== excludeId) {
        if (entry.lastAccessed < oldestTime) {
          oldestTime = entry.lastAccessed;
          oldestId = id;
        }
      }
    }

    if (oldestId) {
      const evicted = this.pool.get(oldestId);
      if (evicted) {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.contentView.removeChildView(evicted.view);
          }
          if (!evicted.view.webContents.isDestroyed()) {
            evicted.view.webContents.close();
          }
        } catch (e) {
          console.warn('[Desktop Browser] Error destroying evicted view:', e);
        }
        this.pool.delete(oldestId);
      }
    }
  }

  private createView(id: string, initialUrl: string): PooledBrowserView {
    this.configureSession();

    const browserPreload = path.join(__dirname, 'browser-preload.cjs');
    const view = new WebContentsView({
      webPreferences: {
        preload: fs.existsSync(browserPreload) ? browserPreload : undefined,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: 'persist:mindspace_browser',
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
      },
    });
    view.setBackgroundColor('#0b0b0b');

    view.webContents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit') return;
      console.warn(`[Desktop Browser] Renderer gone for view ${id}:`, details.reason);
      const pooled = this.pool.get(id);
      if (pooled && pooled.view === view) {
        this.pool.delete(id);
        const mainWindow = this.getMainWindow();
        try {
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.contentView.children.includes(view)) {
            mainWindow.contentView.removeChildView(view);
          }
        } catch {
          // Ignore removal errors on dead view
        }
        if (this.activeViewId === id) {
          this.activeViewId = null;
          this.lastBounds = null;
          if (this.windowListenersCleanup) {
            this.windowListenersCleanup();
            this.windowListenersCleanup = null;
          }
          if (this.isHtmlFullScreen) {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.setFullScreen(false);
            }
            this.isHtmlFullScreen = false;
          }
          this.sendEvent({
            type: 'error',
            errorCode: -1,
            errorDescription: `Page renderer exited (${details.reason})`,
            validatedURL: pooled.currentUrl,
            viewId: id,
          });
        }
      }
    });

    // Centralized shortcut handler (forward shortcuts from embedded webpage to app)
    view.webContents.on('before-input-event', (event, input) => {
      const mainWindow = this.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return;

      if (
        input.type === 'keyDown' &&
        input.key === 'Escape' &&
        !input.control &&
        !input.meta &&
        !input.alt &&
        !input.shift &&
        !this.isHtmlFullScreen
      ) {
        event.preventDefault();
        mainWindow.webContents.send('desktop:shortcut', 'escape-browser');
        mainWindow.webContents.focus();
        return;
      }

      handleDesktopInputEvent(event, input, mainWindow);
    });

    // HTML5 Fullscreen (YouTube, video elements, presentation)
    view.webContents.on('enter-html-full-screen', () => {
      this.isHtmlFullScreen = true;
      const mainWindow = this.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(true);
        const { width, height } = mainWindow.getContentBounds();
        view.setBounds({
          x: 0,
          y: 0,
          width,
          height,
        });
      }
      if (this.activeViewId === id) {
        this.sendEvent({ type: 'fullscreen', isFullScreen: true, viewId: id });
      }
    });

    view.webContents.on('leave-html-full-screen', () => {
      this.isHtmlFullScreen = false;
      const mainWindow = this.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(false);
        if (this.lastBounds) {
          view.setBounds(this.getEffectiveBounds(this.lastBounds));
        }
      }
      if (this.activeViewId === id) {
        this.sendEvent({ type: 'fullscreen', isFullScreen: false, viewId: id });
      }
    });

    // Auto-branching link capture for popups and target="_blank"
    view.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (['http:', 'https:'].includes(parsed.protocol)) {
          this.sendEvent({
            type: 'new-window',
            url: parsed.href,
            viewId: id,
          });
        }
      } catch {
        // Ignore invalid URLs
      }
      return { action: 'deny' };
    });

    // Restrict navigation to http/https; open mailto/tel in system handler
    view.webContents.on('will-navigate', (event, navigationUrl) => {
      try {
        const parsed = new URL(navigationUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          event.preventDefault();
          if (['mailto:', 'tel:'].includes(parsed.protocol)) {
            shell.openExternal(navigationUrl).catch(console.error);
          }
        }
      } catch {
        event.preventDefault();
      }
    });

    // Native Context Menu handling for Rich Capture & standard browser actions
    view.webContents.on('context-menu', (_event, params) => {
      this.handleContextMenu(params, view, id);
    });

    // Lifecycle events forwarded to main window renderer ONLY IF this view is active
    view.webContents.on('did-start-loading', () => {
      if (this.activeViewId === id) {
        this.sendEvent({ type: 'loading', isLoading: true, viewId: id });
      }
    });

    view.webContents.on('did-finish-load', () => {
      if (this.activeViewId === id && !view.webContents.isDestroyed()) {
        if (this.lastBounds && !this.isHtmlFullScreen) {
          view.setBounds(this.getEffectiveBounds(this.lastBounds));
        }
        view.webContents.invalidate();
      }
    });

    view.webContents.on('did-stop-loading', () => {
      const entry = this.pool.get(id);
      if (entry) {
        entry.currentUrl = view.webContents.getURL();
        entry.title = view.webContents.getTitle();
      }
      if (this.activeViewId === id) {
        this.sendEvent({ type: 'loading', isLoading: false, viewId: id });
        this.sendNavigationState(entry);
      }
    });

    view.webContents.on('did-navigate', () => {
      const entry = this.pool.get(id);
      if (entry) {
        entry.currentUrl = view.webContents.getURL();
        entry.title = view.webContents.getTitle();
      }
      if (this.activeViewId === id) {
        this.sendNavigationState(entry);
      }
    });

    view.webContents.on('did-navigate-in-page', () => {
      const entry = this.pool.get(id);
      if (entry) {
        entry.currentUrl = view.webContents.getURL();
        entry.title = view.webContents.getTitle();
      }
      if (this.activeViewId === id) {
        this.sendNavigationState(entry);
      }
    });

    view.webContents.on('page-title-updated', (_event, title) => {
      const entry = this.pool.get(id);
      if (entry) {
        entry.title = title;
      }
      if (this.activeViewId === id) {
        this.sendEvent({ type: 'title', title, viewId: id });
      }
    });

    view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      if (this.activeViewId === id && errorCode !== -3) {
        this.sendEvent({
          type: 'error',
          errorCode,
          errorDescription,
          validatedURL,
          viewId: id,
        });
      }
    });

    const targetUrl = sanitizeNavigationUrl(initialUrl);
    view.webContents.loadURL(targetUrl).catch((err) => {
      console.warn(`[Desktop Browser] Failed to load URL "${targetUrl}":`, err.message);
    });

    const entry: PooledBrowserView = {
      id,
      view,
      currentUrl: targetUrl,
      title: '',
      lastAccessed: Date.now(),
    };

    return entry;
  }

  public setWorkspaceContext(
    viewId: string,
    workspaceId: string | null = null,
    parentNodeId: string | null = null
  ): boolean {
    this.activeWorkspaceId = workspaceId;
    this.activeParentNodeId = parentNodeId;
    const entry = this.pool.get(viewId);
    if (entry) {
      entry.workspaceId = workspaceId;
      entry.parentNodeId = parentNodeId;
      return true;
    }
    return false;
  }

  public attach(
    bounds: BrowserBounds,
    initialUrl = 'https://duckduckgo.com',
    viewId = '__freeform__',
    workspaceId: string | null = null,
    parentNodeId: string | null = null
  ) {
    const mainWindow = this.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return false;

    this.lastBounds = bounds;
    this.isVisible = true;
    if (workspaceId !== undefined) {
      this.activeWorkspaceId = workspaceId;
      this.activeParentNodeId = parentNodeId;
    }
    this.setupWindowListeners();
    const effectiveBounds = this.getEffectiveBounds(bounds);

    // Hide any other views in the pool to guarantee zero visual overlap
    for (const [id, pooled] of this.pool.entries()) {
      if (id !== viewId && !pooled.view.webContents.isDestroyed()) {
        pooled.view.setVisible(false);
      }
    }

    let entry = this.pool.get(viewId);

    if (entry && (entry.view.webContents.isDestroyed() || entry.view.webContents.isCrashed())) {
      try {
        if (mainWindow.contentView.children.includes(entry.view)) {
          mainWindow.contentView.removeChildView(entry.view);
        }
      } catch {
        // Ignore
      }
      this.pool.delete(viewId);
      entry = undefined;
    }

    if (entry && !entry.view.webContents.isDestroyed()) {
      // Warm hit in multi-view pool: 0ms instant switch!
      entry.lastAccessed = Date.now();
      if (workspaceId !== undefined) {
        entry.workspaceId = workspaceId;
        entry.parentNodeId = parentNodeId;
      }
      const wasAlreadyActive = this.activeViewId === viewId;
      this.activeViewId = viewId;

      if (!mainWindow.contentView.children.includes(entry.view)) {
        mainWindow.contentView.addChildView(entry.view);
      }

      if (this.isVisible) {
        entry.view.setVisible(true);
      }
      entry.view.setBounds(effectiveBounds);
      entry.view.webContents.invalidate();

      // If an earlier load was interrupted before completing, reload the target URL
      const currentWebUrl = entry.view.webContents.getURL();
      const targetUrl = sanitizeNavigationUrl(initialUrl);
      if ((!currentWebUrl || currentWebUrl === 'about:blank') && targetUrl !== 'about:blank') {
        entry.currentUrl = targetUrl;
        entry.view.webContents.loadURL(targetUrl).catch((err) => {
          console.warn(`[Desktop Browser] Failed to load URL "${targetUrl}":`, err.message);
        });
      }

      // Guard against Wayland/Chromium blank surface after re-attaching a previously hidden view
      const reattachedEntry = entry;
      setTimeout(() => {
        if (
          this.activeViewId === viewId &&
          this.isVisible &&
          !this.isHtmlFullScreen &&
          !reattachedEntry.view.webContents.isDestroyed() &&
          this.lastBounds
        ) {
          reattachedEntry.view.setBounds(this.getEffectiveBounds(this.lastBounds));
          reattachedEntry.view.webContents.invalidate();
        }
      }, 30);

      if (!wasAlreadyActive) {
        this.sendNavigationState(entry);
      }
    } else {
      // Cache miss: evict oldest LRU view if full, then create new view
      this.evictOldestIfNeeded(viewId);

      entry = this.createView(viewId, initialUrl);
      entry.workspaceId = workspaceId;
      entry.parentNodeId = parentNodeId;
      this.pool.set(viewId, entry);
      this.activeViewId = viewId;

      mainWindow.contentView.addChildView(entry.view);
      if (this.isVisible) {
        entry.view.setVisible(true);
      }
      entry.view.setBounds(effectiveBounds);
      entry.view.webContents.invalidate();
    }

    return true;
  }

  public updateBounds(bounds: BrowserBounds) {
    this.lastBounds = bounds;
    if (this.isHtmlFullScreen) return true;

    const active = this.getActiveEntry();
    if (!active || active.view.webContents.isDestroyed()) return false;

    const effectiveBounds = this.getEffectiveBounds(bounds);
    active.view.setBounds(effectiveBounds);
    return true;
  }

  public detach(targetViewId?: string) {
    const mainWindow = this.getMainWindow();

    if (targetViewId) {
      const entry = this.pool.get(targetViewId);
      if (entry && !entry.view.webContents.isDestroyed()) {
        entry.view.setVisible(false);
        if (
          mainWindow &&
          !mainWindow.isDestroyed() &&
          mainWindow.contentView.children.includes(entry.view)
        ) {
          try {
            mainWindow.contentView.removeChildView(entry.view);
          } catch {
            // Ignored if already removed
          }
        }
      }
      // Only clear activeViewId, bounds, fullscreen, and window listeners if this specific view was active
      if (this.activeViewId === targetViewId) {
        this.activeViewId = null;
        if (this.windowListenersCleanup) {
          this.windowListenersCleanup();
          this.windowListenersCleanup = null;
        }
        this.lastBounds = null;
        if (this.isHtmlFullScreen) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setFullScreen(false);
          }
          this.isHtmlFullScreen = false;
        }
      }
      return true;
    }

    if (this.windowListenersCleanup) {
      this.windowListenersCleanup();
      this.windowListenersCleanup = null;
    }
    this.lastBounds = null;

    if (this.isHtmlFullScreen) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(false);
      }
      this.isHtmlFullScreen = false;
    }

    for (const entry of this.pool.values()) {
      if (!entry.view.webContents.isDestroyed()) {
        entry.view.setVisible(false);
        if (
          mainWindow &&
          !mainWindow.isDestroyed() &&
          mainWindow.contentView.children.includes(entry.view)
        ) {
          try {
            mainWindow.contentView.removeChildView(entry.view);
          } catch {
            // Ignored if already removed
          }
        }
      }
    }
    this.activeViewId = null;
    return true;
  }

  public destroyView(viewId: string) {
    const entry = this.pool.get(viewId);
    if (!entry) return false;

    const mainWindow = this.getMainWindow();
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.contentView.removeChildView(entry.view);
      }
      if (!entry.view.webContents.isDestroyed()) {
        entry.view.webContents.close();
      }
    } catch (e) {
      console.warn('[Desktop Browser] Error destroying view:', e);
    }

    this.pool.delete(viewId);
    if (this.activeViewId === viewId) {
      this.activeViewId = null;
    }
    return true;
  }

  public inactivateView(viewId: string): boolean {
    if (this.activeViewId === viewId) {
      this.detach(viewId);
    }
    return this.destroyView(viewId);
  }

  public setVisible(visible: boolean) {
    if (this.isVisible === visible) return true;
    this.isVisible = visible;
    const active = this.getActiveEntry();
    if (!active || active.view.webContents.isDestroyed()) return false;
    active.view.setVisible(visible);
    return true;
  }

  public navigate(rawUrl: string) {
    const active = this.getActiveEntry();
    if (!active || active.view.webContents.isDestroyed()) return false;

    const targetUrl = sanitizeNavigationUrl(rawUrl);
    const normalize = (u: string) => u.replace(/\/+$/, '');
    const currentWebUrl = active.view.webContents.getURL();

    // Prevent redundant reload if already at or actively loading this exact URL
    if (
      normalize(active.currentUrl) === normalize(targetUrl) ||
      normalize(currentWebUrl) === normalize(targetUrl)
    ) {
      return true;
    }

    active.currentUrl = targetUrl;
    active.view.webContents.loadURL(targetUrl).catch((err) => {
      console.warn(`[Desktop Browser] Failed to load URL "${targetUrl}":`, err.message);
    });
    return true;
  }

  public goBack() {
    const active = this.getActiveEntry();
    if (
      active &&
      !active.view.webContents.isDestroyed() &&
      active.view.webContents.navigationHistory.canGoBack()
    ) {
      active.view.webContents.navigationHistory.goBack();
      return true;
    }
    return false;
  }

  public goForward() {
    const active = this.getActiveEntry();
    if (
      active &&
      !active.view.webContents.isDestroyed() &&
      active.view.webContents.navigationHistory.canGoForward()
    ) {
      active.view.webContents.navigationHistory.goForward();
      return true;
    }
    return false;
  }

  public reload() {
    const active = this.getActiveEntry();
    if (active && !active.view.webContents.isDestroyed()) {
      active.view.webContents.reload();
      return true;
    }
    return false;
  }

  public stop() {
    const active = this.getActiveEntry();
    if (active && !active.view.webContents.isDestroyed()) {
      active.view.webContents.stop();
      return true;
    }
    return false;
  }

  public jumpToAnnotation(annotationId: string): boolean {
    const active = this.getActiveEntry();
    if (active && !active.view.webContents.isDestroyed()) {
      active.view.webContents.send('desktop:browser:annotation:jump', annotationId);
      return true;
    }
    return false;
  }

  public saveSnippetFromPreload(
    text: string,
    url: string,
    title: string,
    workspaceId?: string | null,
    parentNodeId?: string | null
  ): boolean {
    const active = this.getActiveEntry();
    const viewId = active?.id || this.activeViewId || '';
    this.captureTextSnippet(text, url, title, viewId, workspaceId, parentNodeId);
    return true;
  }

  private handleContextMenu(params: Electron.ContextMenuParams, view: WebContentsView, viewId: string) {
    const mainWindow = this.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;

    const selectionText = (params.selectionText || '').trim();
    const hasSelection = selectionText.length > 0;
    const mediaType = params.mediaType;
    const srcURL = (params.srcURL || '').trim();
    const isImage = mediaType === 'image' || (!!srcURL && /\.(png|jpe?g|webp|gif|svg|avif)(\?.*)?$/i.test(srcURL));
    const linkURL = (params.linkURL || '').trim();
    const isLink = linkURL.length > 0;
    const pageURL = view.webContents.getURL() || params.pageURL || '';
    const pageTitle = view.webContents.getTitle() || '';

    const template: MenuItemConstructorOptions[] = [];

    // --- CASE 1: Text Selection ---
    if (hasSelection) {
      template.push(
        {
          label: 'Highlight selection',
          click: () => {
            view.webContents.send('desktop:browser:annotation:highlight-selection', {
              color: 'yellow',
              withNote: false,
              fallbackText: selectionText,
            });
          },
        },
        {
          label: 'Highlight & add note',
          click: () => {
            view.webContents.send('desktop:browser:annotation:highlight-selection', {
              color: 'yellow',
              withNote: true,
              fallbackText: selectionText,
            });
          },
        },
        {
          label: 'Save snippet to MindSpace',
          click: () => {
            this.captureTextSnippet(selectionText, pageURL, pageTitle, viewId);
          },
        },
        { type: 'separator' },
        {
          label: 'Copy',
          accelerator: 'CmdOrCtrl+C',
          role: 'copy',
        },
        {
          label: `Search for "${selectionText.length > 20 ? selectionText.slice(0, 20) + '…' : selectionText}"`,
          click: () => {
            this.openInNewTab(`https://duckduckgo.com/?q=${encodeURIComponent(selectionText)}`, viewId);
          },
        },
        {
          label: 'Select All',
          accelerator: 'CmdOrCtrl+A',
          role: 'selectAll',
        }
      );
    }

    // --- CASE 2: Image Media ---
    if (isImage) {
      if (template.length > 0) template.push({ type: 'separator' });
      template.push(
        {
          label: 'Save image to MindSpace',
          click: () => {
            this.captureImage(srcURL, pageURL, pageTitle, viewId, view, { x: params.x, y: params.y });
          },
        },
        { type: 'separator' },
        {
          label: 'Copy Image',
          click: () => {
            view.webContents.copyImageAt(params.x, params.y);
          },
        },
        {
          label: 'Copy Image Address',
          click: () => {
            clipboard.writeText(srcURL);
          },
        },
        {
          label: 'Open Image in New Tab',
          click: () => {
            this.openInNewTab(srcURL, viewId);
          },
        }
      );
    }

    // --- CASE 3: Hyperlink ---
    if (isLink) {
      if (template.length > 0) template.push({ type: 'separator' });
      template.push(
        {
          label: 'Save link to MindSpace',
          click: () => {
            this.captureLink(linkURL, pageURL, params.linkText || linkURL, viewId);
          },
        },
        {
          label: 'Open Link in New Tab',
          click: () => {
            this.openInNewTab(linkURL, viewId);
          },
        },
        { type: 'separator' },
        {
          label: 'Copy Link Address',
          click: () => {
            clipboard.writeText(linkURL);
          },
        }
      );
    }

    // --- CASE 4: Standard Page Navigation (when neither selection nor link nor image) ---
    if (!hasSelection && !isImage && !isLink) {
      const canGoBack = view.webContents.navigationHistory.canGoBack();
      const canGoForward = view.webContents.navigationHistory.canGoForward();
      template.push(
        {
          label: 'Back',
          accelerator: 'Alt+Left',
          enabled: canGoBack,
          click: () => {
            if (view.webContents.navigationHistory.canGoBack()) {
              view.webContents.navigationHistory.goBack();
            }
          },
        },
        {
          label: 'Forward',
          accelerator: 'Alt+Right',
          enabled: canGoForward,
          click: () => {
            if (view.webContents.navigationHistory.canGoForward()) {
              view.webContents.navigationHistory.goForward();
            }
          },
        },
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            view.webContents.reload();
          },
        },
        { type: 'separator' },
        {
          label: 'Save page to MindSpace',
          click: () => {
            this.captureLink(pageURL, pageURL, pageTitle, viewId);
          },
        }
      );
    }

    // --- CASE 5: Development Tools ---
    if (process.env.NODE_ENV !== 'production') {
      template.push(
        { type: 'separator' },
        {
          label: 'Inspect Element',
          click: () => {
            view.webContents.inspectElement(params.x, params.y);
          },
        }
      );
    }

    const viewBounds = view.getBounds();
    const effectiveBounds = this.lastBounds
      ? this.getEffectiveBounds(this.lastBounds)
      : { x: 0, y: 0, width: 0, height: 0 };

    const posX = viewBounds && viewBounds.width > 0 ? viewBounds.x + params.x : effectiveBounds.x + params.x;
    const posY = viewBounds && viewBounds.height > 0 ? viewBounds.y + params.y : effectiveBounds.y + params.y;

    const menu = Menu.buildFromTemplate(template);
    menu.popup({
      window: mainWindow,
      x: Math.round(posX),
      y: Math.round(posY),
    });
  }

  private captureTextSnippet(
    selectionText: string,
    pageUrl: string,
    pageTitle: string,
    viewId: string,
    workspaceId?: string | null,
    parentNodeId?: string | null
  ) {
    if (!this.dbManager) {
      console.warn('[DesktopBrowserManager] dbManager not initialized, cannot capture text');
      this.sendEvent({ type: 'capture-error', error: 'Database not initialized', viewId });
      return;
    }

    try {
      const activeUserId = this.dbManager.getActiveUserId();
      if (!activeUserId) {
        this.sendEvent({ type: 'capture-error', error: 'Please log in to save items', viewId });
        return;
      }

      const entry = this.pool.get(viewId);
      const targetWorkspaceId =
        workspaceId !== undefined
          ? workspaceId
          : (entry?.workspaceId ?? this.activeWorkspaceId ?? null);
      const targetParentNodeId =
        parentNodeId !== undefined
          ? parentNodeId
          : (entry?.parentNodeId ?? this.activeParentNodeId ?? null);

      const formattedTitle = pageTitle ? `Snippet: ${pageTitle.trim()}` : `Snippet: ${selectionText.slice(0, 40).trim()}...`;
      const dateStr = new Date().toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
      const sourceDisplay = pageTitle ? pageTitle.trim() : pageUrl;
      const cleanSnippet = selectionText.trim();
      const description = cleanSnippet.length > 160 ? `${cleanSnippet.slice(0, 160)}…` : cleanSnippet;

      const escapeHtml = (value: string) =>
        value
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');

      // Format as HTML blockquote + attribution link so CanvasViewer renders formatted HTML cleanly
      const escapedSnippet = escapeHtml(cleanSnippet).replace(/\n/g, '<br />');
      const escapedSourceDisplay = escapeHtml(sourceDisplay);

      let safeHref: string | null = null;
      try {
        const parsed = new URL(pageUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          safeHref = escapeHtml(parsed.toString());
        }
      } catch {
        safeHref = null;
      }

      const sourceMarkup = safeHref
        ? `<a href="${safeHref}" target="_blank" rel="noopener noreferrer" style="color: var(--primary, #f08a59); text-decoration: underline;">${escapedSourceDisplay}</a>`
        : escapedSourceDisplay;

      const formattedContent = `<blockquote style="border-left: 3px solid var(--primary, #f08a59); padding-left: 1rem; margin: 1rem 0; font-style: italic; color: var(--text-secondary);"><p>${escapedSnippet}</p></blockquote><p style="font-size: 0.85em; color: var(--text-muted); margin-top: 1rem;">— Captured from ${sourceMarkup} on ${escapeHtml(dateStr)}</p>`;

      const resource = this.dbManager.resources.saveText({
        userId: activeUserId,
        workspaceId: targetWorkspaceId,
        parentNodeId: targetParentNodeId,
        title: formattedTitle,
        description,
        content: formattedContent,
      });

      this.sendEvent({
        type: 'captured',
        captureType: 'TEXT',
        resource,
        title: formattedTitle,
        viewId,
      });
    } catch (err: any) {
      console.error('[DesktopBrowserManager] Failed to capture text snippet:', err);
      this.sendEvent({
        type: 'capture-error',
        error: `Failed to save snippet: ${err?.message || 'Unknown error'}`,
        viewId,
      });
    }
  }

  private async captureImage(
    srcUrl: string,
    pageUrl: string,
    pageTitle: string,
    viewId: string,
    view?: WebContentsView,
    point?: { x: number; y: number },
    workspaceId?: string | null,
    parentNodeId?: string | null
  ) {
    if (!this.dbManager || !this.mediaManager) {
      console.warn('[DesktopBrowserManager] dbManager or mediaManager not initialized, cannot capture image');
      this.sendEvent({ type: 'capture-error', error: 'Storage manager not initialized', viewId });
      return;
    }

    try {
      const activeUserId = this.dbManager.getActiveUserId();
      if (!activeUserId) {
        this.sendEvent({ type: 'capture-error', error: 'Please log in to save items', viewId });
        return;
      }

      const entry = this.pool.get(viewId);
      const targetWorkspaceId =
        workspaceId !== undefined
          ? workspaceId
          : (entry?.workspaceId ?? this.activeWorkspaceId ?? null);
      const targetParentNodeId =
        parentNodeId !== undefined
          ? parentNodeId
          : (entry?.parentNodeId ?? this.activeParentNodeId ?? null);

      let buffer: Buffer | null = null;
      let mimeType = 'image/png';
      let filename = `image-${Date.now()}.png`;

      // 1. Data URL (Base64)
      if (srcUrl.startsWith('data:')) {
        const match = srcUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (match && match[1] && match[2]) {
          mimeType = match[1];
          buffer = Buffer.from(match[2], 'base64');
          const ext = mimeType.split('/')[1] || 'png';
          filename = `capture-${Date.now()}.${ext}`;
        }
      }

      // 2. Blob URL: must be fetched from within the page context where the blob store exists
      if (!buffer && srcUrl.startsWith('blob:') && view && !view.webContents.isDestroyed()) {
        try {
          const dataUrl = await view.webContents.executeJavaScript(`
            (async () => {
              const res = await window.fetch(${JSON.stringify(srcUrl)});
              const blob = await res.blob();
              return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result);
                reader.onerror = () => reject(new Error('FileReader failed'));
                reader.readAsDataURL(blob);
              });
            })()
          `);
          if (dataUrl && typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
            const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
            if (match && match[1] && match[2]) {
              mimeType = match[1];
              buffer = Buffer.from(match[2], 'base64');
              const ext = mimeType.split('/')[1] || 'png';
              filename = `capture-${Date.now()}.${ext}`;
            }
          }
        } catch (blobErr) {
          console.warn('[DesktopBrowserManager] In-page blob fetch failed:', blobErr);
        }
      }

      // 3. HTTP / HTTPS fetch using Electron net.fetch within partition session
      if (!buffer && (srcUrl.startsWith('http://') || srcUrl.startsWith('https://'))) {
        try {
          const browserSession = session.fromPartition('persist:mindspace_browser');
          const res = await net.fetch(srcUrl, {
            headers: {
              Referer: pageUrl,
              'User-Agent': browserSession.getUserAgent(),
            },
          });

          if (res.ok) {
            const contentType = res.headers.get('content-type');
            if (contentType && contentType.startsWith('image/')) {
              const splitType = contentType.split(';')[0];
              if (splitType) {
                mimeType = splitType.trim();
              }
            }

            const arrayBuf = await res.arrayBuffer();
            buffer = Buffer.from(arrayBuf);

            try {
              const parsedPath = new URL(srcUrl).pathname;
              const base = path.basename(parsedPath);
              if (base && base.includes('.')) {
                filename = base;
              }
            } catch {
              // Fallback to default filename
            }
          }
        } catch (netErr) {
          console.warn('[DesktopBrowserManager] net.fetch failed, attempting in-page fallbacks:', netErr);
        }
      }

      // 4. In-Page context fallback (runs inside origin context, bypasses client adblocker and CORS)
      if (!buffer && view && !view.webContents.isDestroyed()) {
        try {
          const dataUrl = await view.webContents.executeJavaScript(`
            (async () => {
              // Attempt 4a: window.fetch with credentials inside page origin
              try {
                const res = await window.fetch(${JSON.stringify(srcUrl)}, { credentials: 'include' });
                if (res.ok) {
                  const blob = await res.blob();
                  return await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onloadend = () => resolve(reader.result);
                    reader.onerror = () => reject(new Error('FileReader failed'));
                    reader.readAsDataURL(blob);
                  });
                }
              } catch (_) {}

              // Attempt 4b: Canvas draw from DOM image element
              try {
                let img = document.querySelector('img[src="' + CSS.escape(${JSON.stringify(srcUrl)}) + '"]');
                if (!img && ${point ? 'true' : 'false'}) {
                  const el = document.elementFromPoint(${point?.x ?? 0}, ${point?.y ?? 0});
                  if (el) {
                    img = el.tagName === 'IMG' ? el : el.querySelector('img');
                  }
                }
                if (img && (img.tagName === 'IMG' || img instanceof HTMLImageElement)) {
                  const canvas = document.createElement('canvas');
                  canvas.width = img.naturalWidth || img.width || 300;
                  canvas.height = img.naturalHeight || img.height || 300;
                  const ctx = canvas.getContext('2d');
                  if (ctx) {
                    ctx.drawImage(img, 0, 0);
                    return canvas.toDataURL('image/png');
                  }
                }
              } catch (_) {}

              return null;
            })()
          `);

          if (dataUrl && typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
            const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
            if (match && match[1] && match[2]) {
              mimeType = match[1];
              buffer = Buffer.from(match[2], 'base64');
              filename = `capture-${Date.now()}.png`;
            }
          }
        } catch (inPageErr) {
          console.warn('[DesktopBrowserManager] In-page DOM extraction failed:', inPageErr);
        }
      }

      // 5. Native Chromium Compositor fallback: copyImageAt + clipboard.readImage
      if (!buffer && view && !view.webContents.isDestroyed() && point) {
        const availableFormats = clipboard.availableFormats();
        const hasOpaqueBinaryFormats = availableFormats.some(
          (fmt) =>
            !fmt.startsWith('text/plain') &&
            !fmt.startsWith('text/html') &&
            !fmt.startsWith('text/rtf') &&
            !fmt.startsWith('image/'),
        );
        const hasImageFormat = availableFormats.some((fmt) => fmt.startsWith('image/'));
        const snapshot = hasOpaqueBinaryFormats
          ? null
          : {
              text: clipboard.readText(),
              html: clipboard.readHTML(),
              rtf: clipboard.readRTF(),
              image: hasImageFormat ? clipboard.readImage() : null,
            };
        let capturedImageHash: string | null = null;
        try {
          if (!hasOpaqueBinaryFormats) {
            clipboard.clear();
            view.webContents.copyImageAt(point.x, point.y);

            // Poll briefly for the compositor to publish the image (handles slow Linux/Wayland compositors)
            let nativeImg = clipboard.readImage();
            for (let attempt = 0; attempt < 6 && nativeImg.isEmpty(); attempt++) {
              await new Promise((r) => setTimeout(r, 40));
              nativeImg = clipboard.readImage();
            }

            if (!nativeImg.isEmpty()) {
              buffer = nativeImg.toPNG();
              capturedImageHash = crypto.createHash('sha256').update(buffer).digest('hex');
              mimeType = 'image/png';
              filename = `capture-${Date.now()}.png`;
            }
          } else {
            // Skip destructive clipboard clear when user holds custom binary, bookmark, or file-list clipboard formats
            console.warn(
              '[DesktopBrowserManager] Skipping copyImageAt clipboard fallback to preserve existing clipboard formats.',
            );
          }
        } catch (compErr) {
          console.warn('[DesktopBrowserManager] copyImageAt fallback failed:', compErr);
        } finally {
          if (snapshot) {
            try {
              // Avoid clobbering clipboard if the user copied text, HTML, RTF, or another image during the poll window
              const currentText = clipboard.readText();
              const currentHtml = clipboard.readHTML();
              const currentRtf = clipboard.readRTF();
              const currentImg = clipboard.readImage();
              const isTextuallyEmpty = !currentText && !currentHtml && !currentRtf;
              const isSameCapturedImage =
                capturedImageHash !== null &&
                !currentImg.isEmpty() &&
                crypto.createHash('sha256').update(currentImg.toPNG()).digest('hex') ===
                  capturedImageHash;
              if ((isTextuallyEmpty && currentImg.isEmpty()) || isSameCapturedImage) {
                const restoreData: Electron.Data = {};
                if (snapshot.text) restoreData.text = snapshot.text;
                if (snapshot.html) restoreData.html = snapshot.html;
                if (snapshot.rtf) restoreData.rtf = snapshot.rtf;
                if (snapshot.image && !snapshot.image.isEmpty()) restoreData.image = snapshot.image;
                if (Object.keys(restoreData).length > 0) {
                  clipboard.write(restoreData);
                } else if (isSameCapturedImage) {
                  clipboard.clear();
                }
              }
            } catch {
              // Ignore clipboard restore failures on teardown
            }
          }
        }
      }

      if (!buffer || buffer.length === 0) {
        throw new Error('Image could not be retrieved from page or network');
      }

      const formattedTitle = pageTitle ? `Image: ${pageTitle.trim()}` : filename;

      const resource = await this.mediaManager.saveImage({
        userId: activeUserId,
        buffer,
        filename,
        mimeType,
        title: formattedTitle,
        description: `Captured from ${pageUrl}`,
        workspaceId: targetWorkspaceId,
        parentNodeId: targetParentNodeId,
      });

      this.sendEvent({
        type: 'captured',
        captureType: 'IMAGE',
        resource,
        title: formattedTitle,
        viewId,
      });
    } catch (err: any) {
      console.error('[DesktopBrowserManager] Failed to capture image:', err);
      this.sendEvent({
        type: 'capture-error',
        error: `Could not clip image (${err?.message || 'site blocked access'})`,
        viewId,
      });
    }
  }

  private captureLink(
    linkUrl: string,
    pageUrl: string,
    linkTitle?: string,
    viewId = '__freeform__',
    workspaceId?: string | null,
    parentNodeId?: string | null
  ) {
    if (!this.dbManager) {
      this.sendEvent({ type: 'capture-error', error: 'Database not initialized', viewId });
      return;
    }

    try {
      const activeUserId = this.dbManager.getActiveUserId();
      if (!activeUserId) {
        this.sendEvent({ type: 'capture-error', error: 'Please log in to save items', viewId });
        return;
      }

      const entry = this.pool.get(viewId);
      const targetWorkspaceId =
        workspaceId !== undefined
          ? workspaceId
          : (entry?.workspaceId ?? this.activeWorkspaceId ?? null);
      const targetParentNodeId =
        parentNodeId !== undefined
          ? parentNodeId
          : (entry?.parentNodeId ?? this.activeParentNodeId ?? null);

      const title = linkTitle && linkTitle.trim() ? linkTitle.trim() : linkUrl;
      const description = pageUrl && pageUrl !== linkUrl ? `Captured from ${pageUrl}` : undefined;
      const resource = this.dbManager.resources.saveUrl({
        userId: activeUserId,
        workspaceId: targetWorkspaceId,
        parentNodeId: targetParentNodeId,
        url: linkUrl,
        title,
        description,
      });

      this.sendEvent({
        type: 'captured',
        captureType: 'URL',
        resource,
        title,
        viewId,
      });
    } catch (err: any) {
      console.error('[DesktopBrowserManager] Failed to capture link:', err);
      this.sendEvent({
        type: 'capture-error',
        error: `Failed to save link: ${err?.message || 'Unknown error'}`,
        viewId,
      });
    }
  }

  private openInNewTab(url: string, viewId = '__freeform__') {
    this.sendEvent({
      type: 'new-tab',
      url,
      viewId,
    });
  }

  public cleanup() {
    try {
      this.detach();
      const mainWindow = this.getMainWindow();
      for (const entry of this.pool.values()) {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.contentView.removeChildView(entry.view);
          }
          if (!entry.view.webContents.isDestroyed()) {
            entry.view.webContents.close();
          }
        } catch {
          // Ignore
        }
      }
      this.pool.clear();
    } catch {
      // Ignore during shutdown
    }
  }
}
