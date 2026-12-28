import { BrowserWindow, screen, ipcMain, app } from 'electron';
import path from 'node:path';

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?:
    | 'save'
    | 'copy'
    | 'search'
    | 'image'
    | 'link'
    | 'tab'
    | 'back'
    | 'forward'
    | 'reload'
    | 'inspect'
    | 'selectAll';
  shortcut?: string;
  disabled?: boolean;
  type?: 'normal' | 'separator';
  variant?: 'default' | 'primary' | 'danger';
}

export interface ShowContextMenuOptions {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onSelect: (itemId: string) => void;
  parentWindow?: BrowserWindow | null;
}

export class DesktopContextMenu {
  private menuWindow: BrowserWindow | null = null;
  private currentOnSelect: ((itemId: string) => void) | null = null;
  private isShowing = false;
  private parentDismissCleanup: (() => void) | null = null;

  constructor() {
    this.registerIpcHandlers();
  }

  private registerIpcHandlers() {
    ipcMain.on('desktop:context-menu:select', (_event, itemId: string) => {
      const cb = this.currentOnSelect;
      this.hide();
      if (cb && itemId) {
        try {
          cb(itemId);
        } catch (err) {
          console.error('[DesktopContextMenu] onSelect callback failed:', err);
        }
      }
    });

    ipcMain.on('desktop:context-menu:dismiss', () => {
      this.hide();
    });
  }

  public prewarm(_parentWindow?: BrowserWindow | null) {
    if (this.menuWindow && !this.menuWindow.isDestroyed()) return;
    if (!app.isReady()) return;

    const preloadPath = path.join(__dirname, 'preload.cjs');

    // Create a standalone floating overlay window.
    // We intentionally avoid 'parent' and type: 'popup-menu' on Linux because
    // X11/GTK window managers (Mutter, KWin) treat them as parent-relative or clamp them.
    this.menuWindow = new BrowserWindow({
      width: 250,
      height: 200,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: false,
      focusable: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });

    this.menuWindow.removeMenu();

    // 150ms debounce ensures that any in-flight mousedown/click IPC event from the menu window
    // arrives in the main process before blur tears down the menu
    this.menuWindow.on('blur', () => {
      setTimeout(() => {
        if (this.isShowing && this.menuWindow && !this.menuWindow.isDestroyed() && !this.menuWindow.isFocused()) {
          this.hide();
        }
      }, 150);
    });

    this.menuWindow.webContents.on('before-input-event', (_event, input) => {
      if (input.key === 'Escape' && input.type === 'keyDown') {
        this.hide();
      }
    });

    const htmlContent = this.generateHtmlTemplate();
    this.menuWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`);
  }

  public show(options: ShowContextMenuOptions) {
    const { x, y, items, onSelect, parentWindow } = options;
    if (items.length === 0) return;

    this.currentOnSelect = onSelect;

    if (!this.menuWindow || this.menuWindow.isDestroyed()) {
      this.prewarm();
    }

    if (!this.menuWindow) return;

    this.parentDismissCleanup?.();
    this.parentDismissCleanup = null;
    if (parentWindow && !parentWindow.isDestroyed()) {
      const onParentDismiss = () => this.hide();
      parentWindow.once('move', onParentDismiss);
      parentWindow.once('minimize', onParentDismiss);
      this.parentDismissCleanup = () => {
        if (!parentWindow.isDestroyed()) {
          parentWindow.off('move', onParentDismiss);
          parentWindow.off('minimize', onParentDismiss);
        }
      };
    }

    // Calculate dimensions
    const width = 250;
    let height = 12; // top + bottom padding
    for (const item of items) {
      if (item.type === 'separator') {
        height += 9;
      } else {
        height += 34;
      }
    }

    // Clamp coordinates to the display work area so the menu never overflows off-screen
    const currentPoint = { x: Math.round(x), y: Math.round(y) };
    const display = screen.getDisplayNearestPoint(currentPoint);
    const workArea = display.workArea;

    let posX = currentPoint.x;
    let posY = currentPoint.y;

    if (posX + width > workArea.x + workArea.width) {
      posX = currentPoint.x - width;
    }
    if (posY + height > workArea.y + workArea.height) {
      posY = currentPoint.y - height;
    }

    posX = Math.max(workArea.x + 4, Math.min(posX, workArea.x + workArea.width - width - 4));
    posY = Math.max(workArea.y + 4, Math.min(posY, workArea.y + workArea.height - height - 4));

    this.menuWindow.setBounds({
      x: posX,
      y: posY,
      width,
      height,
    });

    this.isShowing = true;
    this.menuWindow.show();
    // Explicitly reposition post-show to override Linux window manager auto-centering
    this.menuWindow.setPosition(posX, posY);
    this.menuWindow.setSize(width, height);
    this.menuWindow.focus();

    this.menuWindow.webContents.send('desktop:context-menu:render', items);
  }

  public hide() {
    this.isShowing = false;
    this.currentOnSelect = null;
    this.parentDismissCleanup?.();
    this.parentDismissCleanup = null;
    if (this.menuWindow && !this.menuWindow.isDestroyed()) {
      this.menuWindow.hide();
    }
  }

  public destroy() {
    if (this.menuWindow && !this.menuWindow.isDestroyed()) {
      this.menuWindow.destroy();
      this.menuWindow = null;
    }
  }

  private generateHtmlTemplate(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      user-select: none;
      -webkit-user-select: none;
      -webkit-font-smoothing: antialiased;
    }
    body {
      background: transparent;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      padding: 0;
      margin: 0;
    }
    .menu-container {
      background: rgba(15, 23, 42, 0.95);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid rgba(51, 65, 85, 0.85);
      border-radius: 12px;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.6), 0 8px 10px -6px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      padding: 6px;
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .menu-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 34px;
      padding: 0 10px;
      border-radius: 8px;
      color: #e2e8f0;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.1s ease, color 0.1s ease, transform 0.05s ease;
      outline: none;
    }
    .menu-item:hover, .menu-item.active {
      background: rgba(99, 102, 241, 0.2);
      color: #ffffff;
    }
    .menu-item.primary {
      color: #a5b4fc;
      font-weight: 600;
    }
    .menu-item.primary:hover, .menu-item.primary.active {
      background: rgba(99, 102, 241, 0.35);
      color: #ffffff;
    }
    .menu-item.disabled {
      opacity: 0.35;
      cursor: not-allowed;
      pointer-events: none;
    }
    .menu-item-left {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
      flex: 1;
    }
    .menu-item-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      color: #94a3b8;
      flex-shrink: 0;
    }
    .menu-item:hover .menu-item-icon, .menu-item.active .menu-item-icon {
      color: #818cf8;
    }
    .menu-item.primary .menu-item-icon {
      color: #818cf8;
    }
    .menu-item-label {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .menu-item-shortcut {
      font-size: 11px;
      color: #64748b;
      margin-left: 8px;
      flex-shrink: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .separator {
      height: 1px;
      background: rgba(51, 65, 85, 0.6);
      margin: 4px 6px;
      flex-shrink: 0;
    }
  </style>
</head>
<body>
  <div id="container" class="menu-container"></div>

  <script>
    const ICONS = {
      save: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>',
      copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>',
      search: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>',
      image: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"></rect><circle cx="9" cy="9" r="2"></circle><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"></path></svg>',
      link: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>',
      tab: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path></svg>',
      back: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"></path><path d="M19 12H5"></path></svg>',
      forward: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 5 7 7-7 7"></path><path d="M5 12h14"></path></svg>',
      reload: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 21h5v-5"></path></svg>',
      inspect: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>',
      selectAll: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"></rect><line x1="9" y1="9" x2="15" y2="9"></line><line x1="9" y1="15" x2="15" y2="15"></line></svg>'
    };

    let activeIndex = -1;
    let menuItems = [];

    function renderItems(items) {
      const container = document.getElementById('container');
      container.innerHTML = '';
      menuItems = items.filter(it => it.type !== 'separator' && !it.disabled);
      activeIndex = -1;

      items.forEach((item, index) => {
        if (item.type === 'separator') {
          const sep = document.createElement('div');
          sep.className = 'separator';
          container.appendChild(sep);
          return;
        }

        const el = document.createElement('div');
        el.className = 'menu-item' + (item.variant === 'primary' ? ' primary' : '') + (item.disabled ? ' disabled' : '');
        el.setAttribute('data-id', item.id);

        const left = document.createElement('div');
        left.className = 'menu-item-left';

        if (item.icon && ICONS[item.icon]) {
          const iconSpan = document.createElement('span');
          iconSpan.className = 'menu-item-icon';
          iconSpan.innerHTML = ICONS[item.icon];
          left.appendChild(iconSpan);
        }

        const labelSpan = document.createElement('span');
        labelSpan.className = 'menu-item-label';
        labelSpan.textContent = item.label;
        left.appendChild(labelSpan);

        el.appendChild(left);

        if (item.shortcut) {
          const shortcutSpan = document.createElement('span');
          shortcutSpan.className = 'menu-item-shortcut';
          shortcutSpan.textContent = item.shortcut;
          el.appendChild(shortcutSpan);
        }

        const handleItemSelect = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!item.disabled && window.mindSpaceDesktop?.contextMenu) {
            window.mindSpaceDesktop.contextMenu.select(item.id);
          }
        };

        el.addEventListener('mousedown', handleItemSelect);
        el.addEventListener('click', handleItemSelect);

        el.addEventListener('mouseenter', () => {
          updateActiveIndex(menuItems.findIndex(m => m.id === item.id));
        });

        container.appendChild(el);
      });
    }

    function updateActiveIndex(newIndex) {
      const els = document.querySelectorAll('.menu-item:not(.disabled)');
      els.forEach(el => el.classList.remove('active'));
      activeIndex = newIndex;
      if (activeIndex >= 0 && activeIndex < els.length) {
        els[activeIndex].classList.add('active');
      }
    }

    window.addEventListener('keydown', (e) => {
      const selectable = document.querySelectorAll('.menu-item:not(.disabled)');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = (activeIndex + 1) % selectable.length;
        updateActiveIndex(next);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = (activeIndex - 1 + selectable.length) % selectable.length;
        updateActiveIndex(prev);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (activeIndex >= 0 && activeIndex < menuItems.length) {
          const item = menuItems[activeIndex];
          if (window.mindSpaceDesktop?.contextMenu) {
            window.mindSpaceDesktop.contextMenu.select(item.id);
          }
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (window.mindSpaceDesktop?.contextMenu) {
          window.mindSpaceDesktop.contextMenu.dismiss();
        }
      }
    });

    if (window.mindSpaceDesktop?.contextMenu) {
      window.mindSpaceDesktop.contextMenu.onRender((items) => {
        renderItems(items);
      });
    }
  </script>
</body>
</html>`;
  }
}
