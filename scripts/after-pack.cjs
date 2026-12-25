const fs = require('node:fs');
const path = require('node:path');

/**
 * Ensures files copied from mounts with restrictive modes (e.g. 0700) are
 * world-readable when installed as root via pacman/AppImage.
 */
function ensureWorldReadable(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;

  if (stat.isDirectory()) {
    const mode = stat.mode | 0o555;
    if (mode !== stat.mode) fs.chmodSync(targetPath, mode);
    for (const entry of fs.readdirSync(targetPath)) {
      ensureWorldReadable(path.join(targetPath, entry));
    }
    return;
  }

  const isExec = (stat.mode & 0o100) !== 0 && targetPath.endsWith('.node');
  const mode = isExec ? stat.mode | 0o555 : stat.mode | 0o444;
  if (mode !== stat.mode) {
    fs.chmodSync(targetPath, mode);
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') return;

  const resourcesDir = path.join(context.appOutDir, 'resources');
  ensureWorldReadable(path.join(resourcesDir, 'app.asar.unpacked'));
  ensureWorldReadable(path.join(resourcesDir, 'app.asar'));
  ensureWorldReadable(path.join(resourcesDir, 'icon.png'));

  // Normalize Linux icon assets packaged directly by fpm into /usr/share/icons/hicolor
  const buildDir = path.join(context.packager.projectDir, 'build');
  ensureWorldReadable(path.join(buildDir, 'icons'));
  ensureWorldReadable(path.join(buildDir, 'icon.png'));
  ensureWorldReadable(path.join(buildDir, 'icon-light.png'));
};
