/* global System,process,self,WorkerGlobalScope,location,global */
/* eslint-disable no-use-before-define */
import { arr, obj, promise } from 'lively.lang';
import { remove as removeHook, install as installHook, isInstalled as isHookInstalled } from './hooks.js';
import { classHolder } from './cycle-breaker.js';
import { customTranslate, postCustomTranslate } from './instrumentation.js';
import { wrapResource, fetchResource } from './resource.js';
import { emit } from 'lively.notifications';
import { join, urlResolve } from './url-helpers.js';
import { resource } from 'lively.resources';
import { resolveViaImportMap } from './import-map.js';
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function isBrowserRuntime (System) {
  try {
    const env = System.get('@system-env');
    if (env?.browser || env?.nw) return true;
    if (env?.node) return false;
  } catch (_) {}
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isNwBrowserRuntime () {
  return typeof window !== 'undefined' && typeof document !== 'undefined' && (
    typeof nw !== 'undefined' && nw && typeof nw.require === 'function' ||
    typeof globalThis !== 'undefined' && globalThis.nw && typeof globalThis.nw.require === 'function'
  );
}

function isNodeRuntime (System) {
  try {
    const env = System.get('@system-env');
    return !!env?.node && !env?.browser && !env?.nw;
  } catch (_) {}
  return !isBrowserRuntime(System) &&
    typeof process !== 'undefined' &&
    !!process.versions?.node;
}

function usesNativeResolution (System, name, parent) {
  return isNodeRuntime(System) && parent?.startsWith('file:') && !!System.nativeResolve &&
    name !== '@empty' && !name.startsWith('@node/');
}

const GLOBAL = typeof window !== 'undefined'
  ? window
  : (typeof global !== 'undefined'
      ? global
      : (typeof self !== 'undefined' ? self : this));

const defaultOptions = {
  notificationLimit: null
};

const livelyTranspilerIds = [
  'lively.transpiler.babel',
  'lively.transpiler.swc'
];

function isLivelyTranspiler (transpiler) {
  return livelyTranspilerIds.includes(transpiler);
}

function shouldUseLivelyFetch (System, load) {
  if (isLivelyTranspiler(System.transpiler)) return true;
  if (!isNodeRuntime(System)) return false;

  try {
    return !!System.resource(load.name).isNodeJSFileResource;
  } catch (err) {
    return false;
  }
}

function safeAssign (proceed, ...args) {
  if (Object.isFrozen(args[0])) return args;
  return proceed(...args);
}

export function wrapModuleResolution (System) {
  // System.resolve and System.prepareImport
  if (!isHookInstalled(Object, 'assign', 'safeAssign')) {
    installHook(Object, 'assign', safeAssign, 'safeAssign');
  }

  if (!isHookInstalled(System, 'normalize', 'normalizeHook')) {
    installHook(System, 'normalize', normalizeHook, 'normalizeHook');
  }
  if (!isHookInstalled(System, 'resolve', 'normalizeHook')) {
    installHook(System, 'resolve', normalizeHook, 'normalizeHook');
  }
  if (!isHookInstalled(System, 'import', 'importHook')) {
    installHook(System, 'import', importHook, 'importHook');
  }
  if (!isHookInstalled(System, 'decanonicalize', 'decanonicalizeHook')) {
    installHook(System, 'decanonicalize', decanonicalizeHook, 'decanonicalizeHook');
  }
  if (!isHookInstalled(System, 'normalizeSync', 'decanonicalizeHook')) {
    installHook(System, 'normalizeSync', decanonicalizeHook, 'decanonicalizeHook');
  }
  if (!isHookInstalled(System, 'resolveSync', 'decanonicalizeHook')) {
    installHook(System, 'resolveSync', decanonicalizeHook, 'decanonicalizeHook');
  }
  if (!isHookInstalled(System, 'newModule', 'newModule_volatile')) {
    installHook(System, 'newModule', newModule_volatile, 'newModule_volatile');
  }
  if (!isHookInstalled(System, 'register', 'register_ownExports')) {
    installHook(System, 'register', register_ownExports, 'register_ownExports');
  }

  if (!System.registry['REGISTRY']._originalRegistry) {
    const { proxy: wrappedRegistry, revoke } = Proxy.revocable(System.registry['REGISTRY'], {
      set: function (target, key, mod) {
        if (moduleLoadPromises[key]) {
          moduleLoadPromises[key].resolve(mod);
          delete moduleLoadPromises[key];
        }
        target[key] = mod;
        return true;
      }
    });
    wrappedRegistry._revoke = revoke;
    wrappedRegistry._originalRegistry = System.registry['REGISTRY'];
    Object.getOwnPropertySymbols(System.registry).map(sym => {
      if (System.registry[sym] === wrappedRegistry._originalRegistry) System.registry[sym] = wrappedRegistry;
    });
    System.registry['REGISTRY'] = wrappedRegistry;
  }

  if (!System['METADATA']._originalMetadata) {
    System._loads = {};
    const { proxy: wrappedMetadata, revoke } = Proxy.revocable(System['METADATA'], {
      set: function (target, key, mod) {
        if (typeof target[key] === 'undefined') { target[key] = mod; }
        return true;
      },
      deleteProperty: function (target, key, mod) {
        if (System.REGISTER_INTERNAL.records[key]) {
          System.REGISTER_INTERNAL.records[key].metadata = target[key];
        }
        delete target[key];
        return true;
      }
    });
    wrappedMetadata._revoke = revoke;
    wrappedMetadata._originalMetadata = System['METADATA'];
    Object.getOwnPropertySymbols(System).map(sym => {
      if (System[sym] === wrappedMetadata._originalMetadata) System[sym] = wrappedMetadata;
    });
    System['METADATA'] = wrappedMetadata;
  }
}

export function unwrapModuleResolution (System) {
  removeHook(Object, 'assign', 'safeAssign');
  removeHook(System, 'normalize', 'normalizeHook');
  removeHook(System, 'resolve', 'normalizeHook');
  removeHook(System, 'import', 'importHook');
  removeHook(System, 'decanonicalize', 'decanonicalizeHook');
  removeHook(System, 'normalizeSync', 'decanonicalizeHook');
  removeHook(System, 'newModule', 'newModule_volatile');
  removeHook(System, 'register', 'register_ownExports');
  const wrappedRegistry = System.registry['REGISTRY'];
  if (wrappedRegistry._originalRegistry) {
    Object.getOwnPropertySymbols(System.registry).map(sym => {
      if (System.registry[sym] === wrappedRegistry) {
        System.registry[sym] = wrappedRegistry._originalRegistry;
      }
    });
    System.registry['REGISTRY'] = wrappedRegistry._originalRegistry;
    wrappedRegistry._revoke();
    delete System.registry['REGISTRY']._originalRegistry;
  }
  const wrappedMetadata = System['METADATA'];
  if (wrappedMetadata._originalMetadata) {
    Object.getOwnPropertySymbols(System).map(sym => {
      if (System[sym] === wrappedMetadata) {
        System[sym] = wrappedMetadata._originalMetadata;
      }
    });
    System['METADATA'] = wrappedMetadata._originalMetadata;
    wrappedMetadata._revoke();
    delete System['METADATA']._originalMetadata;
  }
}

// Accessible system-wide via System.get("@lively-env")
function livelySystemEnv (System) {
  return {
    moduleEnv (id) { return classHolder.module(System, id); },

    // TODO this is just a test, won't work in all cases...
    get itself () { return System.get(System.decanonicalize('lively.modules/index.js')); },

    // `options`: see ModuleInterface>>evaluationStart
    evaluationStart (moduleId, options) {
      classHolder.module(System, moduleId).evaluationStart(options);
    },

    evaluationEnd (moduleId, options) {
      classHolder.module(System, moduleId).evaluationEnd(options);
    },

    dumpConfig () {
      return JSON.stringify({
        baseURL: System.baseURL,
        transpiler: System.transpiler,
        map: System.map,
        meta: System.meta,
        packages: System.CONFIG.packages,
        paths: System.paths,
        packageConfigPaths: System.packageConfigPaths
      }, null, 2);
    },

    get packageRegistry () { return System['__lively.modules__packageRegistry']; },
    set packageRegistry (x) { System['__lively.modules__packageRegistry'] = x; },

    // this is where the canonical state of the module system is held...
    packages: System['__lively.modules__packages'] || (System['__lively.modules__packages'] = {}),
    loadedModules: System['__lively.modules__loadedModules'] || (System['__lively.modules__loadedModules'] = {}),
    // The last setting of ModuleInterface>>setDebuggingEnabled per module id, see ModuleInterface>>explicitDebugging.
    debuggingSettings: System['__lively.modules__debuggingSettings'] || (System['__lively.modules__debuggingSettings'] = {}),
    pendingExportChanges: System['__lively.modules__pendingExportChanges'] || (System['__lively.modules__pendingExportChanges'] = {}),
    notifications: System['__lively.modules__notifications'] || (System['__lively.modules__notifications'] = []),
    notificationSubscribers: System['__lively.modules__notificationSubscribers'] || (System['__lively.modules__notificationSubscribers'] = {}),
    options: System['__lively.modules__options'] || (System['__lively.modules__options'] = obj.deepCopy(defaultOptions)),
    onLoadCallbacks: System['__lively.modules__onLoadCallbacks'] || (System['__lively.modules__onLoadCallbacks'] = []),
    modulePackageMapCache: System['__lively.modules__modulePackageMapCache'],
    ...(System['__lively.modules__moduleDebugger'] ? { moduleDebugger: System['__lively.modules__moduleDebugger'] } : {}),
    nodeRequirePackages: System['__lively.modules__nodeRequirePackages'] || (System['__lively.modules__nodeRequirePackages'] = new Set())
  };
}

function systems () {
  if (!System.constructor.systems) System.constructor.systems = {};
  return System.constructor.systems;
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// System creation + access interface
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function nameOfSystem (System) {
  return Object.keys(systems()).some(name => systems()[name] === System);
}

function getSystem (nameOrSystem, config) {
  return nameOrSystem && typeof nameOrSystem !== 'string'
    ? nameOrSystem
    : systems()[nameOrSystem] || (systems()[nameOrSystem] = makeSystem(config));
}

function removeSystem (nameOrSystem) {
  // FIXME "unload" code...???
  const name = nameOrSystem && typeof nameOrSystem !== 'string'
    ? nameOfSystem(nameOrSystem)
    : nameOrSystem;
  delete systems()[name];
}

function makeSystem (cfg) {
  return prepareSystem(new System.constructor(), cfg);
}

function prepareSystem (System, config) {
  // Live edits require SystemJS load records, including in cloned loaders.
  System.trace = true;
  delete System.get;
  config = config || {};
  if (config.environment) {
    System.set('@system-env', System.newModule({ ...System.get('@system-env'), ...config.environment }));
  }

  Object.getOwnPropertySymbols(System).map(sym => {
    if ('lastRegister' in System[sym]) System['REGISTER_INTERNAL'] = System[sym];
    else if (System[sym].baseURL) System['CONFIG'] = System[sym];
    else System['METADATA'] = System[sym];
  });

  Object.getOwnPropertySymbols(System.registry).map(sym => {
    System.registry['REGISTRY'] = System.registry[sym];
  });

  const useModuleTranslationCache = config.hasOwnProperty('useModuleTranslationCache')
    ? config.useModuleTranslationCache
    : !urlQuery().noModuleCache;
  System.useModuleTranslationCache = useModuleTranslationCache;
  
  System.importMapCache = new Map();

  if (config._nodeRequire && !isBrowserRuntime(System)) System._nodeRequire = config._nodeRequire;

  System.set('@lively-env', System.newModule(livelySystemEnv(System)));

  const isWorker = typeof WorkerGlobalScope !== 'undefined';
  const browserRuntime = isBrowserRuntime(System);
  const systemEnv = System.get('@system-env');

  if (browserRuntime) {
    delete System._nodeRequire;
    System.set('@system-env',
      System.newModule({
        ...systemEnv,
        browser: true,
        nw: systemEnv.nw || isNwBrowserRuntime(),
        node: false,
        nodeRequire: false,
        nodeBuiltins: false
      }));
  }

  if (isWorker) {
    System.set('@system-env',
      System.newModule({ ...System.get('@system-env'), browser: true, worker: true, location }));
  }

  const isElectron =
    typeof process !== 'undefined' &&
    process.versions &&
    process.versions.electron;

  if (isElectron) {
    System.set('@system-env',
      System.newModule({ electron: isElectron, ...System.get('@system-env') }));
  }

  async function customInstantiate (load, proceed) {
    if (this.skipInstantiation && this.moduleRegisters?.[load.name]) {
      this.REGISTER_INTERNAL.records[load.name].registration = this.moduleRegisters?.[load.name];
      load.source = undefined;
      return proceed(load);
    }
    if (this.moduleSources) this.moduleSources[load.name] = load.source;
    await postCustomTranslate.call(this, load);
    return instantiate_triggerOnLoadCallbacks.call(this, proceed, load);
  }

  const basePlugin = {
    locate: function (load) { return locateHook.call(this, load); },
    fetch: function (load, proceed) {
      const s = this.moduleSources?.[load.name];
      if (s) return s;
      if (!shouldUseLivelyFetch(this, load)) return proceed(load);
      return fetchResource.call(this, proceed, load);
    },
    translate: function (load, opts) {
      if (this.skipInstantiation) return load;
      return customTranslate.call(this, load, opts);
    },
    instantiate: async function (load, proceed) {
      if (System.instantiate) return await System.instantiate((load) => customInstantiate.bind(this)(load, proceed), load);
      else return await customInstantiate.bind(this)(load, proceed);
    }
  };
  const fetchPlugin = System.newModule(basePlugin);
  const cjsPlugin = System.newModule(basePlugin);

  System.set('lively.fetch', fetchPlugin);
  System.set('cjs', cjsPlugin);
  System.config({
    meta: {
      '*': {
        loader: 'lively.fetch'
      },
      'node:*': {
        loader: false,
        format: 'esm'
      },
      cjs: {
        loader: false
      },
      'lively.fetch': {
        loader: false
      }
    }
  });

  wrapResource(System);
  wrapModuleResolution(System);
  let map;
  if (isElectron) {
    const electronCoreModules = ['electron'];
    map = electronCoreModules.reduce((map, ea) => {
      map[ea] = '@node/' + ea; return map;
    }, {});
    config.map = obj.merge(map, config.map);
  }

  if (isNodeRuntime(System)) {
    const nodejsCoreModules = ['assert', 'buffer', 'child_process',
      'cluster', 'console', 'crypto', 'dgram', 'dns', 'domain', 'events', 'fs',
      'http', 'https', 'module', 'net', 'os', 'path', 'punycode', 'querystring',
      'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls',
      'tty', 'url', 'util', 'v8', 'vm', 'zlib', 'constants', 'worker_threads', 'process'];
    map = nodejsCoreModules.reduce((map, ea) => { map[ea] = map['node:' + ea] = '@node/' + ea; return map; }, {});
    config.map = obj.merge(map, config.map);
    // for sth l ike map: {"lively.lang": "node_modules:lively.lang"}
    if (System._nodeRequire) {
      for (const name of nodejsCoreModules) { try { const exports = System._nodeRequire(name); const module = System.newModule({ ...exports, default: exports }); System.set("@node/" + name, module); System.set("node:" + name, module); } catch (_) {} }
    }
    // cfg.paths = obj.merge({"node_modules:*": "./node_modules/*"}, cfg.paths);
  }

  config.packageConfigPaths = config.packageConfigPaths || [];

  if (!config.transpiler && System.transpiler === 'traceur') {
    const initialSystem = GLOBAL.System;
    if (isLivelyTranspiler(initialSystem.transpiler)) {
      const transpiler = initialSystem.transpiler;
      System.set(transpiler, initialSystem.get(transpiler));
      System._loader.transpilerPromise = initialSystem._loader.transpilerPromise;
      System.config({
        transpiler,
        babelOptions: Object.assign(initialSystem.babelOptions || {}, config.babelOptions)
      });
    } else {
      System.config({
        map: {
          'plugin-babel': initialSystem.map['plugin-babel'],
          'systemjs-babel-build': initialSystem.map['systemjs-babel-build']
        },
        transpiler: initialSystem.transpiler,
        babelOptions: Object.assign(initialSystem.babelOptions || {}, config.babelOptions)
      });
    }
  }

  System.config(config);

  return System;
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// FIXME! proper config!
function urlQuery () {
  if (typeof document === 'undefined' || !document.location) return {};
  return (document.location.search || '').replace(/^\?/, '').split('&')
    .reduce(function (query, ea) {
      const split = ea.split('='); const key = split[0]; let value = split[1];
      if (value === 'true' || value === 'false') value = eval(value);
      else if (!isNaN(Number(value))) value = Number(value);
      query[key] = value;
      return query;
    }, {});
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// name resolution extensions
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
const dotSlashStartRe = /^\.?\//;
const trailingSlashRe = /\/$/;
const jsExtRe = /(\.js|\.mjs)$/;
const cjsExtRe = /\.cjs$/;
const jsxExtRe = /\.jsx$/;
const nodeExtRe = /\.node$/;
const jsonExtRe = /\.json$/;
const jsonJsExtRe = /(.*\.json)\.js$/i;
const jsxJsExtRe = /(.*\.jsx)\.js$/i;
const cjsJsExtRe = /(.*\.cjs)\.js$/i;
const doubleSlashRe = /.\/{2,}/g;
const nodeModRe = /\@node.*/;

function preNormalize (System, name, parent) {
// console.log(`> [preNormalize] ${name}`);

  if (name === '..') name = '../index.js'; // Fix ".."

  // rk 2016-07-19: sometimes SystemJS doStringMap() will resolve path into
  // names with double slashes which causes module id issues later. This fixes
  // that...
  // name = name.replace(/([^:])\/\/+/g, "$1\/");
  name = name.replace(doubleSlashRe, (match) => match[0] === ':' ? match : match[0] + '/');

  // systemjs' decanonicalize has by default not the fancy
  // '{node: "events", "~node": "@empty"}' mapping but we need it
  const { packageRegistry } = System.get('@lively-env');
  if (packageRegistry) {
    let importMap, mappedObject, hasPackageMapping, globalMapping, packageURL;
    let pkg = parent && packageRegistry.findPackageHavingURL(parent);
    if (pkg) {
      let map, systemjs, config;
      ({ map, url: packageURL, systemjs, config } = pkg);
      if (config.optionalDependencies?.[name] ||
          config.peerDependenciesMeta?.[name]?.optional) return '@empty';
      importMap = !isNodeRuntime(System) && systemjs?.importMap; // only works in the browser
      // A package map is an explicit package-local override. Generated
      // System.map entries are only a fallback: a package's generated browser
      // import map must see the original bare specifier first.
      hasPackageMapping = !!map && Object.hasOwn(map, name);
      mappedObject = map?.[name];
      globalMapping = System.map[name];
    }
    if (!importMap && !isNodeRuntime(System) && parent) {
      importMap = System.importMapCache.get(parent);
    }

    if (mappedObject) {
      if (typeof mappedObject === 'object') {
        mappedObject = normalize_doMapWithObject(mappedObject, pkg, System);
      }
      if (typeof mappedObject === 'string' && mappedObject !== '') {
        name = mappedObject;
      }
      // relative to package
      if (name.startsWith('.')) name = urlResolve(join(packageURL, name));
    }

    let importMapResolved = false;
    if (importMap) {
      let remapped = resolveViaImportMap(name, importMap, parent);
      if (remapped) {
        name = remapped;
        importMapResolved = true;
        packageRegistry.moduleUrlToPkg.set(name, pkg);
      }
    }

    // System.map contains legacy/generated fallbacks. Applying it before an
    // import map changes a bare package name to an obsolete URL, leaving the
    // locked map no bare specifier to resolve.
    if (!hasPackageMapping && !importMapResolved && globalMapping &&
        (!isNodeRuntime(System) || typeof globalMapping !== 'string' || !Object.hasOwn(System.CONFIG.packages, globalMapping.replace(/\/$/, '')))) {
      mappedObject = globalMapping;
      if (typeof mappedObject === 'object') {
        mappedObject = normalize_doMapWithObject(mappedObject, pkg, System);
      }
      if (typeof mappedObject === 'string' && mappedObject !== '') name = mappedObject;
      if (name.startsWith('.')) name = new URL(name, System.baseURL).href;
    }

    if (!importMap && name.startsWith('node:')) name = '@node/' + name.slice(5); // some jspm bullshit

    if (usesNativeResolution(System, name, parent)) {
      // A SystemJS CJS load marks its parent with !cjs. Resolve that dependency
      // through createRequire so Node selects the require export condition.
      const isCjsParent = parent.endsWith('!cjs');
      const resolverParent = isCjsParent ? parent.slice(0, -4) : parent;
      // Node selects the precise installed instance from this importer. Do not
      // send its result through the registry's old name/version lookup again.
      return System.nativeResolve(name, resolverParent, isCjsParent ? 'require' : 'import');
    }

    let resolved = packageRegistry.resolvePath(name, parent);
    if (resolved) {
      if (resolved.endsWith('/') && !name.endsWith('/')) resolved = resolved.slice(0, -1);
      if (!resolved.endsWith('/') && name.endsWith('/')) resolved = resolved + '/';
      name = resolved;
    }

    if (importMap && !System.importMapCache.get(name))
      System.importMapCache.set(name, importMap);
    
    if (pkg && importMap && !packageRegistry.moduleUrlToPkg.has(name)) {
      packageRegistry.moduleUrlToPkg.set(name, pkg); // orphaned ESM modules, that do not have their own packages
    }
  }

  System.debug && console.log(`>> [preNormalize] ${name}`);
  return name;
}

function postNormalize (System, normalizeResult, isSync) {
// console.log(`> [postNormalize] ${normalizeResult}`);
  // lookup package main
  const base = normalizeResult.replace('/index.js', '')

  // rk 2017-05-13: FIXME, we currently use a form like
  // System.decanonicalize("lively.lang/") to figure out the package base path...
  if (normalizeResult.endsWith('/')) {
    // console.log(`>> [postNormalize] ${normalizeResult}`);
    return normalizeResult;
  }

  const { packageRegistry } = System.get('@lively-env');
  if (packageRegistry) {
    const referencedPackage = packageRegistry.findPackageWithURL(base);

    if (referencedPackage) {
      let { main = 'index.js' } = referencedPackage.config
      let withMain = join(referencedPackage.url, main.replace(dotSlashStartRe, ''));
      return withMain;
    }
  } else {
    if (base in System.CONFIG.packages) {
      let main = System.CONFIG.packages[base].main;
      if (main) {
        let withMain = base.replace(trailingSlashRe, '') + '/' + main.replace(dotSlashStartRe, '');
        return withMain;
      }
    }
  }

  return normalizeResult;
}

async function checkExistence (url, System) {
  System._fileCheckMap = System._fileCheckMap || {};
  if (url in System._fileCheckMap) return System._fileCheckMap[url];
  // first consult if this file has been cached by local storage before
  const cache = System._livelyModulesTranslationCache;
  if (cache && (await cache.fetchStoredModuleSource(url))) {
    return System._fileCheckMap[url] = true;
  }
  return System._fileCheckMap[url] = await resource(url).exists();
}

async function finalizeNormalization (System, name, normalized) {
  if (/^[^:]+:\/\//.test(normalized)) normalized = urlResolve(normalized);
  const isNodePath = normalized.startsWith('file:');
  // SystemJS may append ".js" to non-JS extensions during normalization.
  // Normalize those cases before trying JS index fallbacks.
  // IMPORTANT: Only do this for node file paths. Browser/JSPM import maps
  // intentionally use "*.json.js" / "*.cjs.js" resources.
  if (isNodePath && jsonJsExtRe.test(normalized)) normalized = normalized.replace(/\.json\.js$/i, '.json');
  if (isNodePath && cjsJsExtRe.test(normalized)) normalized = normalized.replace(/\.cjs\.js$/i, '.cjs');
  if (isNodePath && jsxJsExtRe.test(normalized)) normalized = normalized.replace(/\.jsx\.js$/i, '.jsx');
  if (
    // Make sure we did not ask for a js or jsx file in the initial query.
    !jsExtRe.test(name) &&
    !jsxExtRe.test(name) &&
    !cjsExtRe.test(name) &&
    // Make sure SystemJS has not yet resolved to a json or node module.
    // If this happens, the resolution algorithm most likely has already
    // figured out things and we assume that it has come up with a reasonable
    // answer.
    !jsonExtRe.test(normalized) &&
    !nodeModRe.test(normalized) &&
    !nodeExtRe.test(normalized) &&
    // Make sure that the module as not been loaded.
    !(System.loads && System.loads[normalized]) &&
    !normalized.startsWith('node:')
  ) {
    if (jsExtRe.test(normalized)) {
      if (await checkExistence(normalized, System)) return normalized;
      const indexjs = normalized.replace(/\.js$/, '/index.js');
      if (await checkExistence(indexjs, System) || !isNodePath) return indexjs;
      return normalized.replace(/\.js$/, '/index.node');
    } else if (!normalized.startsWith('esm://') && !normalized.includes('jspm.dev') && normalized !== '@empty') {
      if (await checkExistence(normalized + '.js', System)) return normalized + '.js';
      if (await checkExistence(normalized + '/index.js', System)) return normalized + '/index.js';
    }
  }

  return normalized;
}

export function propagateImportMapCache (System, sourceId, ...normalizedIds) {
  const importMap = System.importMapCache.get(sourceId);
  if (!importMap) return;
  for (const id of normalizedIds) {
    if (id) System.importMapCache.set(id, importMap);
  }
}

function cleanupFailedRecord (System, key) {
  const records = System.REGISTER_INTERNAL?.records;
  const rec = records?.[key];
  if (rec && !rec.module && !rec.linkRecord && (rec.evalError || rec.loadError)) {
    delete records[key];
    if (System.loads && !System.get(key)) delete System.loads[key];
    if (System.METADATA?._originalMetadata) delete System.METADATA._originalMetadata[key];
    const pending = System.get('@lively-env')?.pendingExportChanges;
    if (pending) delete pending[key];
  }
}

function cleanupFailedRecords (System) {
  const records = System.REGISTER_INTERNAL?.records;
  if (!records) return;
  for (const key of Object.keys(records)) cleanupFailedRecord(System, key);
}

async function importHook (proceed, name, parent) {
  // Frozen bundles use registry records rather than live module interfaces.
  if (isLivelyTranspiler(this.transpiler)) {
    const id = this.decanonicalize(name, parent);
    cleanupFailedRecord(this, id);
    // SystemJS returns cached modules before invoking the resolution hooks.
    if (/\.(?:[cm]?js|jsx)(?:!cjs)?$/.test(id) && this.get(id)) {
      classHolder.module(this, id).assertEnvironment();
    }
  } else {
    cleanupFailedRecord(this, name);
  }
  try {
    return await proceed(name, parent);
  } catch (err) {
    cleanupFailedRecords(this);
    throw err;
  }
}

async function normalizeHook (proceed, name, parent, parentAddress) {
  const System = this;
  if (!isLivelyTranspiler(System.transpiler)) return await proceed(name, parent, true);
  if (parent && name === 'cjs') {
    return 'cjs';
  }
  if (name === 'lively.fetch') return name;
  if (name === '@system-env') return name;
  const nativeResolution = usesNativeResolution(System, name, parent);
  // preNormalize needs the CJS plugin marker to select Node's require export
  // condition; SystemJS itself must receive the marker-free parent afterwards.
  const stage1 = preNormalize(System, name, parent);
  if (parent && parent.endsWith('!cjs')) {
    // SystemJS 0.21.6 cannot continue with a plain CJS plugin in the parent.
    parent = parent.replace('!cjs', '');
  }
  const preserveResolvedURL = nativeResolution || stage1.startsWith('file:');
  const stage2 = await proceed(stage1, parent, true);
  let stage3 = preserveResolvedURL ? (stage2 || stage1) : postNormalize(System, stage2 || stage1, false);
  stage3 = await finalizeNormalization(System, name, stage3);
  propagateImportMapCache(System, stage1, stage2, stage3);
  System.debug && console.log(`[normalize] ${name} => ${stage3}`);

  if (System.METADATA[stage2] && !System.METADATA[stage3]) {
    System.METADATA[stage3] = System.METADATA[stage2]; 
  }

  if (/\.(?:[cm]?js|jsx)(?:!cjs)?$/.test(stage3)) {
    classHolder.module(System, stage3).assertEnvironment();
  }

  return stage3;
}

function decanonicalizeHook (proceed, name, parent, isPlugin) {
  let plugin;
  const System = this;
  const nativeResolution = usesNativeResolution(System, name, parent);
  const stage1 = preNormalize(System, name, parent);
  if (parent && parent.endsWith('!cjs')) {
    parent = parent.replace('!cjs', '');
  }
  let stage2 = proceed(stage1, parent, isPlugin);
  if (stage1.endsWith('/')) {
    let main = this.CONFIG.packages[stage1.replace(/\/*$/, '')]?.main || 'index.js';
    if (main?.startsWith('./')) main = main.replace('./', '');
    // SystemJS 0.21 has appended the main module, which is something we do not like
    // if we decanonicalize a '/' terminated url
    if (stage2.endsWith(main)) stage2 = stage2.replace(main, '');
    else if (!stage2.endsWith('/')) stage2 += '/';
  }
  let stage3 = nativeResolution || stage1.startsWith('file:') ? stage2 : postNormalize(System, stage2, true);
  if (/^[^:]+:\/\//.test(stage3)) stage3 = urlResolve(stage3);
  if (plugin) stage3 += plugin;
  System.debug && console.log(`[normalizeSync] ${name} => ${stage3}`);
  return stage3;
}

function locateHook (load) {
  return load.address;
}

let moduleLoadPromises;
moduleLoadPromises = moduleLoadPromises || {};

async function whenSystemModuleLoaded (moduleName) {
  return System.get(moduleName) || (moduleLoadPromises[moduleName] || (moduleLoadPromises[moduleName] = promise.deferred())).promise;
}

function normalize_doMapWithObject (mappedObject, pkg, loader) {
  // SystemJS allows stuff like {events: {"node": "@node/events", "~node": "@empty"}}
  // for conditional name lookups based on the environment. The resolution
  // process in SystemJS is asynchronous, this one here synch. to support
  // decanonicalize and a one-step-load
  const env = loader.get(pkg.map['@env'] || '@system-env');
  // first map condition to match is used
  let resolved;
  for (const e in mappedObject) {
    const negate = e[0] === '~';
    const value = normalize_readMemberExpression(negate ? e.substr(1) : e, env);
    if (!negate && value || negate && !value) {
      resolved = mappedObject[e];
      break;
    }
  }

  if (resolved) {
    if (typeof resolved !== 'string') { throw new Error('Unable to map a package conditional to a package conditional.'); }
  }
  return resolved;

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  function normalize_readMemberExpression (p, value) {
    const pParts = p.split('.');
    while (pParts.length) { value = value[pParts.shift()]; }
    return value;
  }
}

function normalize_packageOfURL (url, System) {
  // given a url like "http://localhost:9001/lively.lang/lib/base.js" finds the
  // corresponding package name in loader.packages, like "http://localhost:9001/lively.lang"
  // ... actually it returns the package
  const packageNames = Object.keys(System.CONFIG.packages || {});
  const matchingPackages = packageNames
    .map(pkgName =>
      url.indexOf(pkgName) === 0
        ? { url: pkgName, penalty: url.slice(pkgName.length).length }
        : null)
    .filter(ea => !!ea);
  const pName = matchingPackages.length
    ? matchingPackages.reduce((matchingPkg, ea) =>
      matchingPkg.penalty > ea.penalty ? ea : matchingPkg).url
    : null;
  const systemPackage = pName && System.CONFIG.packages[pName];
  return systemPackage ? { systemPackage, packageURL: pName } : null;
}

function register_ownExports (proceed, ...args) {
  const System = this;
  const declare = args.pop();
  return proceed(...args, function (exporter, context) {
    const exports = System.REGISTER_INTERNAL.records[context?.id]?.linkRecord?.moduleObj;
    // SystemJS otherwise skips exports equal to inherited Object.prototype values.
    if (exports) Object.setPrototypeOf(exports, null);
    const declared = declare.call(this, exporter, context);
    // A loaded module tracks the evaluations of its source, also those whose top-level code throws (see
    // ModuleInterface>>evaluateOwnSource).
    const mod = System.get('@lively-env')?.loadedModules[context?.id], execute = declared?.execute;
    if (mod && typeof execute === 'function') {
      declared.execute = function () { return mod.evaluateOwnSource(() => execute.apply(this, arguments)); };
    }
    return declared;
  });
}

function normalizeCjsUseDefaultNamespace (exports) {
  if (!exports || (!exports.__useDefault && !exports.default)) return exports;
  if (typeof exports !== 'object' && typeof exports !== 'function') return exports;

  const defaultExport = exports.default;
  if (!exports.__useDefault) return exports;
  if (!defaultExport || (typeof defaultExport !== 'object' && typeof defaultExport !== 'function')) return exports;

  const descriptors = Object.getOwnPropertyDescriptors(defaultExport);
  for (const key in descriptors) {
    if (key === 'default' || key === '__useDefault' || key === '__esModule') continue;
    if (Object.prototype.hasOwnProperty.call(exports, key)) continue;
    try { Object.defineProperty(exports, key, descriptors[key]); } catch (e) { /* non-critical */ }
  }
  return exports;
}

function newModule_volatile (proceed, exports) {
  exports = normalizeCjsUseDefaultNamespace(exports);
  const freeze = Object.freeze;
  Object.freeze = x => x;
  const m = proceed(exports);
  Object.freeze = freeze;
  return m;
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// debugging
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function printSystemConfig (System) {
  System = getSystem(System);
  const json = {
    baseURL: System.baseURL,
    transpiler: System.transpiler,
    map: System.map,
    meta: System.meta,
    packages: System.CONFIG.packages,
    paths: System.paths,
    packageConfigPaths: System.packageConfigPaths,
    bundles: System.bundles
  };
  return JSON.stringify(json, null, 2);
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// on-load / import extensions
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function instantiate_triggerOnLoadCallbacks (proceed, load) {
  const System = this;
  proceed(load);
  // Wait until module is properly loaded, i.e. added to the System module cache.
  // Then find those callbacks in System.get("@lively-env").onLoadCallbacks that
  // resolve to the loaded module, trigger + remove them

  const timeout = {};
  whenSystemModuleLoaded(load.name).then(result => {
    if (result === timeout) {
      console.warn(`[lively.modules] instantiate_triggerOnLoadCallbacks for ${load.name} timed out`);
      return;
    }
    const modId = load.name;
    const mod = classHolder.module(System, modId);
    if (mod._source) {
      // Wait for linking to finish so circular imports have their export keys.
      mod.warnAboutMissingImports().catch(err => {
        if (System.debug) console.warn(`Cannot check imports of ${modId}: ${err}`);
      });
    }
    const callbacks = System.get('@lively-env').onLoadCallbacks;

    for (let i = callbacks.length; i--;) {
      const { moduleName, resolved, callback } = callbacks[i];
      const id = resolved ? moduleName : System.decanonicalize(moduleName);
      if (id !== modId) continue;
      callbacks.splice(i, 1);
      try { callback(mod); } catch (e) { console.error(e); }
    }

    emit('lively.modules/moduleloaded', { module: load.name }, Date.now(), System);

    if (System._loadingIndicator) {
      System._loadingIndicator.remove();
      System._loadingIndicator = null;
    }
  });
}

export function whenLoaded (System, moduleName, callback) {
  const modId = System.decanonicalize(moduleName);
  if (System.get(modId)) {
    try { callback(classHolder.module(System, modId)); } catch (e) { console.error(e); }
    return;
  }
  System.get('@lively-env').onLoadCallbacks.push({ moduleName, resolved: false, callback });
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// module state
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function loadedModules (System) { return System.get('@lively-env').loadedModules; }

function knownModuleNames (System) {
  const fromSystem = System.loads
    ? Object.keys(System.loads)
    : Object.keys(System.get('@lively-env').loadedModules);
  return arr.uniq(fromSystem.concat(Object.keys(loadedModules(System))));
}

function searchLoadedModules (System, searchStr, options) {
  return Promise.all(
    obj.values(loadedModules(System))
      .map(m => m.search(searchStr, options)))
    .then(res => res.flat());
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// exports
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

export {
  getSystem, removeSystem, prepareSystem,
  printSystemConfig,
  livelySystemEnv,
  loadedModules, knownModuleNames,
  searchLoadedModules
};
