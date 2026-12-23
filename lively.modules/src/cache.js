/* global process, System */
import {
  resource,
  IndexedDBStore,
  JsonStore,
  defaultFileStore
} from 'lively.resources';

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

const jsonFileStore = new JsonStore(defaultFileStore);

export class NodeModuleTranslationCache extends ModuleTranslationCache {
  get moduleCacheDir () {
    if (!nodejsCacheDirURL) prepareNodejsCaching();
    return resource(nodejsCacheDirURL.endsWith('/') ? nodejsCacheDirURL : `${nodejsCacheDirURL}/`);
  }

  async ensurePath (path, sourcePath = null) {
    if (await this.moduleCacheDir.join(path).exists()) return;
    let url = ''; let sourceUrl = sourcePath && sourcePath.startsWith('/') ? '/' : '';
    const sourceDirs = sourcePath ? sourcePath.split('/').filter(Boolean) : [];
    const cacheDirs = path.split('/');
    for (let i = 0; i < cacheDirs.length; i++) {
      const dir = cacheDirs[i];
      url += dir + '/';
      const targetDir = this.moduleCacheDir.join(url);
      if (!await targetDir.exists()) {
        try { await targetDir.mkdir(); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      if (sourcePath && !/^[a-z][a-z0-9+.-]*:\/\//i.test(sourcePath)) {
        sourceUrl += (sourceDirs[i] || dir) + '/';
        const pkgRes = fileResourceForPath(sourceUrl + 'package.json');
        if (await pkgRes.exists()) {
          await this.moduleCacheDir.join(url + '/package.json').write(await pkgRes.read());
        }
      }
    }
  }

  async dumpModuleCache () {
    for (const path in System._nodeRequire('module').Module._cache) {
      const r = resource('file://' + path);
      if (await r.exists()) await this.cacheModuleSource(path, 'NO_HASH', await r.read());
    }
  }

  getFileName (moduleId) {
    return moduleId.match(/([^\/]*.)(\.js)?$/)[0];
  }

  async fetchStoredModuleSource (moduleId) {
    if (moduleId.endsWith('package.json')) return null;
    const cachePath = moduleIdToCachePath(moduleId);
    const fname = this.getFileName(cachePath);
    const dir = this.moduleCacheDir.join(cachePath.replace(fname, ''));
    const r = this.moduleCacheDir.join(cachePath);
    if (!await r.exists()) return null;
    try {
      const [{ birthtime: timestamp }, source, hash, sourceMap, exports] = await Promise.all([
        r.stat(),
        r.read(),
        dir.join('.hash_' + fname).read(),
        jsonFileStore.get(dir.join('.source_map_' + fname).ref),
        jsonFileStore.get(dir.join('.exports_' + fname).ref)
      ]);
      return { source, timestamp, hash, sourceMap, exports };
    } catch (e) {
      // Stale or corrupt cache entry — delete it and return null so the module is re-transformed
      await this.deleteCachedData(moduleId);
      return null;
    }
  }

  async cacheModuleSource (moduleId, hash, source, exports = [], sourceMap = {}) {
    if (moduleId.endsWith('package.json')) return;
    const cachePath = moduleIdToCachePath(moduleId);
    const fname = this.getFileName(cachePath);
    const fpath = cachePath.replace(fname, '');
    const sourcePath = moduleIdToSourcePath(moduleId);
    const sourceDirPath = sourcePath.replace(this.getFileName(sourcePath), '');
    await this.ensurePath(fpath, sourceDirPath);
    const dir = this.moduleCacheDir.join(fpath);
    const trimmedExports = exports.map(({ type, exported, local, fromModule }) => ({
      type, exported, local, fromModule
    }));
    await Promise.all([
      this.moduleCacheDir.join(cachePath).write(source),
      dir.join('.hash_' + fname).write(hash),
      jsonFileStore.put(dir.join('.source_map_' + fname).ref, sourceMap),
      jsonFileStore.put(dir.join('.exports_' + fname).ref, trimmedExports)
    ]);
  }

  async deleteCachedData (moduleId) {
    const r = this.moduleCacheDir.join(moduleIdToCachePath(moduleId));
    if (!await r.exists()) return false;
    try {
      await r.remove();
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return true;
  }
}

export class BrowserModuleTranslationCache extends ModuleTranslationCache {
  constructor (dbName = 'lively.modules-module-translation-cache') {
    super();
    this.version = 2;
    this.sourceCodeCacheStoreName = 'sourceCodeStore';
    this.dbName = dbName;
    this.store = new IndexedDBStore(dbName, this.sourceCodeCacheStoreName, {
      version: this.version,
      keyPath: 'moduleId',
      idb: typeof System !== 'undefined' ? System.global?.indexedDB : undefined
    });
    this.db = this.store.open();
  }

  openDb () { return this.store.open(); }
  deleteDb () { return this.store.deleteDatabase(); }
  closeDb () { return this.store.close(); }

  cacheModuleSource (moduleId, hash, source, exports = [], sourceMap = {}) {
    return this.store.put(moduleId, {
      moduleId,
      hash,
      source,
      timestamp: Date.now(),
      sourceMap: JSON.stringify(sourceMap),
      exports: JSON.stringify(exports.map(({
        type, exported, local, fromModule
      }) => ({ type, exported, local, fromModule })))
    });
  }

  fetchStoredModuleSource (moduleId) {
    return this.store.get(moduleId);
  }

  deleteCachedData (moduleId) {
    return this.store.delete(moduleId);
  }
}
