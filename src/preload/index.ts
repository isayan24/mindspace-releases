import { contextBridge, ipcRenderer } from 'electron';
import type {
  SqliteWorkspace,
  SqliteNode,
  SqliteResource,
  SqliteSyncOutbox,
  SqliteAnnotation,
  SqliteScratchpad,
  NodeDetailResult,
} from '../main/db/types';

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

export interface DesktopBrowserAPI {
  attach: (
    bounds: BrowserBounds,
    initialUrl?: string,
    viewId?: string,
    workspaceId?: string | null,
    parentNodeId?: string | null
  ) => Promise<boolean>;
  setWorkspaceContext: (
    viewId: string,
    workspaceId: string | null,
    parentNodeId?: string | null
  ) => Promise<boolean>;
  updateBounds: (bounds: BrowserBounds) => Promise<boolean>;
  detach: (viewId?: string) => Promise<boolean>;
  destroyView: (viewId: string) => Promise<boolean>;
  inactivateView: (viewId: string) => Promise<boolean>;
  setVisible: (visible: boolean) => Promise<boolean>;
  navigate: (url: string) => Promise<boolean>;
  goBack: () => Promise<boolean>;
  goForward: () => Promise<boolean>;
  reload: () => Promise<boolean>;
  stop: () => Promise<boolean>;
  jumpToAnnotation: (annotationId: string) => Promise<boolean>;
  onEvent: (callback: (event: BrowserEvent) => void) => () => void;
  onOpenUrlInTab: (callback: (url: string) => void) => () => void;
}

export interface DesktopDatabaseAPI {
  status: () => Promise<{ isOpen: boolean; path: string; walMode: boolean; pendingOutbox: number; userId: string | null }>;
  workspaces: {
    list: () => Promise<SqliteWorkspace[]>;
    get: (id: string) => Promise<SqliteWorkspace | null>;
    create: (data: { id?: string; userId?: string; name: string; slug?: string; icon?: string | null; color?: string | null }) => Promise<SqliteWorkspace>;
    update: (id: string, data: { name?: string; slug?: string; icon?: string | null; color?: string | null }) => Promise<SqliteWorkspace | null>;
    delete: (id: string) => Promise<boolean>;
  };
  nodes: {
    list: (workspaceId: string) => Promise<SqliteNode[]>;
    get: (id: string) => Promise<NodeDetailResult | null>;
    create: (data: {
      id?: string;
      userId?: string;
      workspaceId: string;
      parentNodeId?: string | null;
      name: string;
      icon?: string | null;
      color?: string | null;
      nodeType?: 'MANUAL' | 'SOURCE_GROUP';
      sourceGroupKey?: string | null;
      sortOrder?: number;
    }) => Promise<SqliteNode>;
    update: (id: string, data: { name?: string; icon?: string | null; color?: string | null }) => Promise<SqliteNode | null>;
    move: (id: string, parentNodeId: string | null, workspaceId?: string) => Promise<SqliteNode>;
    reorder: (id: string, sortOrder: number) => Promise<boolean>;
    delete: (id: string) => Promise<boolean>;
  };
  resources: {
    list: (params: { workspaceId?: string | null; parentNodeId?: string | null }) => Promise<SqliteResource[]>;
    get: (id: string) => Promise<SqliteResource | null>;
    saveUrl: (data: {
      id?: string;
      userId?: string;
      workspaceId?: string | null;
      parentNodeId?: string | null;
      url: string;
      title?: string;
      description?: string;
    }) => Promise<SqliteResource>;
    saveText: (data: {
      id?: string;
      userId?: string;
      workspaceId?: string | null;
      parentNodeId?: string | null;
      title: string;
      content: string;
      description?: string | null;
    }) => Promise<SqliteResource>;
    update: (id: string, data: {
      title?: string;
      description?: string | null;
      content?: string;
      url?: string;
      metadata?: Record<string, unknown>;
    }) => Promise<SqliteResource | null>;
    move: (id: string, workspaceId: string | null, parentNodeId: string | null) => Promise<SqliteResource | null>;
    reorder: (id: string, sortOrder: number) => Promise<boolean>;
    delete: (id: string) => Promise<boolean>;
  };
  annotations: {
    listByUrl: (url: string) => Promise<SqliteAnnotation[]>;
    listByResource: (resourceId: string) => Promise<SqliteAnnotation[]>;
    create: (data: {
      id?: string;
      resourceId?: string | null;
      url: string;
      exactText: string;
      prefixText?: string | null;
      suffixText?: string | null;
      domSelector?: string | null;
      color?: 'yellow' | 'green' | 'blue' | 'coral';
      note?: string | null;
    }) => Promise<SqliteAnnotation>;
    update: (id: string, data: {
      color?: 'yellow' | 'green' | 'blue' | 'coral';
      note?: string | null;
      resourceId?: string | null;
    }) => Promise<SqliteAnnotation>;
    delete: (id: string) => Promise<boolean>;
    linkToResource: (url: string, resourceId: string) => Promise<number>;
  };
  batch: {
    move: (data: {
      resourceIds: string[];
      folderIds: string[];
      target: { workspaceId: string | null; parentNodeId: string | null };
    }) => Promise<{ movedResources: number; movedFolders: number }>;
    delete: (data: {
      resourceIds: string[];
      folderIds: string[];
    }) => Promise<{ deletedResources: number; deletedFolders: number }>;
  };
  scratchpads: {
    get: (workspaceId: string) => Promise<SqliteScratchpad | null>;
    save: (
      workspaceId: string,
      data: { elements: unknown[]; appState?: Record<string, unknown>; files?: Record<string, unknown> }
    ) => Promise<SqliteScratchpad>;
  };
  outbox: {
    list: (limit?: number) => Promise<SqliteSyncOutbox[]>;
    getPendingCount: () => Promise<number>;
  };
  seed: (data: {
    userId: string;
    workspaces?: any[];
    nodes?: any[];
    resources?: any[];
  }) => Promise<{ workspacesCount: number; nodesCount: number; resourcesCount: number }>;
  setActiveUser: (userId: string) => Promise<boolean>;
  getActiveUser: () => Promise<string | null>;
}

export interface DesktopSyncStatus {
  status: 'idle' | 'syncing' | 'waking' | 'offline' | 'error';
  pendingCount: number;
  lastSyncAt: number | null;
  errorMessage?: string;
}

export type DesktopSyncEvent =
  | { type: 'synced'; timestamp: number }
  | { type: 'error'; timestamp: number; error?: string };

export interface DesktopSyncAPI {
  status: () => Promise<DesktopSyncStatus>;
  trigger: () => Promise<DesktopSyncStatus>;
  setOnline: (online: boolean) => Promise<boolean>;
  onStateChange: (callback: (state: DesktopSyncStatus) => void) => () => void;
  onSyncEvent: (callback: (event: DesktopSyncEvent) => void) => () => void;
}

export interface DesktopMediaAPI {
  saveObject: (params: {
    buffer: ArrayBuffer | Uint8Array;
    filename: string;
    mimeType: string;
  }) => Promise<{ objectId: string; url: string; mimeType: string; sizeBytes: number }>;
  saveImage: (params: {
    buffer: ArrayBuffer | Uint8Array;
    filename: string;
    mimeType: string;
    title: string;
    description?: string | null;
    workspaceId?: string | null;
    parentNodeId?: string | null;
  }) => Promise<SqliteResource>;
  saveFile: (params: {
    buffer: ArrayBuffer | Uint8Array;
    filename: string;
    mimeType: string;
    title: string;
    description?: string | null;
    workspaceId?: string | null;
    parentNodeId?: string | null;
  }) => Promise<SqliteResource>;
  openInSystemApp: (objectIdOrResourceId: string) => Promise<{ success: boolean; error?: string }>;
  getMediaUrl: (objectId: string) => Promise<string | null>;
  clearCache: () => Promise<{ deletedFiles: number; freedBytes: number }>;
}

export interface DesktopAuthAPI {
  switchUser: (userId: string) => Promise<boolean>;
  signOut: (options?: { purgeData?: boolean }) => Promise<{ success: boolean; purged?: boolean }>;
  getActiveUser: () => Promise<string | null>;
}

export interface DesktopClipboardAPI {
  writeImage: (payload: { dataUrl?: string; buffer?: ArrayBuffer | Uint8Array }) => Promise<boolean>;
}

export interface MindSpaceDesktopAPI {
  isDesktop: true;
  platform: NodeJS.Platform;
  appVersion: string;
  openExternal: (url: string) => Promise<boolean>;
  retryConnection: () => Promise<void>;
  startGoogleAuth: () => Promise<{ success: boolean; error?: string }>;
  toggleDevTools: () => Promise<boolean>;
  reload: () => Promise<boolean>;
  setZoom: (action: 'in' | 'out' | 'reset') => Promise<number>;
  setWindowTheme: (mode: 'dark' | 'light') => void;
  getAppInfo: () => Promise<{ version: string; platform: string; arch: string }>;
  onShortcut: (callback: (shortcut: string) => void) => () => void;
  auth: DesktopAuthAPI;
  browser: DesktopBrowserAPI;
  db: DesktopDatabaseAPI;
  sync: DesktopSyncAPI;
  media: DesktopMediaAPI;
  clipboard: DesktopClipboardAPI;
  contextMenu: {
    select: (id: string) => void;
    dismiss: () => void;
    onRender: (callback: (items: any[]) => void) => () => void;
  };
}

const desktopAPI: MindSpaceDesktopAPI = {
  isDesktop: true,
  platform: typeof process !== 'undefined' ? process.platform : 'linux',
  appVersion: (typeof process !== 'undefined' && process.env?.npm_package_version) || '0.0.1',
  openExternal: (url: string) => ipcRenderer.invoke('desktop:open-external', url),
  retryConnection: () => ipcRenderer.invoke('desktop:retry-connection'),
  startGoogleAuth: () => ipcRenderer.invoke('desktop:start-google-auth'),
  toggleDevTools: () => ipcRenderer.invoke('desktop:toggle-devtools'),
  reload: () => ipcRenderer.invoke('desktop:reload'),
  setZoom: (action: 'in' | 'out' | 'reset') => ipcRenderer.invoke('desktop:zoom', action),
  setWindowTheme: (mode) => ipcRenderer.send('desktop:window-theme', mode),
  getAppInfo: () => ipcRenderer.invoke('desktop:get-app-info'),
  onShortcut: (callback: (shortcut: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, shortcut: string) => {
      callback(shortcut);
    };
    ipcRenderer.on('desktop:shortcut', listener);
    return () => {
      ipcRenderer.removeListener('desktop:shortcut', listener);
    };
  },
  auth: {
    switchUser: (userId: string) => ipcRenderer.invoke('desktop:auth:switch-user', userId),
    signOut: (options?: { purgeData?: boolean }) => ipcRenderer.invoke('desktop:auth:sign-out', options),
    getActiveUser: () => ipcRenderer.invoke('desktop:auth:get-active-user'),
  },
  browser: {
    attach: (
      bounds: BrowserBounds,
      initialUrl?: string,
      viewId?: string,
      workspaceId?: string | null,
      parentNodeId?: string | null
    ) =>
      ipcRenderer.invoke(
        'desktop:browser-attach',
        bounds,
        initialUrl,
        viewId,
        workspaceId,
        parentNodeId
      ),
    setWorkspaceContext: (
      viewId: string,
      workspaceId: string | null,
      parentNodeId?: string | null
    ) =>
      ipcRenderer.invoke(
        'desktop:browser-set-workspace-context',
        viewId,
        workspaceId,
        parentNodeId
      ),
    updateBounds: (bounds: BrowserBounds) =>
      ipcRenderer.invoke('desktop:browser-update-bounds', bounds),
    detach: (viewId?: string) => ipcRenderer.invoke('desktop:browser-detach', viewId),
    destroyView: (viewId: string) =>
      ipcRenderer.invoke('desktop:browser-destroy-view', viewId),
    inactivateView: (viewId: string) =>
      ipcRenderer.invoke('desktop:browser-inactivate-view', viewId),
    setVisible: (visible: boolean) =>
      ipcRenderer.invoke('desktop:browser-set-visible', visible),
    navigate: (url: string) => ipcRenderer.invoke('desktop:browser-navigate', url),
    goBack: () => ipcRenderer.invoke('desktop:browser-go-back'),
    goForward: () => ipcRenderer.invoke('desktop:browser-go-forward'),
    reload: () => ipcRenderer.invoke('desktop:browser-reload'),
    stop: () => ipcRenderer.invoke('desktop:browser-stop'),
    jumpToAnnotation: (annotationId: string) =>
      ipcRenderer.invoke('desktop:browser-jump-to-annotation', annotationId),
    onEvent: (callback: (event: BrowserEvent) => void) => {
      const listener = (_: any, data: BrowserEvent) => callback(data);
      ipcRenderer.on('desktop:browser-event', listener);
      return () => {
        ipcRenderer.removeListener('desktop:browser-event', listener);
      };
    },
    onOpenUrlInTab: (callback: (url: string) => void) => {
      const listener = (_: any, url: string) => {
        if (typeof url === 'string' && url.length > 0) {
          callback(url);
        }
      };
      ipcRenderer.on('desktop:open-in-app-tab', listener);
      return () => {
        ipcRenderer.removeListener('desktop:open-in-app-tab', listener);
      };
    },
  },
  db: {
    status: () => ipcRenderer.invoke('desktop:db:status'),
    workspaces: {
      list: () => ipcRenderer.invoke('desktop:db:workspaces:list'),
      get: (id: string) => ipcRenderer.invoke('desktop:db:workspaces:get', id),
      create: (data) => ipcRenderer.invoke('desktop:db:workspaces:create', data),
      update: (id: string, data) => ipcRenderer.invoke('desktop:db:workspaces:update', id, data),
      delete: (id: string) => ipcRenderer.invoke('desktop:db:workspaces:delete', id),
    },
    nodes: {
      list: (workspaceId: string) => ipcRenderer.invoke('desktop:db:nodes:list', workspaceId),
      get: (id: string) => ipcRenderer.invoke('desktop:db:nodes:get', id),
      create: (data) => ipcRenderer.invoke('desktop:db:nodes:create', data),
      update: (id: string, data) => ipcRenderer.invoke('desktop:db:nodes:update', id, data),
      move: (id: string, parentNodeId: string | null, workspaceId?: string) =>
        ipcRenderer.invoke('desktop:db:nodes:move', id, parentNodeId, workspaceId),
      reorder: (id: string, sortOrder: number) =>
        ipcRenderer.invoke('desktop:db:nodes:reorder', id, sortOrder),
      delete: (id: string) => ipcRenderer.invoke('desktop:db:nodes:delete', id),
    },
    resources: {
      list: (params) => ipcRenderer.invoke('desktop:db:resources:list', params),
      get: (id: string) => ipcRenderer.invoke('desktop:db:resources:get', id),
      saveUrl: (data) => ipcRenderer.invoke('desktop:db:resources:save-url', data),
      saveText: (data) => ipcRenderer.invoke('desktop:db:resources:save-text', data),
      update: (id: string, data) => ipcRenderer.invoke('desktop:db:resources:update', id, data),
      move: (id: string, workspaceId: string | null, parentNodeId: string | null) =>
        ipcRenderer.invoke('desktop:db:resources:move', id, workspaceId, parentNodeId),
      reorder: (id: string, sortOrder: number) =>
        ipcRenderer.invoke('desktop:db:resources:reorder', id, sortOrder),
      delete: (id: string) => ipcRenderer.invoke('desktop:db:resources:delete', id),
    },
    annotations: {
      listByUrl: (url: string) => ipcRenderer.invoke('desktop:db:annotations:list-by-url', url),
      listByResource: (resourceId: string) =>
        ipcRenderer.invoke('desktop:db:annotations:list-by-resource', resourceId),
      create: (data: any) => ipcRenderer.invoke('desktop:db:annotations:create', data),
      update: (id: string, data: any) => ipcRenderer.invoke('desktop:db:annotations:update', id, data),
      delete: (id: string) => ipcRenderer.invoke('desktop:db:annotations:delete', id),
      linkToResource: (url: string, resourceId: string) =>
        ipcRenderer.invoke('desktop:db:annotations:link-to-resource', url, resourceId),
    },
    batch: {
      move: (data: any) => ipcRenderer.invoke('desktop:db:batch:move', data),
      delete: (data: any) => ipcRenderer.invoke('desktop:db:batch:delete', data),
    },
    scratchpads: {
      get: (workspaceId: string) => ipcRenderer.invoke('desktop:db:scratchpad:get', workspaceId),
      save: (workspaceId: string, data: any) => ipcRenderer.invoke('desktop:db:scratchpad:save', workspaceId, data),
    },
    outbox: {
      list: (limit?: number) => ipcRenderer.invoke('desktop:db:outbox:list', limit),
      getPendingCount: () => ipcRenderer.invoke('desktop:db:outbox:pending-count'),
    },
    seed: (data) => ipcRenderer.invoke('desktop:db:bootstrap:seed', data),
    setActiveUser: (userId: string) => ipcRenderer.invoke('desktop:db:set-active-user', userId),
    getActiveUser: () => ipcRenderer.invoke('desktop:db:get-active-user'),
  },
  sync: {
    status: () => ipcRenderer.invoke('desktop:sync:status'),
    trigger: () => ipcRenderer.invoke('desktop:sync:trigger'),
    setOnline: (online: boolean) => ipcRenderer.invoke('desktop:sync:set-online', online),
    onStateChange: (callback: (state: DesktopSyncStatus) => void) => {
      const listener = (_: any, data: DesktopSyncStatus) => callback(data);
      ipcRenderer.on('desktop:sync:state-change', listener);
      return () => {
        ipcRenderer.removeListener('desktop:sync:state-change', listener);
      };
    },
    onSyncEvent: (callback: (event: DesktopSyncEvent) => void) => {
      const listener = (_: any, data: DesktopSyncEvent) => callback(data);
      ipcRenderer.on('desktop:sync:event', listener);
      return () => {
        ipcRenderer.removeListener('desktop:sync:event', listener);
      };
    },
  },
  media: {
    saveObject: (params) => ipcRenderer.invoke('desktop:media:save-object', params),
    saveImage: (params) => ipcRenderer.invoke('desktop:media:save-image', params),
    saveFile: (params) => ipcRenderer.invoke('desktop:media:save-file', params),
    openInSystemApp: (objectIdOrResourceId: string) =>
      ipcRenderer.invoke('desktop:media:open-in-system-app', objectIdOrResourceId),
    getMediaUrl: (objectId: string) => ipcRenderer.invoke('desktop:media:get-url', objectId),
    clearCache: () => ipcRenderer.invoke('desktop:media:clear-cache'),
  },
  clipboard: {
    writeImage: (payload) => ipcRenderer.invoke('desktop:clipboard:write-image', payload),
  },
  contextMenu: {
    select: (id: string) => ipcRenderer.send('desktop:context-menu:select', id),
    dismiss: () => ipcRenderer.send('desktop:context-menu:dismiss'),
    onRender: (callback: (items: any[]) => void) => {
      const listener = (_: any, items: any[]) => callback(items);
      ipcRenderer.on('desktop:context-menu:render', listener);
      return () => {
        ipcRenderer.removeListener('desktop:context-menu:render', listener);
      };
    },
  },
};

try {
  contextBridge.exposeInMainWorld('mindSpaceDesktop', desktopAPI);
} catch (error) {
  console.error('Failed to expose mindSpaceDesktop API via contextBridge:', error);
}
