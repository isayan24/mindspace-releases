export interface SqliteWorkspace {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  icon: string | null;
  color: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  resource_count?: number;
  node_count?: number;
}

export interface SqliteNode {
  id: string;
  user_id: string;
  workspace_id: string;
  parent_node_id: string | null;
  name: string;
  icon: string | null;
  color: string | null;
  node_type: 'MANUAL' | 'SOURCE_GROUP';
  source_group_key: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  children_count?: number;
  resource_count?: number;
}

export interface SqliteResource {
  id: string;
  user_id: string;
  workspace_id: string | null;
  parent_node_id: string | null;
  type: 'URL' | 'TEXT' | 'IMAGE' | 'VIDEO' | 'FILE' | 'CANVAS';
  title: string;
  description: string | null;
  url: string | null;
  text_content: string | null;
  object_id: string | null;
  domain: string | null;
  mime_type: string | null;
  metadata: string; // JSON string
  sort_order: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface SqliteObject {
  id: string;
  user_id: string;
  storage_provider: string;
  bucket: string;
  object_key: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  checksum: string | null;
  local_path: string | null;
  upload_status: 'LOCAL' | 'UPLOADING' | 'SYNCED' | 'FAILED';
  created_at: number;
}

export interface SqliteSyncOutbox {
  id: string;
  user_id: string;
  entity_type: 'workspace' | 'node' | 'resource' | 'annotation' | 'scratchpad';
  entity_id: string;
  operation: 'CREATE' | 'UPDATE' | 'MOVE' | 'REORDER' | 'DELETE' | 'UPSERT';
  payload: string; // JSON string
  created_at: number;
  attempts: number;
  last_attempt_at: number | null;
  error_message: string | null;
  status: 'PENDING' | 'SYNCING' | 'FAILED';
}

export interface SqliteAnnotation {
  id: string;
  user_id: string;
  resource_id: string | null;
  url: string;
  exact_text: string;
  prefix_text: string | null;
  suffix_text: string | null;
  dom_selector: string | null;
  color: string;
  note: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface SqliteScratchpad {
  id: string;
  workspace_id: string;
  user_id: string;
  elements: string; // JSON string
  app_state: string; // JSON string
  files: string; // JSON string
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface NodeDetailResult extends SqliteNode {
  workspace: {
    id: string;
    name: string;
    slug: string;
  };
  children: SqliteNode[];
  ancestors: Array<{ id: string; name: string }>;
}
