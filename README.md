# MindSpace Desktop

The desktop client for [MindSpace](https://mindspace.syan.space/), built with Electron for **Windows** and **Linux** (macOS coming soon).

MindSpace Desktop wraps the MindSpace web application (`https://mind.syan.space`) inside a native desktop shell that adds an offline-first SQLite store, background account sync (`https://mind-api.syan.space`), local media caching, and an embedded multi-tab research browser tied to your workspaces and folders.

## Download

Official installers are built automatically via GitHub Actions and published on [GitHub Releases](https://github.com/isayan24/mindspace-releases/releases):

- **Windows (x64):** `MindSpace-<version>.exe` (NSIS installer)
- **Linux (x64):** `MindSpace-<version>.AppImage` or `mindspace-<version>-x64.pacman`
- **macOS:** Coming soon

## Architecture & Security Principles

This repository contains the standalone Electron shell and embedded browser engine:

1. **Context Isolation**: `contextIsolation: true`, `nodeIntegration: false`, and sandboxing enabled.
2. **Local SQLite Authoritative Store (`better-sqlite3`)**:
   - Embedded SQLite database configured with Write-Ahead Logging (`WAL` mode) and foreign keys enabled.
   - Relational repositories for `workspaces`, `nodes`, `resources`, `objects`, `annotations`, `workspace_scratchpads`, `sync_outbox`, and `sync_metadata`.
   - Client-generated canonical UUID v4 identifiers for fast local hierarchy traversal.
3. **Transactional Outbox Engine & Background Sync (`SyncWorker`)**:
   - Local mutations atomically update the database and enqueue an operation into `sync_outbox`.
   - Background sync pushes outbox operations to the MindSpace API (`POST /api/v1/sync/batch`) and pulls remote deltas (`GET /api/v1/sync/pull`) when online.
   - Idempotency ledger and soft-delete tombstone tracking ensure reliable multi-device convergence.
4. **Local Media Cache & Custom Protocol (`saveme-media://`)**:
   - Captured images and clippings are stored locally and streamed via the privileged `saveme-media://<objectId>` scheme with CSP compliance.
5. **Multi-View Browser Pool (`DesktopBrowserManager`)**:
   - Manages concurrent native `WebContentsView` instances (`MAX_POOL_SIZE = 8`) for instant tab switching without losing state, with LRU eviction for inactive views.
6. **Controlled IPC Bridge (`window.mindSpaceDesktop`)**:
   - Exposes scoped controls for `browser.*`, `db.*`, `sync.*`, and `media.*`.
7. **Untrusted External Navigation**:
   - Restricts in-app navigation to HTTP/HTTPS; other schemes (`mailto:`, `tel:`) open in the system handler.
   - Popups (`target="_blank"`, `window.open`) route into MindSpace workspace tabs.
8. **System Browser Authentication**:
   - Google OAuth uses an ephemeral local loopback server (`127.0.0.1:4002`) so authentication runs in the user's system browser.
9. **Wayland & Fullscreen Support**:
   - Runs with `--ozone-platform-hint=auto` and `--enable-features=WaylandWindowDecorations` on Linux (including Wayland compositors such as Niri and Hyprland).

## Building from Source

### Requirements

- **Node.js**: >= 22
- **pnpm**: 10.x
- **OS**: Windows (x64) or Linux (x64). On Linux, `libarchive-tools` (`bsdtar`) is required to package `.pacman`.

### Local development

```sh
pnpm install
pnpm run check-types
pnpm run build
pnpm run rebuild
pnpm start
```

### Configuration / Environment Variables

When running in development (unpackaged), the app reads optional environment variables:

- `MINDSPACE_APP_URL`: Frontend URL to load (defaults to `http://localhost:3000`; packaged builds default to `https://mind.syan.space`).
- `MINDSPACE_API_URL`: Backend API URL (defaults to `http://localhost:4000`; packaged builds default to `https://mind-api.syan.space`).

### Packaging

```sh
# Linux (AppImage + pacman)
pnpm run package:linux

# Windows (NSIS installer, run on Windows)
pnpm run build && pnpm run rebuild && pnpm exec electron-builder --win nsis --publish never
```

Official releases are built automatically on GitHub-hosted `windows-latest` and `ubuntu-latest` runners via [`.github/workflows/desktop-release.yml`](.github/workflows/desktop-release.yml) whenever a `v*` tag is pushed.

## Code Signing Policy

Free code signing is intended to be provided by [SignPath.io](https://about.signpath.io/), with a certificate by [SignPath Foundation](https://signpath.org/) (application pending / in preparation; current builds may show an *Unknown publisher* prompt on Windows until signing is enabled).

- **Committers and reviewers:** [Sayan (@isayan24)](https://github.com/isayan24)
- **Approvers:** [Sayan (@isayan24)](https://github.com/isayan24)

### Privacy & Build Integrity

- Release binaries are compiled directly from this public repository on GitHub-hosted CI runners with no local prebuilt native binaries committed.
- MindSpace Desktop connects to `https://mind.syan.space` and `https://mind-api.syan.space` solely for account authentication, workspace syncing, and user-initiated browsing. It does not transfer personal information to unrelated third parties, collect advertising telemetry, or include malicious software.

## License

Released under the [MIT License](LICENSE).
