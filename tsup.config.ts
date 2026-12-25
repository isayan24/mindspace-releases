import { defineConfig } from 'tsup';
import fs from 'node:fs';
import path from 'node:path';

export default defineConfig({
  entry: {
    main: 'src/main/index.ts',
    preload: 'src/preload/index.ts',
    'browser-preload': 'src/preload/browser-preload.ts',
    db: 'src/main/db/database.ts',
  },
  format: ['cjs'],
  outDir: 'dist',
  outExtension: () => ({ js: '.cjs' }),
  clean: true,
  sourcemap: true,
  external: ['electron', 'better-sqlite3'],
  target: 'node22',
  platform: 'node',
  dts: false,
  onSuccess: async () => {
    // Copy offline.html into dist for self-contained runtime resolution
    const srcHtml = path.resolve(__dirname, 'src/renderer/offline.html');
    const destHtml = path.resolve(__dirname, 'dist/offline.html');
    if (fs.existsSync(srcHtml)) {
      fs.copyFileSync(srcHtml, destHtml);
    }
    for (const name of ['icon.png', 'icon-light.png']) {
      fs.copyFileSync(path.resolve(__dirname, 'build', name), path.resolve(__dirname, 'dist', name));
    }
  },
});
