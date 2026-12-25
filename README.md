# Save Me Desktop (Electron Shell)

The desktop client for Save Me, built on Electron and designed for Linux (specifically optimized for Arch Linux and Wayland compositors such as Niri and Hyprland).

## Architecture & Security Principles

This package implements the desktop shell and embedded browser engine:
1. **Isolated Workspace**: Kept completely decoupled from `@mindspace/web` and `@mindspace/api`.
2. **Context Isolation**: `contextIsolation: true`, `nodeIntegration: false`, and sandboxing enabled.
3. **Local SQLite Authoritative Store (`better-sqlite3`)**:
   - High-performance embedded SQLite database configured with Write-Ahead Logging (`WAL` mode) and foreign keys enabled.
   - Stored in XDG-compliant path: `$XDG_DATA_HOME/saveme/data.db` (fallback: `~/.local/share/saveme/data.db`).
   - Relational repositories for `workspaces`, `nodes`, `resources`, `objects`, `sync_outbox`, and `sync_metadata`.
   - Client-generated canonical UUID v4 identifiers and sub-millisecond local hierarchy traversal.
4. **Transactional Outbox Engine & Background Sync (`SyncWorker`)**:
   - Every local mutation atomically updates the data table and enqueues an operation into `sync_outbox`.
   - Asynchronous background sync worker pushes outbox operations to Fastify (`POST /api/v1/sync/batch`) and pulls remote deltas (`GET /api/v1/sync/pull`).
   - Hybrid triggers: 500ms debounced local mutation trigger, online reconnection trigger, window focus trigger, and 30s heartbeat.
   - Idempotency ledger and soft-delete tombstone tracking ensure zero duplication and reliable multi-device convergence.
5. **Local Media Cache & Privileged Custom Protocol (`saveme-media://`)**:
   - Image captures, screenshots, and clippings are saved directly to local disk at `$XDG_DATA_HOME/saveme/media/<user_id>/`.
   - Registered privileged scheme `saveme-media://<objectId>` streams local binaries via Electron `net.fetch` with 0ms latency and CSP compliance.
   - Background worker acquires presigned S3/Backblaze B2 PUT URLs and streams binary buffers directly to object storage without API memory overhead.
6. **Multi-View Pool Manager (`DesktopBrowserManager`)**:
   - Manages multiple concurrent native `WebContentsView` instances (`MAX_POOL_SIZE = 8`) keyed by view ID.
   - 0ms instant tab switching between scratchpad and saved resources without reloading or losing state.
   - Automatic LRU eviction of the oldest background view when pool capacity is reached.
7. **Controlled IPC Bridge (`window.mindSpaceDesktop`)**:
   - `browser.*`: Native embedded browser controls (attach, detach, navigate, resize, events).
   - `db.*`: Direct CRUD for workspaces, nodes, resources, and outbox inspect.
   - `sync.*`: Live sync status, manual trigger, online mode toggle, and sync event listeners.
   - `media.*`: Local image persistence, object URL generation, and cache clearing.
8. **Memory Hibernation**:
   - `desktop:browser-inactivate-view`: Detaches and destroys specific background views on demand to free RAM.
9. **Untrusted External Navigation**:
   - Navigation restricted strictly to HTTP/HTTPS protocols; external schemes (`mailto:`, `tel:`) open in system handlers.
   - Popups (`target="_blank"`, `window.open`) are captured and routed into Save Me workspace tabs via auto-branching IPC events.
10. **System Browser Authentication**:
    - Google OAuth uses an ephemeral local loopback server (`127.0.0.1:4002`) to authenticate in the system browser without webview blocking.
11. **HTML5 Fullscreen Synchronization**:
    - Handles `enter-html-full-screen` and `leave-html-full-screen` on Wayland/Niri compositors, maximizing content to the monitor without coordinate glitches.

## Requirements

- **OS**: Arch Linux (X11 or Wayland / Niri)
- **Node.js**: >= 20.0.0
- **pnpm**: 10.x

## Development

Make sure the web app and API are running (from the monorepo root):
```bash
# In one terminal:
pnpm dev
```

Then in a second terminal, launch the desktop client:
```bash
# From monorepo root:
pnpm --filter @mindspace/desktop dev

# Or directly from apps/desktop:
pnpm dev
```

### Wayland & Niri Compatibility

On Arch Linux with Niri, Electron is launched with:
```bash
electron . --ozone-platform-hint=auto
```
This enables native Wayland window management, crisp fractional scaling, and standard Niri tiling and column borders without Xwayland blurring.

### Configuration / Environment Variables

The desktop app reads the following environment variables (with sensible local defaults):
- `MINDSPACE_APP_URL`: The frontend URL to load (defaults to `http://localhost:3000`).
- `MINDSPACE_API_URL`: The backend Fastify API URL (defaults to `http://localhost:4000`).

## Building

To compile the TypeScript main and preload processes:
```bash
pnpm --filter @mindspace/desktop build
```
The output files will be written to `apps/desktop/dist/`.
