import { ipcMain } from 'electron';
import type { SyncWorker } from './sync-worker';

export function setupSyncIpc(syncWorker: SyncWorker): void {
  ipcMain.handle('desktop:sync:status', async () => {
    return syncWorker.getStatus();
  });

  ipcMain.handle('desktop:sync:trigger', async () => {
    await syncWorker.triggerSync(true);
    return syncWorker.getStatus();
  });

  ipcMain.handle('desktop:sync:set-online', async (_event, online: unknown) => {
    syncWorker.setOnline(Boolean(online));
    return true;
  });
}
