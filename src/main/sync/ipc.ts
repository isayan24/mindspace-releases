import { ipcMain } from 'electron';
import type { SyncWorker } from './sync-worker';
import type { GuardedIpcMain } from '../ipc-security';

export function setupSyncIpc(syncWorker: SyncWorker, ipc: GuardedIpcMain = ipcMain): void {
  ipc.handle('desktop:sync:status', async () => {
    return syncWorker.getStatus();
  });

  ipc.handle('desktop:sync:trigger', async () => {
    await syncWorker.triggerSync(true);
    return syncWorker.getStatus();
  });

  ipc.handle('desktop:sync:set-online', async (_event, online: unknown) => {
    syncWorker.setOnline(Boolean(online));
    return true;
  });
}
