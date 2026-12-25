import type { BrowserWindow, Event, Input } from 'electron';

export type DesktopShortcutAction =
  | 'open-omnibar'
  | 'new-workspace'
  | 'quick-save-note'
  | 'quick-save-url'
  | 'new-tab'
  | 'close-tab'
  | 'focus-omnibox'
  | 'toggle-sidebar'
  | 'toggle-theme-customizer'
  | 'open-settings'
  | 'escape-browser';

/**
 * Centralized keyboard shortcut dispatcher for MindSpace Desktop.
 * Attached via `before-input-event` on both `mainWindow.webContents`
 * and all active `WebContentsView`s (embedded research browser).
 */
export function handleDesktopInputEvent(
  event: Event,
  input: Input,
  mainWindow: BrowserWindow | null
): boolean {
  if (!mainWindow || mainWindow.isDestroyed() || input.type !== 'keyDown') {
    return false;
  }

  const isMod = Boolean(input.control || input.meta);
  const keyLower = input.key.toLowerCase();

  // 1. Toggle Developer Tools: F12 or Ctrl+Shift+I / Cmd+Option+I
  if (
    input.key === 'F12' ||
    (isMod && input.shift && keyLower === 'i') ||
    (input.meta && input.alt && keyLower === 'i')
  ) {
    event.preventDefault();
    mainWindow.webContents.toggleDevTools();
    return true;
  }

  // 2. Reload Window: Ctrl+R / Cmd+R, Ctrl+Shift+R, or F5
  if (isMod && input.shift && keyLower === 'r') {
    event.preventDefault();
    mainWindow.webContents.reloadIgnoringCache();
    return true;
  }
  if ((isMod && !input.shift && keyLower === 'r') || input.key === 'F5') {
    event.preventDefault();
    mainWindow.webContents.reload();
    return true;
  }

  // 3. Zoom Controls: Ctrl + / Ctrl - / Ctrl 0
  if (
    isMod &&
    !input.shift &&
    (input.key === '=' || input.key === '+' || input.code === 'Equal' || input.code === 'NumpadAdd')
  ) {
    event.preventDefault();
    const current = mainWindow.webContents.getZoomLevel();
    mainWindow.webContents.setZoomLevel(Math.min(current + 0.5, 3.0));
    return true;
  }
  if (isMod && input.shift && (input.key === '+' || input.code === 'Equal')) {
    event.preventDefault();
    const current = mainWindow.webContents.getZoomLevel();
    mainWindow.webContents.setZoomLevel(Math.min(current + 0.5, 3.0));
    return true;
  }
  if (isMod && (input.key === '-' || input.code === 'Minus' || input.code === 'NumpadSubtract')) {
    event.preventDefault();
    const current = mainWindow.webContents.getZoomLevel();
    mainWindow.webContents.setZoomLevel(Math.max(current - 0.5, -2.0));
    return true;
  }
  if (isMod && (input.key === '0' || input.code === 'Digit0' || input.code === 'Numpad0')) {
    event.preventDefault();
    mainWindow.webContents.setZoomLevel(0);
    return true;
  }

  // 4. Knowledge & Workspaces
  // Quick Search & Command Palette: Ctrl+K / Cmd+K
  if (isMod && !input.shift && keyLower === 'k') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'open-omnibar');
    return true;
  }

  // Quick Save Note: Ctrl+Shift+N / Cmd+Shift+N
  if (isMod && input.shift && keyLower === 'n') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'quick-save-note');
    return true;
  }

  // Quick Save URL: Ctrl+Shift+U / Cmd+Shift+U
  if (isMod && input.shift && keyLower === 'u') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'quick-save-url');
    return true;
  }

  // New Workspace: Ctrl+N / Cmd+N (without Shift)
  if (isMod && !input.shift && keyLower === 'n') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'new-workspace');
    return true;
  }

  // 5. Navigation & Tabs
  // New Browser Research Tab: Ctrl+T / Cmd+T (without Shift)
  if (isMod && !input.shift && keyLower === 't') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'new-tab');
    return true;
  }

  // Settings: Ctrl+, / Cmd+,
  if (isMod && !input.shift && (input.key === ',' || input.code === 'Comma')) {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'open-settings');
    return true;
  }

  // Theme & Appearance Settings: Ctrl+Shift+T / Cmd+Shift+T
  if (isMod && input.shift && keyLower === 't') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'toggle-theme-customizer');
    return true;
  }

  // Close Current Tab: Ctrl+W / Cmd+W
  if (isMod && !input.shift && keyLower === 'w') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'close-tab');
    return true;
  }

  // Focus Omnibox URL: Ctrl+L / Cmd+L
  if (isMod && !input.shift && keyLower === 'l') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'focus-omnibox');
    return true;
  }

  // Toggle Sidebar: Ctrl+B / Cmd+B
  if (isMod && !input.shift && keyLower === 'b') {
    event.preventDefault();
    mainWindow.webContents.send('desktop:shortcut', 'toggle-sidebar');
    return true;
  }

  return false;
}
