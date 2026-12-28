import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';

export interface IpcSenderPolicy {
  getMainWindow: () => BrowserWindow | null;
  appOrigin: string | undefined;
  isOfflinePageUrl?: (url: string) => boolean;
  isRegisteredBrowserView?: (webContents: WebContents) => boolean;
}

export interface GuardedIpcMain {
  handle: (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
  ) => void;
}

export function isMainAppSender(event: IpcMainInvokeEvent, policy: IpcSenderPolicy): boolean {
  const mainWindow = policy.getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const senderFrame = event.senderFrame;
  if (!senderFrame || senderFrame !== mainWindow.webContents.mainFrame) return false;
  if (!policy.appOrigin) return false;
  return senderFrame.origin === policy.appOrigin;
}

export function assertMainAppSender(
  event: IpcMainInvokeEvent,
  policy: IpcSenderPolicy,
  channel?: string,
): void {
  if (isMainAppSender(event, policy)) return;
  throw new Error(`Unauthorized IPC sender${channel ? ` for ${channel}` : ''}`);
}

export function assertAppOrOfflineSender(
  event: IpcMainInvokeEvent,
  policy: IpcSenderPolicy,
  channel?: string,
): void {
  if (isMainAppSender(event, policy)) return;
  const mainWindow = policy.getMainWindow();
  const senderFrame = event.senderFrame;
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    senderFrame &&
    senderFrame === mainWindow.webContents.mainFrame &&
    policy.isOfflinePageUrl?.(senderFrame.url)
  ) {
    return;
  }
  throw new Error(`Unauthorized IPC sender${channel ? ` for ${channel}` : ''}`);
}

export function assertAppOrBrowserViewSender(
  event: IpcMainInvokeEvent,
  policy: IpcSenderPolicy,
  channel?: string,
): void {
  if (isMainAppSender(event, policy)) return;
  const senderFrame = event.senderFrame;
  if (
    senderFrame &&
    senderFrame === event.sender.mainFrame &&
    policy.isRegisteredBrowserView?.(event.sender)
  ) {
    return;
  }
  throw new Error(`Unauthorized IPC sender${channel ? ` for ${channel}` : ''}`);
}

export function createGuardedIpcMain(
  ipc: Pick<IpcMain, 'handle'>,
  policy: IpcSenderPolicy,
  options?: {
    allowOfflineChannels?: ReadonlySet<string>;
    allowBrowserViewChannels?: ReadonlySet<string>;
  },
): GuardedIpcMain {
  return {
    handle(channel, listener) {
      ipc.handle(channel, (event, ...args) => {
        if (options?.allowOfflineChannels?.has(channel)) {
          assertAppOrOfflineSender(event, policy, channel);
        } else if (options?.allowBrowserViewChannels?.has(channel)) {
          assertAppOrBrowserViewSender(event, policy, channel);
        } else {
          assertMainAppSender(event, policy, channel);
        }
        return listener(event, ...args);
      });
    },
  };
}
