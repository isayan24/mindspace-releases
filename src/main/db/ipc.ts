import { ipcMain } from 'electron';
import type { DatabaseManager } from './database';
import type { MediaManager } from '../media/media-manager';
import type { SyncWorker } from '../sync/sync-worker';

export interface DatabaseIpcOptions {
  mediaManager?: MediaManager;
  syncWorker?: SyncWorker;
  clearCookies?: () => Promise<void>;
}

export function setupDatabaseIpc(dbManager: DatabaseManager, options?: DatabaseIpcOptions): void {
  // Database Status
  ipcMain.handle('desktop:db:status', async () => {
    if (!dbManager.isOpen()) {
      return {
        isOpen: false,
        path: '',
        walMode: false,
        pendingOutbox: 0,
        userId: null,
      };
    }
    const status = dbManager.getStatus();
    const pendingCount = dbManager.outbox.getPendingCount();
    return {
      ...status,
      pendingOutbox: pendingCount,
    };
  });

  let pendingUserLifecycleOp: Promise<void> = Promise.resolve();

  const serializeUserLifecycle = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = pendingUserLifecycleOp.then(fn, fn);
    pendingUserLifecycleOp = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  // User Session Management
  ipcMain.handle('desktop:auth:switch-user', async (_event, userId: unknown) => {
    if (typeof userId !== 'string' || !userId) {
      throw new Error('Valid userId is required to switch user');
    }
    return serializeUserLifecycle(async () => {
      if (dbManager.getCurrentUserId() === userId && dbManager.isOpen()) {
        options?.syncWorker?.start();
        return true;
      }
      await options?.syncWorker?.abortAndWait();
      dbManager.switchUser(userId);
      options?.syncWorker?.start();
      return true;
    });
  });

  ipcMain.handle('desktop:auth:sign-out', async (_event, signOutOptions?: unknown) => {
    return serializeUserLifecycle(async () => {
      const purgeData = Boolean(
        signOutOptions && typeof signOutOptions === 'object' && (signOutOptions as { purgeData?: boolean }).purgeData
      );
      const activeUserId = dbManager.getActiveUserId();

      console.log(`[MindSpace Desktop] Processing sign out (purgeData=${purgeData}, userId=${activeUserId})`);

      // 1. Stop background syncing and wait for any in-flight sync pass to abort/settle
      options?.syncWorker?.stop();
      await options?.syncWorker?.abortAndWait();

      // 2. Clear Electron session cookies
      if (options?.clearCookies) {
        await options.clearCookies();
      }

      // 3. Close active SQLite connection
      dbManager.closeUser();

      // 4. Optionally purge user directory and media directory from disk
      let purged = false;
      if (purgeData && activeUserId) {
        dbManager.purgeUserData(activeUserId);
        if (options?.mediaManager) {
          options.mediaManager.purgeUserMedia(activeUserId);
        }
        purged = true;
      }

      return { success: true, purged };
    });
  });

  ipcMain.handle('desktop:auth:get-active-user', async () => {
    return dbManager.getActiveUserId();
  });

  // Workspaces
  ipcMain.handle('desktop:db:workspaces:list', async () => {
    if (!dbManager.isOpen()) return [];
    return dbManager.workspaces.list();
  });

  ipcMain.handle('desktop:db:workspaces:get', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return null;
    return dbManager.workspaces.get(id);
  });

  ipcMain.handle('desktop:db:workspaces:create', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid workspace data payload');
    }
    const d = data as { id?: string; userId?: string; name: string; slug?: string };
    if (!d.name || typeof d.name !== 'string') {
      throw new Error('Workspace name is required');
    }
    return dbManager.workspaces.create({
      id: d.id,
      userId: d.userId || dbManager.getActiveUserId() || 'default-user',
      name: d.name,
      slug: d.slug,
    });
  });

  ipcMain.handle('desktop:db:workspaces:update', async (_event, id: unknown, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string' || !data || typeof data !== 'object') {
      throw new Error('Invalid update workspace payload');
    }
    return dbManager.workspaces.update(
      id,
      data as { name?: string; slug?: string; icon?: string | null; color?: string | null },
    );
  });

  ipcMain.handle('desktop:db:workspaces:delete', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return false;
    return dbManager.workspaces.delete(id);
  });

  // Nodes (Containers)
  ipcMain.handle('desktop:db:nodes:list', async (_event, workspaceId: unknown) => {
    if (!dbManager.isOpen() || typeof workspaceId !== 'string') return [];
    return dbManager.nodes.list(workspaceId);
  });

  ipcMain.handle('desktop:db:nodes:get', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return null;
    return dbManager.nodes.get(id);
  });

  ipcMain.handle('desktop:db:nodes:create', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid node data payload');
    }
    const d = data as {
      id?: string;
      userId?: string;
      workspaceId: string;
      parentNodeId?: string | null;
      name: string;
      nodeType?: 'MANUAL' | 'SOURCE_GROUP';
      sourceGroupKey?: string | null;
      sortOrder?: number;
    };
    if (!d.name || typeof d.name !== 'string' || !d.workspaceId) {
      throw new Error('Node name and workspaceId are required');
    }
    return dbManager.nodes.create({
      id: d.id,
      userId: d.userId || dbManager.getActiveUserId() || 'default-user',
      workspaceId: d.workspaceId,
      parentNodeId: d.parentNodeId ?? null,
      name: d.name,
      nodeType: d.nodeType,
      sourceGroupKey: d.sourceGroupKey,
      sortOrder: d.sortOrder,
    });
  });

  ipcMain.handle('desktop:db:nodes:update', async (_event, id: unknown, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string' || !data || typeof data !== 'object') {
      throw new Error('Invalid update node payload');
    }
    const d = data as { name?: string; icon?: string | null; color?: string | null };
    return dbManager.nodes.update(id, d);
  });

  ipcMain.handle('desktop:db:nodes:move', async (_event, id: unknown, parentNodeId: unknown, workspaceId?: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string') throw new Error('Invalid node id');
    const targetParent = typeof parentNodeId === 'string' ? parentNodeId : null;
    const targetWorkspace = typeof workspaceId === 'string' ? workspaceId : undefined;
    return dbManager.nodes.move(id, targetParent, targetWorkspace);
  });

  ipcMain.handle('desktop:db:nodes:reorder', async (_event, id: unknown, sortOrder: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string' || typeof sortOrder !== 'number') {
      throw new Error('Invalid reorder payload');
    }
    return dbManager.nodes.reorder(id, sortOrder);
  });

  ipcMain.handle('desktop:db:nodes:delete', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return false;
    return dbManager.nodes.delete(id);
  });

  // Resources
  ipcMain.handle('desktop:db:resources:list', async (_event, params: unknown) => {
    if (!dbManager.isOpen()) return [];
    const p = (params && typeof params === 'object' ? params : {}) as {
      workspaceId?: string | null;
      parentNodeId?: string | null;
    };
    return dbManager.resources.list(p);
  });

  ipcMain.handle('desktop:db:resources:get', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return null;
    return dbManager.resources.get(id);
  });

  ipcMain.handle('desktop:db:resources:save-url', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') throw new Error('Invalid save-url payload');
    const d = data as {
      id?: string;
      userId?: string;
      workspaceId?: string | null;
      parentNodeId?: string | null;
      url: string;
      title?: string;
      description?: string;
    };
    if (!d.url || typeof d.url !== 'string') {
      throw new Error('URL is required');
    }
    return dbManager.resources.saveUrl({
      id: d.id,
      userId: d.userId || dbManager.getActiveUserId() || 'default-user',
      workspaceId: d.workspaceId,
      parentNodeId: d.parentNodeId,
      url: d.url,
      title: d.title,
      description: d.description,
    });
  });

  ipcMain.handle('desktop:db:resources:save-text', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') throw new Error('Invalid save-text payload');
    const d = data as {
      id?: string;
      userId?: string;
      workspaceId?: string | null;
      parentNodeId?: string | null;
      title: string;
      content: string;
      description?: string | null;
    };
    if (!d.title || typeof d.title !== 'string') {
      throw new Error('Title is required');
    }
    return dbManager.resources.saveText({
      id: d.id,
      userId: d.userId || dbManager.getActiveUserId() || 'default-user',
      workspaceId: d.workspaceId,
      parentNodeId: d.parentNodeId,
      title: d.title,
      description: d.description,
      content: d.content || '',
    });
  });

  ipcMain.handle('desktop:db:resources:update', async (_event, id: unknown, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string' || !data || typeof data !== 'object') {
      throw new Error('Invalid update resource payload');
    }
    return dbManager.resources.update(id, data as {
      title?: string;
      description?: string | null;
      content?: string;
      url?: string;
      metadata?: Record<string, unknown>;
    });
  });

  ipcMain.handle('desktop:db:resources:move', async (_event, id: unknown, workspaceId: unknown, parentNodeId: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string') throw new Error('Invalid resource id');
    const targetWs = typeof workspaceId === 'string' ? workspaceId : null;
    const targetParent = typeof parentNodeId === 'string' ? parentNodeId : null;
    return dbManager.resources.move(id, targetWs, targetParent);
  });

  ipcMain.handle('desktop:db:resources:reorder', async (_event, id: unknown, sortOrder: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (typeof id !== 'string' || typeof sortOrder !== 'number') {
      throw new Error('Invalid resource reorder payload');
    }
    return dbManager.resources.reorder(id, sortOrder);
  });

  ipcMain.handle('desktop:db:resources:delete', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return false;
    return dbManager.resources.delete(id);
  });

  // Outbox / Sync status
  ipcMain.handle('desktop:db:outbox:list', async (_event, limit?: unknown) => {
    if (!dbManager.isOpen()) return [];
    const l = typeof limit === 'number' ? limit : 100;
    return dbManager.outbox.listPending(l);
  });

  ipcMain.handle('desktop:db:outbox:pending-count', async () => {
    if (!dbManager.isOpen()) return 0;
    return dbManager.outbox.getPendingCount();
  });

  // Initial Bootstrap Seeding
  const handleSeed = async (_event: unknown, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid seed payload');
    }
    const payload = data as Parameters<typeof dbManager.seed>[0];
    if (!payload.userId) {
      throw new Error('userId is required for seeding');
    }
    return dbManager.seed(payload);
  };

  ipcMain.handle('desktop:db:bootstrap:seed', handleSeed);
  ipcMain.handle('desktop:db:seed', handleSeed);

  // Active User session helpers
  ipcMain.handle('desktop:db:set-active-user', async (_event, userId: unknown) => {
    if (typeof userId === 'string' && userId) {
      dbManager.setActiveUserId(userId);
      return true;
    }
    return false;
  });

  ipcMain.handle('desktop:db:get-active-user', async () => {
    return dbManager.getActiveUserId();
  });

  // Annotations
  ipcMain.handle('desktop:db:annotations:list-by-url', async (_event, url: unknown) => {
    if (!dbManager.isOpen() || typeof url !== 'string') return [];
    return dbManager.annotations.listByUrl(url);
  });

  ipcMain.handle('desktop:db:annotations:list-by-resource', async (_event, resourceId: unknown) => {
    if (!dbManager.isOpen() || typeof resourceId !== 'string') return [];
    return dbManager.annotations.listByResource(resourceId);
  });

  ipcMain.handle('desktop:db:annotations:create', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    const userId = dbManager.getActiveUserId();
    if (!userId) throw new Error('No active user logged in');
    if (!data || typeof data !== 'object') throw new Error('Invalid annotation payload');
    return dbManager.annotations.create(data as any, userId);
  });

  ipcMain.handle('desktop:db:annotations:update', async (_event, id: unknown, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    const userId = dbManager.getActiveUserId();
    if (!userId) throw new Error('No active user logged in');
    if (typeof id !== 'string' || !data || typeof data !== 'object') {
      throw new Error('Invalid annotation update payload');
    }
    return dbManager.annotations.update(id, data as any, userId);
  });

  ipcMain.handle('desktop:db:annotations:delete', async (_event, id: unknown) => {
    if (!dbManager.isOpen() || typeof id !== 'string') return false;
    const userId = dbManager.getActiveUserId();
    if (!userId) throw new Error('No active user logged in');
    return dbManager.annotations.delete(id, userId);
  });

  ipcMain.handle('desktop:db:annotations:link-to-resource', async (_event, url: unknown, resourceId: unknown) => {
    if (!dbManager.isOpen() || typeof url !== 'string' || typeof resourceId !== 'string') return 0;
    const userId = dbManager.getActiveUserId();
    if (!userId) throw new Error('No active user logged in');
    return dbManager.annotations.linkAnnotationsToResource(url, resourceId, userId);
  });

  // Batch Operations
  ipcMain.handle('desktop:db:batch:move', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid batch move payload');
    }
    return dbManager.batchMove(data as any);
  });

  ipcMain.handle('desktop:db:batch:delete', async (_event, data: unknown) => {
    if (!dbManager.isOpen()) throw new Error('Database not open');
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid batch delete payload');
    }
    return dbManager.batchDelete(data as any);
  });

  // Scratchpads
  ipcMain.handle('desktop:db:scratchpad:get', async (_event, workspaceId: unknown) => {
    if (!dbManager.isOpen() || typeof workspaceId !== 'string') return null;
    return dbManager.scratchpads.get(workspaceId);
  });

  ipcMain.handle('desktop:db:scratchpad:save', async (_event, workspaceId: unknown, data: unknown) => {
    if (!dbManager.isOpen() || typeof workspaceId !== 'string') throw new Error('Database not open');
    const userId = dbManager.getActiveUserId();
    if (!userId) throw new Error('No active user logged in');
    if (!data || typeof data !== 'object') throw new Error('Invalid scratchpad payload');
    return dbManager.scratchpads.save(workspaceId, userId, data as any);
  });
}
