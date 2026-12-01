/* global process */
import { resource } from 'lively.resources';

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// module cache experiment
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

export class ModuleTranslationCache {
  static get earliestDate () {
    return +(new Date('Sun Oct 18 2020 16:00:00 GMT-0800 (PST)'));
  }

  cacheModuleSource (moduleId, hash, source) { throw new Error('not yet implemented'); }
  fetchStoredModuleSource (moduleId) { throw new Error('not yet implemented'); }
  deleteCachedData (moduleId) { throw new Error('not yet implemented'); }
}

let nodejsCacheDirURL = null;
let tempFileCounter = 0;

function nodeFs () { return System._nodeRequire('fs'); }
function nodePath () { return System._nodeRequire('path'); }
function nodeUrl () { return System._nodeRequire('url'); }

async function writeFileAtomic (filePath, content) {
  const fs = nodeFs();
  const path = nodePath();
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.tmp.${process.pid}.${++tempFileCounter}.${Math.random().toString(36).slice(2)}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fs.promises.writeFile(tmpPath, content, 'utf8');
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    try { await fs.promises.unlink(tmpPath); } catch (_) {}
    if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') return;
    throw err;
  }
}

function moduleIdToSourcePath (moduleId) {
  return String(moduleId)
    .replace(/^file:\/\//, '')
    .replace(/^\/([a-z]:[\\/])/i, '$1')
    .replace(/\\/g, '/');
}

function normalizeModuleId (moduleId) {
  return moduleIdToSourcePath(moduleId)
    .replace(/^\/+/, '');
}

function escapeCachePathSegment (segment) {
  return segment.replace(/[<>:"|?*%~]/g, char =>
    `~${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function moduleIdToCachePath (moduleId) {
  return normalizeModuleId(moduleId)
    .split('/')
    .map(escapeCachePathSegment)
    .join('/');
}

function fileResourceForPath (path) {
  const normalized = path.replace(/\\/g, '/');
  if (/^[a-z]:\//i.test(normalized)) return resource(`file:///${normalized}`);
  if (normalized.startsWith('/')) return resource(`file://${normalized}`);
  return resource(`file://${normalized}`);
}

function prepareNodejsCaching () {
  const fs = System._nodeRequire('fs');
  const path = System._nodeRequire('path');
  const { pathToFileURL } = System._nodeRequire('url');
  const isWindows = process.platform === 'win32';
  const configuredCacheDir = process.env.LIVELY_MODULE_TRANSLATION_CACHE_DIR;
  const nodejsCacheRoot =
        !isWindows && process.cwd() === '/'
          ? path.join(process.env.HOME, '.lively.next')
          : process.cwd();
  const nodejsCacheDir = configuredCacheDir
    ? path.resolve(configuredCacheDir)
    : path.join(nodejsCacheRoot, '.module_cache');
  nodejsCacheDirURL = pathToFileURL(nodejsCacheDir).href;
  if (!fs.existsSync(nodejsCacheDir)) fs.mkdirSync(nodejsCacheDir, { recursive: true });
}

export class NodeModuleTranslationCache extends ModuleTranslationCache {
  constructor (cacheDir = null) {
    super();
    this._cacheDir = cacheDir;
  }

  get moduleCacheDir () {
    if (this._cacheDir) {
      const url = nodeUrl().pathToFileURL(nodePath().resolve(this._cacheDir)).href;
      return resource(url.endsWith('/') ? url : `${url}/`);
    }
    if (!nodejsCacheDirURL) prepareNodejsCaching();
    return resource(nodejsCacheDirURL.endsWith('/') ? nodejsCacheDirURL : `${nodejsCacheDirURL}/`);
  }

  _cacheFilePath (relPath) {
    const baseDir = nodeUrl().fileURLToPath(this.moduleCacheDir.url);
    return nodePath().join(baseDir, ...relPath.split('/').filter(Boolean));
  }

  async ensurePath (cacheRelPath, sourcePath = null) {
    const fs = nodeFs();
    const targetDir = this._cacheFilePath(cacheRelPath);
    await fs.promises.mkdir(targetDir, { recursive: true });
    if (!sourcePath) return;
    let url = ''; let sourceUrl = sourcePath.startsWith('/') ? '/' : '';
    const sourceDirs = sourcePath.split('/').filter(Boolean);
    const cacheDirs = cacheRelPath.split('/').filter(Boolean);
    for (let i = 0; i < cacheDirs.length; i++) {
      const dir = cacheDirs[i];
      url += dir + '/';
      sourceUrl += (sourceDirs[i] || dir) + '/';
      const pkgTarget = this._cacheFilePath(url + 'package.json');
      if (fs.existsSync(pkgTarget)) continue;
      const r = fileResourceForPath(sourceUrl + 'package.json');
      if (await r.exists()) {
        const packageInfo = await r.read();
        await writeFileAtomic(pkgTarget, packageInfo);
      }
    }
  }

  async dumpModuleCache () {
    for (const path in System._nodeRequire('module').Module._cache) {
      const r = resource('file://' + path);
      if (await r.exists()) { await this.cacheModuleSource(path, 'NO_HASH', await r.read()); }
    }
  }

  getFileName (moduleId) {
    const match = moduleId.match(/([^\/]*.)(\.js)?$/);
    return match ? match[0] : '';
  }

  async fetchStoredModuleSource (moduleId) {
    if (moduleId.endsWith('package.json')) return null;
    const cachePath = moduleIdToCachePath(moduleId);
    if (!this.getFileName(cachePath)) return null;
    const targetPath = this._cacheFilePath(cachePath);
    let raw;
    try {
      raw = await nodeFs().promises.readFile(targetPath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ENOTDIR') return null;
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.source !== 'string' || typeof parsed.hash !== 'string') return null;
      return {
        source: parsed.source,
        timestamp: parsed.timestamp ?? Date.now(),
        hash: parsed.hash,
        sourceMap: parsed.sourceMap ?? {},
        exports: Array.isArray(parsed.exports) ? parsed.exports : []
      };
    } catch (_) {
      // Corrupt or unparseable cache entry: treat as a miss so the caller re-translates
      // and atomically replaces it without racing concurrent writers.
      return null;
    }
  }

  async cacheModuleSource (moduleId, hash, source, exports = [], sourceMap = {}) {
    if (moduleId.endsWith('package.json')) return;
    const cachePath = moduleIdToCachePath(moduleId);
    const fname = this.getFileName(cachePath);
    if (!fname) return;
    const fpath = cachePath.replace(fname, '');
    const sourcePath = moduleIdToSourcePath(moduleId);
    const sourceDirPath = sourcePath.replace(this.getFileName(sourcePath), '');
    await this.ensurePath(fpath, sourceDirPath);
    const payload = JSON.stringify({
      hash: String(hash),
      source: String(source),
      timestamp: Date.now(),
      sourceMap: sourceMap ?? {},
      exports: (exports || []).map(({
        type, exported, local, fromModule
      }) => ({ type, exported, local, fromModule }))
    });
    await writeFileAtomic(this._cacheFilePath(cachePath), payload);
  }

  async deleteCachedData (moduleId) {
    const cachePath = moduleIdToCachePath(moduleId);
    const fname = this.getFileName(cachePath);
    if (!fname) return false;
    const targetPath = this._cacheFilePath(cachePath);
    const fs = nodeFs();
    let deleted = false;
    try {
      await fs.promises.unlink(targetPath);
      deleted = true;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'EISDIR' && err.code !== 'ENOTDIR') throw err;
    }
    const fpath = cachePath.replace(fname, '');
    for (const prefix of ['.hash_', '.source_map_', '.exports_']) {
      try {
        await fs.promises.unlink(this._cacheFilePath(fpath + prefix + fname));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    return deleted;
  }
}

export class BrowserModuleTranslationCache extends ModuleTranslationCache {
  constructor (dbName = 'lively.modules-module-translation-cache') {
    super();
    this.version = 2;
    this.sourceCodeCacheStoreName = 'sourceCodeStore';
    this.dbName = dbName;
    this.db = this.openDb();
  }

  openDb () {
    const req = System.global.indexedDB.open(this.version);
    return new Promise((resolve, reject) => {
      req.onsuccess = function (evt) { resolve(this.result); };
      req.onerror = evt => reject(evt.target);
      req.onupgradeneeded = (evt) =>
        evt.currentTarget.result.createObjectStore(this.sourceCodeCacheStoreName, { keyPath: 'moduleId' });
    });
  }

  deleteDb () {
    const req = System.global.indexedDB.deleteDatabase(this.dbName);
    return new Promise((resolve, reject) => {
      req.onerror = evt => reject(evt.target);
      req.onsuccess = evt => resolve(evt);
    });
  }

  async closeDb () {
    const db = await this.db;
    const req = db.close();
    return new Promise((resolve, reject) => {
      req.onsuccess = function (evt) { resolve(this.result); };
      req.onerror = evt => reject(evt.target.errorCode);
    });
  }

  async cacheModuleSource (moduleId, hash, source, exports = [], sourceMap = {}) {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([this.sourceCodeCacheStoreName], 'readwrite');
      const store = transaction.objectStore(this.sourceCodeCacheStoreName);
      const timestamp = Date.now();
      store.put({
        moduleId,
        hash,
        source,
        timestamp,
        sourceMap: JSON.stringify(sourceMap),
        exports: JSON.stringify(exports.map(({
          type, exported, local, fromModule
        }) => ({ type, exported, local, fromModule })))
      });
      transaction.oncomplete = resolve;
      transaction.onerror = reject;
    });
  }

  async fetchStoredModuleSource (moduleId) {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([this.sourceCodeCacheStoreName]);
      const objectStore = transaction.objectStore(this.sourceCodeCacheStoreName);
      const req = objectStore.get(moduleId);
      req.onerror = reject;
      req.onsuccess = evt => resolve(req.result);
    });
  }

  async deleteCachedData (moduleId) {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([this.sourceCodeCacheStoreName], 'readwrite');
      const objectStore = transaction.objectStore(this.sourceCodeCacheStoreName);
      const req = objectStore.delete(moduleId);
      req.onerror = reject;
      req.onsuccess = evt => resolve(req.result);
    });
  }
}
