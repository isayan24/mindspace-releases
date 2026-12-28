import { app, BrowserWindow, shell, ipcMain, session, protocol, nativeTheme, Menu, clipboard, nativeImage } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

// Load environment variables from repo root .env and local .env
loadDotenv({ path: path.resolve(process.cwd(), '../../.env') });
loadDotenv({ path: path.resolve(process.cwd(), '.env') });
import { DesktopAuthService } from './auth';
import { DesktopBrowserManager } from './browser';
import { DatabaseManager, archiveLegacyDatabase } from './db/database';
import { setupDatabaseIpc } from './db/ipc';
import { SyncWorker } from './sync/sync-worker';
import { setupSyncIpc } from './sync/ipc';
import { MediaManager } from './media/media-manager';
import { setupMediaIpc } from './media/media-ipc';
import { handleDesktopInputEvent } from './shortcuts';
import { createGuardedIpcMain, type GuardedIpcMain, type IpcSenderPolicy } from './ipc-security';

// Register privileged custom protocols before app.whenReady()
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'saveme-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

// Set canonical application identity before lifecycle events and window creation
app.setName('MindSpace');

// Single instance lock to prevent multiple conflicting desktop processes
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

// Hardware acceleration and Linux Wayland switches
if (process.platform === 'linux') {
  // 1. Disable AT-SPI accessibility bus overhead which causes micro-stutters on Linux
  process.env.ACCESSIBILITY_ENABLED = '0';

  // 2. Enable Wayland window decorations and auto ozone platform negotiation
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
  if (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY) {
    app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  }
}

// Ensure default dark theme consistent with app design
nativeTheme.themeSource = 'dark';

let mainWindow: BrowserWindow | null = null;
let windowTheme: 'dark' | 'light' = 'dark';
const authService = new DesktopAuthService();
const dbManager = new DatabaseManager();
const mediaManager = new MediaManager(dbManager);
const browserManager = new DesktopBrowserManager(() => mainWindow, dbManager, mediaManager);
let syncWorker: SyncWorker | null = null;

const DEFAULT_APP_URL = 'https://mind.syan.space';
const DEFAULT_API_URL = 'https://mind-api.syan.space';

const TARGET_APP_URL =
  process.env.MINDSPACE_APP_URL ||
  process.env.SECONDBRAIN_APP_URL ||
  (app.isPackaged ? DEFAULT_APP_URL : 'http://localhost:3000');
const TARGET_API_URL = (
  process.env.MINDSPACE_API_URL ||
  process.env.SECONDBRAIN_API_URL ||
  (app.isPackaged ? DEFAULT_API_URL : 'http://localhost:4000')
).replace(/\/+$/, '');

const appOrigin = URL.parse(TARGET_APP_URL)?.origin;

const BROWSER_VIEW_ALLOWED_IPC_CHANNELS = new Set([
  'desktop:browser-save-snippet',
  'desktop:db:annotations:list-by-url',
  'desktop:db:annotations:create',
  'desktop:db:annotations:update',
  'desktop:db:annotations:delete',
]);

const OFFLINE_ALLOWED_IPC_CHANNELS = new Set(['desktop:retry-connection']);

function getOfflineHtmlPath(): string {
  const distPath = path.join(__dirname, 'offline.html');
  if (fs.existsSync(distPath)) return distPath;
  return path.join(__dirname, '../src/renderer/offline.html');
}

const ipcSenderPolicy: IpcSenderPolicy = {
  getMainWindow: () => mainWindow,
  appOrigin,
  isOfflinePageUrl: (url: string) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'file:') return false;
      const expected = path.resolve(getOfflineHtmlPath());
      const actual = path.resolve(fileURLToPath(parsed));
      return process.platform === 'win32'
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected;
    } catch {
      return false;
    }
  },
  isRegisteredBrowserView: (wc) => browserManager.isRegisteredWebContents(wc),
};

const guardedIpcMain: GuardedIpcMain = createGuardedIpcMain(ipcMain, ipcSenderPolicy, {
  allowOfflineChannels: OFFLINE_ALLOWED_IPC_CHANNELS,
  allowBrowserViewChannels: BROWSER_VIEW_ALLOWED_IPC_CHANNELS,
});

let reconnectInterval: NodeJS.Timeout | null = null;
let isNavigatingToApp = false;

function checkServerReady(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    socket.setTimeout(1000);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function stopReconnectPolling() {
  if (reconnectInterval) {
    clearInterval(reconnectInterval);
    reconnectInterval = null;
  }
}

async function navigateToApp(window: BrowserWindow) {
  if (window.isDestroyed() || isNavigatingToApp) return;
  isNavigatingToApp = true;
  stopReconnectPolling();
  console.log(`[MindSpace Desktop] Server at ${TARGET_APP_URL} is online! Connecting...`);
  try {
    await window.loadURL(TARGET_APP_URL);
    isOfflinePageActive = false;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[MindSpace Desktop] Connection attempt failed:', msg);
    if (!window.isDestroyed()) {
      isOfflinePageActive = false;
      loadOfflinePage(window);
    }
  } finally {
    isNavigatingToApp = false;
  }
}

function startReconnectPolling(window: BrowserWindow) {
  if (reconnectInterval) return;

  reconnectInterval = setInterval(async () => {
    if (window.isDestroyed()) {
      stopReconnectPolling();
      return;
    }

    try {
      const parsed = new URL(TARGET_APP_URL);
      const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
      const host = parsed.hostname || '127.0.0.1';
      const isReady = await checkServerReady(port, host);
      if (isReady && !window.isDestroyed()) {
        await navigateToApp(window);
      }
    } catch {
      // Ignore URL parsing errors during polling
    }
  }, 1500);
}

let isOfflinePageActive = false;

function loadOfflinePage(window: BrowserWindow) {
  if (window.isDestroyed() || isOfflinePageActive) return;
  isOfflinePageActive = true;

  const offlinePath = getOfflineHtmlPath();
  const onLoaded = () => {
    if (!window.isDestroyed()) {
      window.show();
      startReconnectPolling(window);
    }
  };

  console.log(`[MindSpace Desktop] Waiting for server at ${TARGET_APP_URL}...`);

  if (fs.existsSync(offlinePath)) {
    window.loadFile(offlinePath, {
      query: { target: TARGET_APP_URL, theme: windowTheme },
    }).then(onLoaded).catch((err) => {
      console.error('Failed to load offline.html:', err);
      if (!window.isDestroyed()) window.show();
    });
  } else {
    window.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(`
        <html>
          <body style="background:#0b0b0b;color:#ededed;font-family:Geist,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
            <div style="text-align:center;border:1px solid rgba(255,255,255,0.14);background:#121212;padding:32px 40px;">
              <h2 style="font-weight:400;margin:0 0 8px;">MindSpace Server Offline</h2>
              <p style="color:#a3a3a3;margin:0;font-size:13px;">Waiting for ${TARGET_APP_URL} to become available...</p>
            </div>
          </body>
        </html>
      `)}`
    ).then(onLoaded).catch(console.error);
  }
}

async function createMainWindow(): Promise<BrowserWindow> {
  const preloadPath = path.join(__dirname, 'preload.cjs');
  const icons = {
    dark: path.join(__dirname, 'icon.png'),
    light: path.join(__dirname, 'icon-light.png'),
  };
  const iconPath = icons[windowTheme];
  Menu.setApplicationMenu(null);
  const window = new BrowserWindow({
    title: 'MindSpace',
    width: 1280,
    height: 840,
    minWidth: 800,
    minHeight: 600,
    frame: true, // Native framing for Arch Linux / Niri tiling compositor
    autoHideMenuBar: true,
    backgroundColor: '#0b0b0b',
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });

  const appOrigin = URL.parse(TARGET_APP_URL)?.origin;
  window.webContents.ipc.on('desktop:window-theme', (event, mode: unknown) => {
    const sender = event.senderFrame;
    if (!sender || sender !== window.webContents.mainFrame || sender.origin !== appOrigin) return;
    if ((mode !== 'dark' && mode !== 'light') || mode === windowTheme) return;

    windowTheme = mode;
    if (process.platform === 'win32' || process.platform === 'linux') {
      window.setIcon(icons[mode]);
    }
  });

  // Permanently remove native GTK/Chromium application menu
  window.removeMenu();

  // Strip 'Electron/' from the default User-Agent to ensure compatibility with OAuth and web standards
  const defaultUa = session.defaultSession.getUserAgent();
  const cleanUa = defaultUa.replace(/Electron\/\S+\s?/, '');
  session.defaultSession.setUserAgent(cleanUa);

  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen');
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'fullscreen'));

  // Route unmanaged external popups / target="_blank" links to open in an in-app MindSpace tab
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (['http:', 'https:'].includes(parsed.protocol) && !window.isDestroyed()) {
        window.webContents.send('desktop:open-in-app-tab', url);
      }
    } catch {
      // Ignore malformed URLs
    }
    return { action: 'deny' };
  });

  // Security: Prevent arbitrary external navigation in the trusted application window;
  // route clicked external links to an in-app MindSpace tab instead.
  window.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const parsed = new URL(navigationUrl);

      // Allow navigation within the app origin or file protocol (offline fallback)
      if (parsed.origin === appOrigin || navigationUrl.startsWith('file://')) {
        return;
      }

      // External website navigation should never happen in the trusted app window
      event.preventDefault();
      if (['http:', 'https:'].includes(parsed.protocol) && !window.isDestroyed()) {
        window.webContents.send('desktop:open-in-app-tab', navigationUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  // Detach child browser views whenever the main window reloads or navigates
  window.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) {
      browserManager.detach();
    }
  });

  window.webContents.on('render-process-gone', () => {
    browserManager.detach();
  });

  // Forward renderer console messages to terminal for transparent debugging
  window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    const levelStr = level === 3 ? 'ERROR' : level === 2 ? 'WARN' : 'INFO';
    console.log(`[Renderer ${levelStr}] ${message} (${sourceId}:${line})`);
  });

  // Handle desktop and application keyboard shortcuts
  window.webContents.on('before-input-event', (event, input) => {
    handleDesktopInputEvent(event, input, window);
  });

  // Show window once ready to avoid visual flicker
  window.once('ready-to-show', () => {
    window.show();
  });

  // Register load handlers before loading URL
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    console.warn(`[MindSpace Desktop] did-fail-load: code=${errorCode} desc=${errorDescription} url=${validatedURL}`);
    if (errorCode === -3) return; // Aborted
    if (!validatedURL.startsWith('file://')) {
      loadOfflinePage(window);
    }
  });

  window.webContents.on('did-finish-load', () => {
    const currentUrl = window.webContents.getURL();
    console.log(`[MindSpace Desktop] did-finish-load: ${currentUrl}`);
    if (appOrigin && URL.parse(currentUrl)?.origin === appOrigin) {
      isOfflinePageActive = false;
      stopReconnectPolling();
    }
  });

  // Attempt initial load
  console.log(`[MindSpace Desktop] Connecting to TARGET_APP_URL: ${TARGET_APP_URL}`);
  try {
    isNavigatingToApp = true;
    await window.loadURL(TARGET_APP_URL);
    console.log('[MindSpace Desktop] Initial window.loadURL completed successfully');
    isOfflinePageActive = false;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[MindSpace Desktop] Initial window.loadURL failed:', msg);
    loadOfflinePage(window);
  } finally {
    isNavigatingToApp = false;
  }

  window.on('closed', () => {
    stopReconnectPolling();
    session.defaultSession.cookies.flushStore().catch(() => {});
    mainWindow = null;
  });

  return window;
}

// Register IPC handlers with sender validation
function setupIpcHandlers() {
  guardedIpcMain.handle('desktop:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      if (['http:', 'https:'].includes(parsed.protocol)) {
        await shell.openExternal(url);
        return true;
      }
    } catch {
      // Invalid URL
    }
    return false;
  });

  guardedIpcMain.handle('desktop:retry-connection', async (_event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        await mainWindow.loadURL(TARGET_APP_URL);
      } catch {
        loadOfflinePage(mainWindow);
      }
    }
  });

  guardedIpcMain.handle('desktop:start-google-auth', async (_event) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { success: false, error: 'Main window unavailable' };
    }
    return authService.startGoogleAuth({
      appUrl: TARGET_APP_URL,
      apiUrl: TARGET_API_URL,
      mainWindow,
    });
  });

  // Native Clipboard Image Writing
  guardedIpcMain.handle('desktop:clipboard:write-image', async (_event, payload: unknown) => {
    try {
      if (!payload || typeof payload !== 'object') return false;
      const { dataUrl, buffer } = payload as { dataUrl?: string; buffer?: ArrayBuffer | Uint8Array };
      if (dataUrl && typeof dataUrl === 'string') {
        const img = nativeImage.createFromDataURL(dataUrl);
        if (!img.isEmpty()) {
          clipboard.writeImage(img);
          return true;
        }
      }
      if (buffer) {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer as ArrayBuffer);
        const img = nativeImage.createFromBuffer(buf);
        if (!img.isEmpty()) {
          clipboard.writeImage(img);
          return true;
        }
      }
      return false;
    } catch (err) {
      console.error('[Desktop Clipboard] Failed to write image to clipboard:', err);
      return false;
    }
  });

  // App & View Control IPC Handlers
  guardedIpcMain.handle('desktop:toggle-devtools', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.toggleDevTools();
      return true;
    }
    return false;
  });

  guardedIpcMain.handle('desktop:reload', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reload();
      return true;
    }
    return false;
  });

  guardedIpcMain.handle('desktop:zoom', async (_event, action: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed()) return 0;
    const current = mainWindow.webContents.getZoomLevel();
    let next = current;
    if (action === 'in') next = Math.min(current + 0.5, 3.0);
    else if (action === 'out') next = Math.max(current - 0.5, -2.0);
    else if (action === 'reset') next = 0;
    mainWindow.webContents.setZoomLevel(next);
    return next;
  });

  guardedIpcMain.handle('desktop:get-app-info', async () => {
    return {
      version: app.getVersion() || process.env.npm_package_version || '0.0.1',
      platform: process.platform,
      arch: process.arch,
    };
  });

  // Browser View IPC Handlers
  guardedIpcMain.handle(
    'desktop:browser-attach',
    async (
      _event,
      bounds: unknown,
      initialUrl?: unknown,
      viewId?: unknown,
      workspaceId?: unknown,
      parentNodeId?: unknown
    ) => {
      if (!bounds || typeof bounds !== 'object') return false;
      const b = bounds as Record<string, unknown>;
      if (
        typeof b.x !== 'number' ||
        typeof b.y !== 'number' ||
        typeof b.width !== 'number' ||
        typeof b.height !== 'number'
      ) {
        return false;
      }
      const url = typeof initialUrl === 'string' ? initialUrl : undefined;
      const targetViewId = typeof viewId === 'string' ? viewId : undefined;
      const wsId = typeof workspaceId === 'string' ? workspaceId : null;
      const folderId = typeof parentNodeId === 'string' ? parentNodeId : null;
      return browserManager.attach(
        {
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
        },
        url,
        targetViewId,
        wsId,
        folderId
      );
    }
  );

  guardedIpcMain.handle(
    'desktop:browser-set-workspace-context',
    async (_event, viewId: unknown, workspaceId?: unknown, parentNodeId?: unknown) => {
      const targetViewId = typeof viewId === 'string' ? viewId : '';
      const wsId = typeof workspaceId === 'string' ? workspaceId : null;
      const folderId = typeof parentNodeId === 'string' ? parentNodeId : null;
      return browserManager.setWorkspaceContext(targetViewId, wsId, folderId);
    }
  );

  guardedIpcMain.handle('desktop:browser-destroy-view', async (_event, viewId: unknown) => {
    if (typeof viewId !== 'string') return false;
    return browserManager.destroyView(viewId);
  });

  guardedIpcMain.handle('desktop:browser-inactivate-view', async (_event, viewId: unknown) => {
    if (typeof viewId !== 'string') return false;
    return browserManager.inactivateView(viewId);
  });

  guardedIpcMain.handle('desktop:browser-update-bounds', async (_event, bounds: unknown) => {
    if (!bounds || typeof bounds !== 'object') return false;
    const b = bounds as Record<string, unknown>;
    if (
      typeof b.x !== 'number' ||
      typeof b.y !== 'number' ||
      typeof b.width !== 'number' ||
      typeof b.height !== 'number'
    ) {
      return false;
    }
    return browserManager.updateBounds({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
    });
  });

  guardedIpcMain.handle('desktop:browser-detach', async (_event, viewId?: unknown) => {
    return browserManager.detach(typeof viewId === 'string' ? viewId : undefined);
  });

  guardedIpcMain.handle('desktop:browser-set-visible', async (_event, visible: unknown) => {
    return browserManager.setVisible(Boolean(visible));
  });

  guardedIpcMain.handle('desktop:browser-navigate', async (_event, url: unknown) => {
    if (typeof url !== 'string') return false;
    return browserManager.navigate(url);
  });

  guardedIpcMain.handle('desktop:browser-go-back', async () => {
    return browserManager.goBack();
  });

  guardedIpcMain.handle('desktop:browser-go-forward', async () => {
    return browserManager.goForward();
  });

  guardedIpcMain.handle('desktop:browser-reload', async () => {
    return browserManager.reload();
  });

  guardedIpcMain.handle('desktop:browser-stop', async () => {
    return browserManager.stop();
  });

  guardedIpcMain.handle('desktop:browser-jump-to-annotation', async (_event, annotationId: unknown) => {
    if (typeof annotationId !== 'string') return false;
    return browserManager.jumpToAnnotation(annotationId);
  });

  guardedIpcMain.handle('desktop:browser-save-snippet', async (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return false;
    const { text, url, title, workspaceId, parentNodeId } = payload as {
      text: string;
      url?: string;
      title?: string;
      workspaceId?: string | null;
      parentNodeId?: string | null;
    };
    if (!text || typeof text !== 'string') return false;
    return browserManager.saveSnippetFromPreload(
      text,
      url || '',
      title || '',
      workspaceId,
      parentNodeId
    );
  });
}

// App lifecycle
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  // Archive any legacy root database so both accounts start fresh and isolated
  try {
    archiveLegacyDatabase();
  } catch (err) {
    console.warn('[MindSpace Desktop] Error archiving legacy database:', err);
  }

  async function getSessionCookieHeader(): Promise<string> {
    try {
      const apiCookies = await session.defaultSession.cookies.get({ url: TARGET_API_URL });
      const appCookies = await session.defaultSession.cookies.get({ url: TARGET_APP_URL });
      const cookieMap = new Map<string, string>();
      for (const c of [...appCookies, ...apiCookies]) {
        cookieMap.set(c.name, c.value);
      }
      return Array.from(cookieMap.entries())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
    } catch (err) {
      console.warn('[MindSpace Desktop] Error reading cookies:', err);
      return '';
    }
  }

  async function clearSessionCookies(): Promise<void> {
    try {
      const apiCookies = await session.defaultSession.cookies.get({ url: TARGET_API_URL });
      const appCookies = await session.defaultSession.cookies.get({ url: TARGET_APP_URL });
      for (const c of [...appCookies, ...apiCookies]) {
        const url = c.secure
          ? (TARGET_API_URL.startsWith('https') ? TARGET_API_URL : `https://${c.domain || 'localhost'}`)
          : TARGET_APP_URL;
        await session.defaultSession.cookies.remove(url, c.name).catch(() => {});
        if (c.domain) {
          await session.defaultSession.cookies.remove(`http://${c.domain.replace(/^\./, '')}`, c.name).catch(() => {});
          await session.defaultSession.cookies.remove(`https://${c.domain.replace(/^\./, '')}`, c.name).catch(() => {});
        }
      }
      console.log('[MindSpace Desktop] Session cookies successfully cleared.');
    } catch (err) {
      console.warn('[MindSpace Desktop] Error clearing session cookies:', err);
    }
  }

  // Register privileged saveme-media protocol handler
  const withMediaCorsHeaders = (request: Request, response: Response): Response => {
    const headers = new Headers(response.headers);
    const origin = request.headers.get('origin');
    if (origin && appOrigin && origin === appOrigin) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Credentials', 'true');
      headers.set('Vary', 'Origin');
    }
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  protocol.handle('saveme-media', async (request) => {
    try {
      if (request.method === 'OPTIONS') {
        return withMediaCorsHeaders(request, new Response(null, { status: 204 }));
      }
      if (!dbManager.isOpen()) {
        return withMediaCorsHeaders(request, new Response('Database not open', { status: 503 }));
      }
      const parsedUrl = new URL(request.url);
      let idOrObjectId = parsedUrl.hostname;
      if (idOrObjectId === 'object' || idOrObjectId === 'media' || !idOrObjectId) {
        idOrObjectId = parsedUrl.pathname.replace(/^\//, '');
      }
      idOrObjectId = idOrObjectId.split('/')[0]?.split('?')[0] || '';
      if (!idOrObjectId) {
        return withMediaCorsHeaders(request, new Response('Invalid Media ID', { status: 400 }));
      }

      const response = await mediaManager.handleProtocolRequest(
        idOrObjectId,
        TARGET_API_URL,
        getSessionCookieHeader,
        { method: request.method },
      );

      if (request.method === 'HEAD') {
        response.body?.cancel().catch(() => {});
        return withMediaCorsHeaders(
          request,
          new Response(null, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        );
      }

      // Attach CORS headers so renderer requests from appOrigin don't get blocked
      return withMediaCorsHeaders(request, response);
    } catch (err) {
      console.error('[saveme-media] Protocol request error:', err);
      return withMediaCorsHeaders(request, new Response('Media Protocol Error', { status: 500 }));
    }
  });

  // Initialize background SyncWorker
  syncWorker = new SyncWorker({
    dbManager,
    mediaManager,
    apiUrl: TARGET_API_URL,
    getCookieHeader: getSessionCookieHeader,
    onStateChange: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:sync:state-change', state);
      }
    },
    onSyncEvent: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:sync:event', event);
      }
    },
  });

  try {
    setupDatabaseIpc(dbManager, {
      mediaManager,
      syncWorker,
      clearCookies: clearSessionCookies,
      ipc: guardedIpcMain,
    });
    setupSyncIpc(syncWorker, guardedIpcMain);
    setupMediaIpc(mediaManager, dbManager, guardedIpcMain);
  } catch (err) {
    console.error('[MindSpace Desktop] Failed to setup IPC modules:', err);
  }

  syncWorker.start();

  browserManager.configureSession();
  Menu.setApplicationMenu(null);
  setupIpcHandlers();
  mainWindow = await createMainWindow();

  mainWindow.on('focus', () => {
    syncWorker?.triggerSync();
  });

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = await createMainWindow();
      mainWindow.on('focus', () => {
        syncWorker?.triggerSync();
      });
    }
  });
});

let didRunShutdownCleanup = false;
function runShutdownCleanup() {
  if (didRunShutdownCleanup) return;
  didRunShutdownCleanup = true;
  stopReconnectPolling();
  syncWorker?.stop();
  browserManager.cleanup();
  authService.cleanup();
  dbManager.close();
  session.defaultSession.cookies.flushStore().catch(() => {});
}

app.on('window-all-closed', () => {
  // On macOS, closing the last window keeps the process alive; defer cleanup to will-quit
  if (process.platform !== 'darwin') {
    runShutdownCleanup();
    app.quit();
  }
});

app.on('will-quit', () => {
  runShutdownCleanup();
});
