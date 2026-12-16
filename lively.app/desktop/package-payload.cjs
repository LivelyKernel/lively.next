// Keep cyclic Bun links inside tar during Velopack packaging. Extract into a
// writable cache so signed apps and read-only AppImages remain unchanged.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const manifestName = '.lively-package-payload.json';
const archiveName = '.lively-package-payload.tar';

function desktopDataDir () {
  if (process.env.LIVELY_APP_DATA_DIR) return process.env.LIVELY_APP_DATA_DIR;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'lively.next');
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'lively.next');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'lively.next');
}

function pathIsInside (root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function desktopCacheDir () {
  if (process.env.LIVELY_APP_CACHE_DIR) return process.env.LIVELY_APP_CACHE_DIR;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'lively.next');
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'lively.next', 'Cache');
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'lively.next');
}

async function stagePackagedSources (sourceRoot, stagingParent) {
  const backup = fs.mkdtempSync(path.join(stagingParent, '.velopack-source-'));
  const original = path.join(backup, 'app');
  fs.renameSync(sourceRoot, original);
  const restore = () => {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
    fs.renameSync(original, sourceRoot);
    fs.rmSync(backup, { recursive: true, force: true });
  };
  try {
    fs.mkdirSync(sourceRoot);
    const archive = path.join(sourceRoot, archiveName);
    execFileSync('tar', ['-cf', archive, '-C', original, '.'], { stdio: 'inherit' });
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
    fs.writeFileSync(path.join(sourceRoot, manifestName), JSON.stringify({ sha256: hash.digest('hex') }) + '\n');
    return restore;
  } catch (error) {
    restore();
    throw error;
  }
}

function preparePackagedSources (sourceRoot, log = () => {}) {
  const manifest = path.join(sourceRoot, manifestName);
  if (!fs.existsSync(manifest)) return sourceRoot;
  const { sha256 } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid packaged source payload hash');
  // ponytail: retain caches by payload hash; clear the app cache to remove old versions.
  const cache = path.join(desktopCacheDir(), 'package-payload');
  const root = path.join(cache, sha256);
  const ready = path.join(root, '.lively-payload-ready');
  if (fs.existsSync(ready)) return root;
  fs.mkdirSync(cache, { recursive: true });
  const staging = fs.mkdtempSync(path.join(cache, '.extract-'));
  try {
    log('extracting packaged sources into ' + root);
    execFileSync('tar', ['-xf', path.join(sourceRoot, archiveName), '-C', staging], { stdio: 'inherit' });
    fs.writeFileSync(path.join(staging, '.lively-payload-ready'), sha256);
    try {
      fs.renameSync(staging, root);
    } catch (error) {
      // Another desktop/updater process may have finished the same extraction.
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !fs.existsSync(ready)) throw error;
    }
    return root;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function seedPackagedPartsbin (sourceRoot, runtimeRoot) {
  const projects = path.join(runtimeRoot, 'local_projects');
  const target = path.join(projects, 'LivelyKernel--partsbin');
  // Existing checkouts, including local edits, belong to the user.
  if (fs.existsSync(target)) return;
  fs.mkdirSync(projects, { recursive: true });
  const staging = fs.mkdtempSync(path.join(projects, '.partsbin-'));
  const source = path.join(sourceRoot, 'local_projects', 'LivelyKernel--partsbin');
  const links = [];
  try {
    const canonicalRoot = fs.realpathSync(sourceRoot);
    // fs.cp copies junctions as symlinks, requiring Windows symlink privileges
    // and retaining absolute targets in the application payload.
    fs.cpSync(source, staging, { recursive: true, filter: (from, to) => {
      if (!fs.lstatSync(from).isSymbolicLink()) return true;
      links.push({ from, to });
      return false;
    } });
    for (const { from, to } of links) {
      const stat = fs.statSync(from);
      if (!stat.isDirectory()) {
        fs.copyFileSync(from, to);
        fs.chmodSync(to, stat.mode & 0o777);
        continue;
      }
      const relative = path.relative(canonicalRoot, fs.realpathSync(from));
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('Packaged PartsBin dependency escapes source root: ' + from);
      }
      const runtimeTarget = path.join(runtimeRoot, relative);
      const runtimeLink = path.join(target, path.relative(source, from));
      fs.symlinkSync(process.platform === 'win32' ? runtimeTarget
        : path.relative(path.dirname(runtimeLink), runtimeTarget), to,
        process.platform === 'win32' ? 'junction' : 'dir');
    }
    fs.renameSync(staging, target);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

module.exports = { desktopCacheDir, desktopDataDir, pathIsInside, manifestName, preparePackagedSources, stagePackagedSources, seedPackagedPartsbin };
