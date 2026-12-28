import http from 'node:http';
import crypto from 'node:crypto';
import { shell, session, type BrowserWindow } from 'electron';

export interface AuthFlowOptions {
  appUrl: string;
  apiUrl: string;
  mainWindow: BrowserWindow;
}

const ALLOWED_SESSION_COOKIE_NAMES = new Set([
  '__Secure-mindspace.session_token',
  'mindspace.session_token',
  '__Secure-better-auth.session_token',
  'better-auth.session_token',
]);

export class DesktopAuthService {
  private activeServer: http.Server | null = null;
  private isListening = false;
  private pendingOpenUrls: string[] = [];
  private pendingTimeout: NodeJS.Timeout | null = null;
  private pendingByState = new Map<string, (res: { success: boolean; error?: string }) => void>();

  async startGoogleAuth({ appUrl, apiUrl, mainWindow }: AuthFlowOptions): Promise<{ success: boolean; error?: string }> {
    return new Promise((resolve) => {
      const state = crypto.randomBytes(16).toString('hex');
      this.pendingByState.set(state, resolve);

      // Reset the 5-minute timeout on every attempt
      if (this.pendingTimeout) {
        clearTimeout(this.pendingTimeout);
      }
      this.pendingTimeout = setTimeout(() => {
        this.notifyAll({ success: false, error: 'Authentication timed out after 5 minutes' });
        this.cleanup();
      }, 5 * 60 * 1000);

      // Reuse an existing server (either already listening or currently binding) to avoid leaking duplicate servers
      if (this.activeServer) {
        if (this.isListening) {
          const address = this.activeServer.address();
          const activePort = typeof address === 'object' && address ? address.port : 4002;
          const authRedirectUrl = `${appUrl}/login?desktop_port=${activePort}&desktop_state=${state}`;
          shell.openExternal(authRedirectUrl);
        } else {
          // Queue until 'listening' emits so the bound port is known
          this.pendingOpenUrls.push(`${appUrl}/login?desktop_port=__PORT__&desktop_state=${state}`);
        }
        return;
      }

      const preferredPort = 4002;

      const server = http.createServer(async (req, res) => {
        let matchedState: string | null = null;
        let resolveMatched: ((res: { success: boolean; error?: string }) => void) | null = null;
        try {
          if (!req.url?.startsWith('/callback')) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
            return;
          }

          const currentAddress = server.address();
          const boundPort = typeof currentAddress === 'object' && currentAddress ? currentAddress.port : preferredPort;
          let callbackUrl: URL;
          try {
            callbackUrl = new URL(req.url, `http://127.0.0.1:${boundPort}`);
          } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Malformed callback URL');
            return;
          }

          const returnedState = callbackUrl.searchParams.get('state');
          const rawCookieName = callbackUrl.searchParams.get('cookieName') || '__Secure-mindspace.session_token';
          const cookieValue = callbackUrl.searchParams.get('cookieValue') || callbackUrl.searchParams.get('token');

          const isStateValid = Boolean(returnedState && this.pendingByState.has(returnedState));
          const isCookieNameValid = ALLOWED_SESSION_COOKIE_NAMES.has(rawCookieName);
          const cookieName = isCookieNameValid ? rawCookieName : '';
          const isValueValid = Boolean(
            cookieValue &&
              cookieValue !== 'undefined' &&
              cookieValue !== 'null' &&
              cookieValue.trim().length > 0,
          );

          console.log('[Desktop Auth] Received loopback callback:', {
            isStateValid,
            isCookieNameValid,
            hasValue: Boolean(cookieValue),
          });

          if (!isStateValid || !isCookieNameValid || !isValueValid || !returnedState) {
            console.error('[Desktop Auth] Loopback validation failed:', {
              isStateValid,
              isCookieNameValid,
              isValueValid,
            });
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`
              <!DOCTYPE html>
              <html>
                <body style="font-family: -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #0f172a; color: #f87171;">
                  <div style="text-align: center; max-width: 400px; padding: 2rem; background: #1e293b; border-radius: 12px; border: 1px solid #334155;">
                    <h2 style="margin-top: 0;">Authentication Failed</h2>
                    <p style="color: #cbd5e1; font-size: 14px;">Invalid authentication state or missing token.</p>
                    <p style="color: #94a3b8; font-size: 12px;">Please return to the MindSpace Desktop app and try signing in again.</p>
                  </div>
                </body>
              </html>
            `);
            return;
          }

          // Consume ONLY this single-use CSRF state token so overlapping attempts stay isolated,
          // while keeping a local reference so catch() ALWAYS settles this promise on error.
          matchedState = returnedState;
          resolveMatched = this.pendingByState.get(matchedState) ?? null;
          this.pendingByState.delete(matchedState);

          let finalCookieValue = cookieValue!;
          const secret = process.env.BETTER_AUTH_SECRET || process.env.SESSION_SECRET;
          if (!finalCookieValue.includes('.') && secret) {
            const signature = crypto.createHmac('sha256', secret).update(finalCookieValue).digest('base64');
            finalCookieValue = `${finalCookieValue}.${signature}`;
          }

          let expirationDate = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
          const expiresAtParam = callbackUrl.searchParams.get('expiresAt');
          if (expiresAtParam) {
            const parsed = Math.floor(new Date(expiresAtParam).getTime() / 1000);
            if (!Number.isNaN(parsed) && parsed > Math.floor(Date.now() / 1000)) {
              expirationDate = parsed;
            }
          }

          const appOrigin = new URL(appUrl);
          const apiOrigin = new URL(apiUrl);
          const insecureCookieName = cookieName.replace(/^__Secure-/, '');
          const secureCookieName = cookieName.startsWith('__Secure-') ? cookieName : `__Secure-${cookieName}`;

          const cookieSpecs: Array<Parameters<typeof session.defaultSession.cookies.set>[0]> = [];

          if (appOrigin.protocol === 'https:') {
            cookieSpecs.push({
              url: appUrl,
              name: secureCookieName,
              value: finalCookieValue,
              path: '/',
              httpOnly: true,
              sameSite: 'lax',
              secure: true,
              expirationDate,
            });
          }
          cookieSpecs.push({
            url: appUrl,
            name: insecureCookieName,
            value: finalCookieValue,
            path: '/',
            httpOnly: true,
            sameSite: 'lax',
            secure: appOrigin.protocol === 'https:',
            expirationDate,
          });

          if (apiOrigin.protocol === 'https:') {
            cookieSpecs.push({
              url: apiUrl,
              name: secureCookieName,
              value: finalCookieValue,
              path: '/',
              httpOnly: true,
              sameSite: 'no_restriction',
              secure: true,
              expirationDate,
            });
            cookieSpecs.push({
              url: apiUrl,
              name: insecureCookieName,
              value: finalCookieValue,
              path: '/',
              httpOnly: true,
              sameSite: 'no_restriction',
              secure: true,
              expirationDate,
            });
          } else {
            cookieSpecs.push({
              url: apiUrl,
              name: insecureCookieName,
              value: finalCookieValue,
              path: '/',
              httpOnly: true,
              sameSite: 'lax',
              secure: false,
              expirationDate,
            });
          }

          let cookiesSetCount = 0;
          for (const spec of cookieSpecs) {
            try {
              await session.defaultSession.cookies.set(spec);
              cookiesSetCount += 1;
            } catch (err) {
              console.error(`[Desktop Auth] Failed to set cookie "${spec.name}" for ${spec.url}:`, err);
            }
          }

          if (cookiesSetCount === 0) {
            const errMsg = 'Failed to persist session cookies in desktop browser store.';
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(errMsg);
            resolveMatched?.({ success: false, error: errMsg });
            return;
          }

          try {
            await session.defaultSession.cookies.flushStore();
          } catch (flushErr) {
            console.error('[Desktop Auth] Failed to flush cookie store:', flushErr);
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!DOCTYPE html>
            <html>
              <head>
                <title>MindSpace — Signed In</title>
                <meta name="viewport" content="width=device-width, initial-scale=1">
              </head>
              <body style="font-family: Geist, -apple-system, BlinkMacSystemFont, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0b0b0b; color: #ededed;">
                <div style="text-align: left; max-width: 440px; padding: 2.25rem; border-radius: 0px; background: #121212; border: 1px solid rgba(255,255,255,0.14);">
                  <div style="width: 36px; height: 36px; border: 1px solid rgba(240,138,89,0.45); background: rgba(240, 138, 89, 0.12); display: flex; align-items: center; justify-content: center; margin-bottom: 1.25rem;">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#f08a59" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                      <path d="M20 6L9 17l-5-5"/>
                    </svg>
                  </div>
                  <h2 style="color: #ededed; margin: 0 0 0.5rem 0; font-size: 22px; font-weight: 400;">Signed in successfully</h2>
                  <p style="color: #a3a3a3; font-size: 13px; line-height: 1.55; margin: 0 0 1.5rem 0;">You have authorized MindSpace Desktop. You can safely close this browser tab and return to the application.</p>
                  <button onclick="window.close()" style="background: #f08a59; color: #0b0b0b; border: 1px solid #f08a59; padding: 9px 16px; border-radius: 0px; font-family: monospace; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; cursor: pointer;">Close Tab</button>
                </div>
              </body>
            </html>
          `);

          if (!mainWindow.isDestroyed()) {
            if (process.platform !== 'linux' && mainWindow.isMinimized()) {
              mainWindow.restore();
            }
            mainWindow.show();
            mainWindow.focus();
            try {
              await mainWindow.loadURL(appUrl);
            } catch (err) {
              console.error('[Desktop Auth] Failed to reload app URL:', err);
            }
          }

          resolveMatched?.({ success: true });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : 'Unknown error during authentication callback';
          console.error('[Desktop Auth] Callback processing error:', message);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Authentication callback failed. Please try signing in again.');
          }
          if (resolveMatched) {
            resolveMatched({ success: false, error: message });
          } else if (matchedState) {
            const resolver = this.pendingByState.get(matchedState);
            this.pendingByState.delete(matchedState);
            resolver?.({ success: false, error: message });
          } else {
            this.notifyAll({ success: false, error: message });
          }
        } finally {
          // Only close the loopback server once every pending auth state has settled
          if (this.pendingByState.size === 0) {
            this.cleanup(false);
          }
        }
      });

      this.activeServer = server;
      this.isListening = false;

      const startListening = (port: number) => {
        server.removeAllListeners('listening');
        server.listen(port, '127.0.0.1', () => {
          this.isListening = true;
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          const authRedirectUrl = `${appUrl}/login?desktop_port=${boundPort}&desktop_state=${state}`;
          console.log(`[Desktop Auth] Loopback server listening on 127.0.0.1:${boundPort}`);
          shell.openExternal(authRedirectUrl);
          if (this.pendingOpenUrls.length > 0) {
            const queued = [...this.pendingOpenUrls];
            this.pendingOpenUrls = [];
            for (const template of queued) {
              shell.openExternal(template.replace('__PORT__', String(boundPort)));
            }
          }
        });
      };

      server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          console.warn(`[Desktop Auth] Port ${preferredPort} in use, retrying on random port...`);
          startListening(0);
          return;
        }
        this.notifyAll({ success: false, error: `Failed to bind local loopback server: ${err.message}` });
        this.cleanup();
      });

      startListening(preferredPort);
    });
  }

  private notifyAll(result: { success: boolean; error?: string }): void {
    const entries = Array.from(this.pendingByState.values());
    this.pendingByState.clear();
    for (const resolve of entries) {
      resolve(result);
    }
  }

  cleanup(forceCloseConnections = true): void {
    if (this.pendingTimeout) {
      clearTimeout(this.pendingTimeout);
      this.pendingTimeout = null;
    }
    this.isListening = false;
    this.pendingOpenUrls = [];
    if (this.pendingByState.size > 0) {
      this.notifyAll({ success: false, error: 'Authentication attempt was cancelled.' });
    }
    if (this.activeServer) {
      const server = this.activeServer;
      this.activeServer = null;
      server.closeIdleConnections?.();
      server.close();
      if (forceCloseConnections) {
        server.closeAllConnections?.();
      } else {
        const drainTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 500);
        drainTimer.unref?.();
      }
    }
  }
}
