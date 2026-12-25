import http from 'node:http';
import crypto from 'node:crypto';
import { shell, session, type BrowserWindow } from 'electron';

export interface AuthFlowOptions {
  appUrl: string;
  apiUrl: string;
  mainWindow: BrowserWindow;
}

export class DesktopAuthService {
  private activeServer: http.Server | null = null;
  private pendingTimeout: NodeJS.Timeout | null = null;
  private validStates = new Set<string>();
  private pendingResolvers: Array<(res: { success: boolean; error?: string }) => void> = [];

  async startGoogleAuth({ appUrl, apiUrl, mainWindow }: AuthFlowOptions): Promise<{ success: boolean; error?: string }> {
    return new Promise((resolve) => {
      this.pendingResolvers.push(resolve);

      const state = crypto.randomBytes(16).toString('hex');
      this.validStates.add(state);

      // Reset the 5-minute timeout on every attempt
      if (this.pendingTimeout) {
        clearTimeout(this.pendingTimeout);
      }
      this.pendingTimeout = setTimeout(() => {
        this.notifyResolvers({ success: false, error: 'Authentication timed out after 5 minutes' });
        this.cleanup();
      }, 5 * 60 * 1000);

      // If a loopback server is already running, register state and open external browser immediately
      if (this.activeServer && this.activeServer.listening) {
        const address = this.activeServer.address();
        const activePort = typeof address === 'object' && address ? address.port : 4002;
        const authRedirectUrl = `${appUrl}/login?desktop_port=${activePort}&desktop_state=${state}`;
        console.log(`[Desktop Auth] Reusing existing server on port ${activePort} with new state: ${state}`);
        shell.openExternal(authRedirectUrl);
        return;
      }

      const preferredPort = 4002;

      const server = http.createServer(async (req, res) => {
        try {
          if (!req.url?.startsWith('/callback')) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
            return;
          }

          const currentAddress = server.address();
          const boundPort = typeof currentAddress === 'object' && currentAddress ? currentAddress.port : preferredPort;
          const callbackUrl = new URL(req.url, `http://127.0.0.1:${boundPort}`);
          const returnedState = callbackUrl.searchParams.get('state');
          const cookieName = callbackUrl.searchParams.get('cookieName') || '__Secure-mindspace.session_token';
          let cookieValue = callbackUrl.searchParams.get('cookieValue') || callbackUrl.searchParams.get('token');

          console.log('[Desktop Auth] Received loopback callback:', {
            url: req.url,
            returnedState,
            validStates: Array.from(this.validStates),
            cookieName,
            hasValue: Boolean(cookieValue),
            valuePreview: cookieValue ? `${cookieValue.slice(0, 15)}...` : null,
          });

          const isStateValid = returnedState ? this.validStates.has(returnedState) : false;
          const isValueValid = Boolean(
            cookieValue &&
            cookieValue !== 'undefined' &&
            cookieValue !== 'null' &&
            cookieValue.trim().length > 0
          );

          if (!isStateValid || !isValueValid) {
            console.error('[Desktop Auth] Loopback validation failed:', { isStateValid, isValueValid });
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
            this.notifyResolvers({ success: false, error: 'Invalid state or missing token' });
            this.cleanup();
            return;
          }

          // At this point cookieValue is guaranteed valid and non-null
          let finalCookieValue = cookieValue!;

          // If raw token arrived without HMAC signature and secret is available in env, sign it with base64url
          const secret = process.env.BETTER_AUTH_SECRET || process.env.SESSION_SECRET;
          if (!finalCookieValue.includes('.') && secret) {
            const signature = crypto.createHmac('sha256', secret).update(finalCookieValue).digest('base64url');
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

          console.log(
            `[Desktop Auth] Applying session cookies: secureName=${secureCookieName}, insecureName=${insecureCookieName}, expires=${new Date(expirationDate * 1000).toISOString()}`
          );

          const cookieSpecs: Array<Parameters<typeof session.defaultSession.cookies.set>[0]> = [];

          // 1. App URL (e.g. https://mindspace-v1.vercel.app or http://localhost:3000)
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

          // 2. API URL (e.g. https://secondbrain-f35w.onrender.com or http://localhost:4000)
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

          for (const spec of cookieSpecs) {
            try {
              await session.defaultSession.cookies.set(spec);
              console.log(
                `[Desktop Auth] Set persistent cookie "${spec.name}" for ${spec.url} (expires: ${new Date((spec.expirationDate || 0) * 1000).toISOString()})`
              );
            } catch (err) {
              console.error(`[Desktop Auth] Failed to set cookie "${spec.name}" for ${spec.url}:`, err);
            }
          }

          // Force Chromium to flush in-memory cookie store to disk SQLite database immediately
          try {
            await session.defaultSession.cookies.flushStore();
            console.log('[Desktop Auth] Flushed cookie store to persistent disk');
          } catch (flushErr) {
            console.error('[Desktop Auth] Failed to flush cookie store:', flushErr);
          }

          const currentCookies = await session.defaultSession.cookies.get({});
          console.log('[Desktop Auth] Electron session now has cookies:', currentCookies.map((c) => c.name));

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

          // Bring Electron window to front and reload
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

          this.notifyResolvers({ success: true });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : 'Unknown error during authentication callback';
          console.error('[Desktop Auth] Callback processing error:', message);
          this.notifyResolvers({ success: false, error: message });
        } finally {
          this.cleanup();
        }
      });

      this.activeServer = server;

      const startListening = (port: number) => {
        server.listen(port, '127.0.0.1', () => {
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          const authRedirectUrl = `${appUrl}/login?desktop_port=${boundPort}&desktop_state=${state}`;
          console.log(`[Desktop Auth] Loopback server listening on 127.0.0.1:${boundPort}`);
          shell.openExternal(authRedirectUrl);
        });
      };

      server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          console.warn(`[Desktop Auth] Port ${preferredPort} in use, retrying on random port...`);
          startListening(0);
          return;
        }
        this.notifyResolvers({ success: false, error: `Failed to bind local loopback server: ${err.message}` });
        this.cleanup();
      });

      startListening(preferredPort);
    });
  }

  private notifyResolvers(result: { success: boolean; error?: string }): void {
    const resolvers = [...this.pendingResolvers];
    this.pendingResolvers = [];
    for (const res of resolvers) {
      res(result);
    }
  }

  cleanup(): void {
    if (this.pendingTimeout) {
      clearTimeout(this.pendingTimeout);
      this.pendingTimeout = null;
    }
    this.validStates.clear();
    this.pendingResolvers = [];
    if (this.activeServer) {
      this.activeServer.close();
      this.activeServer = null;
    }
  }
}
