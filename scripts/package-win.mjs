import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopRoot = path.resolve(__dirname, '..');
const buildDir = path.join(desktopRoot, 'build');
const win32PrebuildDir = path.join(buildDir, 'win32-x64');
const win32Binary = path.join(win32PrebuildDir, 'better_sqlite3.node');
const releaseDir = path.join(desktopRoot, 'release');
const unpackedDir = path.join(releaseDir, 'win-unpacked');
const targetNodePath = path.join(
  unpackedDir,
  'resources',
  'app.asar.unpacked',
  'node_modules',
  'better-sqlite3',
  'build',
  'Release',
  'better_sqlite3.node'
);

// 1. Build TypeScript bundle
console.log('📦 Step 1: Compiling desktop source code with tsup...');
execSync('pnpm build', { cwd: desktopRoot, stdio: 'inherit' });

// 2. Ensure Windows prebuilt better_sqlite3.node is available
if (!fs.existsSync(win32Binary)) {
  console.log('📥 Step 2: Fetching Windows prebuilt SQLite binary (ABI 132 / Electron 34)...');
  fs.mkdirSync(win32PrebuildDir, { recursive: true });
  const tarUrl =
    'https://github.com/WiseLibs/better-sqlite3/releases/download/v11.10.0/better-sqlite3-v11.10.0-electron-v132-win32-x64.tar.gz';
  execSync(
    `curl -sL "${tarUrl}" | tar -xzf - -C "${win32PrebuildDir}" --strip-components=2 build/Release/better_sqlite3.node`,
    { stdio: 'inherit' }
  );
} else {
  console.log('✅ Step 2: Windows better-sqlite3 prebuild cached.');
}

// 3. Run electron-builder for Windows unpacked directory and zip
console.log('🔨 Step 3: Packaging Windows executable with electron-builder...');
execSync('npx electron-builder --win dir zip', { cwd: desktopRoot, stdio: 'inherit' });

// 4. Inject Windows native SQLite binary
console.log('🔌 Step 4: Injecting Windows native SQLite binary...');
if (fs.existsSync(targetNodePath)) {
  fs.copyFileSync(win32Binary, targetNodePath);
  console.log('✅ Injected Windows better_sqlite3.node into unpacked package');
} else {
  console.warn('⚠️ Warning: Target node path not found:', targetNodePath);
}

// 5. Re-archive the zip file with the injected Windows binary
console.log('🗜️  Step 5: Updating release zip package...');
const { version } = JSON.parse(
  fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8')
);
const zipName = `MindSpace-${version}.zip`;
const zipFile = path.join(releaseDir, zipName);
if (fs.existsSync(zipFile)) {
  fs.unlinkSync(zipFile);
}
execSync(`zip -rq "${zipName}" win-unpacked`, { cwd: releaseDir, stdio: 'inherit' });

console.log('\n🎉 Windows build completed successfully!');
console.log(`📁 Executable directory: ${unpackedDir}`);
console.log(`▶️  Executable file:      ${unpackedDir}/mindspace.exe`);
console.log(`📦 Portable archive:     ${zipFile}`);
