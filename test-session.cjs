
const { app, session, WebContentsView } = require('electron');
app.whenReady().then(() => {
  console.log('App ready');
  const s = session.fromPartition('persist:mindspace_browser');
  console.log('UA:', s.getUserAgent());
  s.setUserAgent(s.getUserAgent().replace(/Electron/\S+\s?/, ''));
  console.log('UA set');
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:mindspace_browser',
    }
  });
  console.log('WebContentsView created');
  app.quit();
});
