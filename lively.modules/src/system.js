/* global System,process,self,WorkerGlobalScope,location,global */
/* eslint-disable no-use-before-define */
import './system6-boot.js';
import { arr, obj } from 'lively.lang';
import { remove as removeHook, install as installHook, isInstalled as isHookInstalled } from './hooks.js';
import { classHolder } from './cycle-breaker.js';
import { customTranslate, postCustomTranslate } from './instrumentation.js';
import { detectModuleFormat } from './module.js';
import { wrapResource } from './resource.js';
import { join, urlResolve } from './url-helpers.js';
import { resource } from 'lively.resources';
import { resolveViaImportMap } from './import-map.js';
import {
  installSystem6Adapter,
  unwrapSystemJS,
  getGlobal,
  normalizeCjsUseDefaultNamespace
} from './system6-adapter.js';
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function isBrowserRuntime (System) {
  try {
    const env = System?.get?.('@system-env');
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
    const env = System?.get?.('@system-env');
    if (env) return !!env.node && !env.browser && !env.nw;
  } catch (_) {}
  return !isBrowserRuntime(System) &&
    typeof process !== 'undefined' &&
    !!process.versions?.node;
}

function usesNativeResolution (System, name, parent) {
  return isNodeRuntime(System) && parent?.startsWith('file:') && !!System.nativeResolve &&
    name !== '@empty' && !name.startsWith('@node/');
}

const GLOBAL = getGlobal();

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

function safeAssign (proceed, ...args) {
  if (Object.isFrozen(args[0])) return args;
  return proceed(...args);
}

export function wrapModuleResolution (System) {
  if (!isHookInstalled(Object, 'assign', 'safeAssign')) {
    installHook(Object, 'assign', safeAssign, 'safeAssign');
  }

  // Note: System.resolve delegates to System.normalize on SystemJS 6, so only
  // hook System.normalize (not both) to avoid double-running normalizeHook.
  if (!isHookInstalled(System, 'normalize', 'normalizeHook')) {
    installHook(System, 'normalize', normalizeHook, 'normalizeHook');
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
}

export function unwrapModuleResolution (System) {
  removeHook(Object, 'assign', 'safeAssign');
  removeHook(System, 'normalize', 'normalizeHook');
  removeHook(System, 'import', 'importHook');
  removeHook(System, 'decanonicalize', 'decanonicalizeHook');
  removeHook(System, 'normalizeSync', 'decanonicalizeHook');
  removeHook(System, 'resolveSync', 'decanonicalizeHook');
}

// Accessible system-wide via System.get("@lively-env")
function livelySystemEnv (System) {
  return {
    moduleEnv (id) { return classHolder.module(System, id); },

    // TODO this is just a test, won't work in all cases...
    get itself () { return System.get(System.decanonicalize('lively.modules/index.js')); },

    evaluationStart (moduleId) {
      classHolder.module(System, moduleId).evaluationStart();
    },

    evaluationEnd (moduleId) {
      classHolder.module(System, moduleId).evaluationEnd();
    },

    dumpConfig () {
      return JSON.stringify({
        baseURL: System.baseURL,
        transpiler: System.transpiler,
        map: System.map,
        meta: System.meta,
        packages: System.getConfig().packages,
        paths: System.paths,
        packageConfigPaths: System.packageConfigPaths
      }, null, 2);
    },

    get packageRegistry () { return System['__lively.modules__packageRegistry']; },
    set packageRegistry (x) { System['__lively.modules__packageRegistry'] = x; },

    // this is where the canonical state of the module system is held...
    packages: System['__lively.modules__packages'] || (System['__lively.modules__packages'] = {}),
    loadedModules: System['__lively.modules__loadedModules'] || (System['__lively.modules__loadedModules'] = {}),
    pendingExportChanges: System['__lively.modules__pendingExportChanges'] || (System['__lively.modules__pendingExportChanges'] = {}),
    notifications: System['__lively.modules__notifications'] || (System['__lively.modules__notifications'] = []),
    notificationSubscribers: System['__lively.modules__notificationSubscribers'] || (System['__lively.modules__notificationSubscribers'] = {}),
    options: System['__lively.modules__options'] || (System['__lively.modules__options'] = obj.deepCopy(defaultOptions)),
    onLoadCallbacks: System['__lively.modules__onLoadCallbacks'] || (System['__lively.modules__onLoadCallbacks'] = []),
    modulePackageMapCache: System['__lively.modules__modulePackageMapCache'],
    nodeRequirePackages: System['__lively.modules__nodeRequirePackages'] || (System['__lively.modules__nodeRequirePackages'] = new Set())
  };
}

function systems () {
  const baseSystem = unwrapSystemJS(typeof System !== 'undefined' ? System : GLOBAL.System);
  if (!baseSystem.constructor.systems) baseSystem.constructor.systems = {};
  return baseSystem.constructor.systems;
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// System creation + access interface
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function nameOfSystem (System) {
  return Object.keys(systems()).find(name => systems()[name] === System);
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
  const baseSystem = unwrapSystemJS(typeof System !== 'undefined' ? System : GLOBAL.System);
  return prepareSystem(new baseSystem.constructor(), cfg);
}

function prepareSystem (System, config) {
  System = unwrapSystemJS(System);
  config = config || {};

  installSystem6Adapter(System, config, {
    customTranslate,
    postCustomTranslate,
    detectModuleFormat
  });

  // Live edits require SystemJS load records, including in cloned loaders.
  System.trace = true;
  if (config.environment) {
    System.set('@system-env', System.newModule({ ...System.get('@system-env'), ...config.environment }));
  }

  const useModuleTranslationCache = Object.prototype.hasOwnProperty.call(config, 'useModuleTranslationCache')
    ? config.useModuleTranslationCache
    : !urlQuery().noModuleCache;
  System.useModuleTranslationCache = useModuleTranslationCache;

  System.importMapCache = new Map();

  System.set('@lively-env', System.newModule(livelySystemEnv(System)));

  const isWorker = typeof WorkerGlobalScope !== 'undefined';
  const browserRuntime = isBrowserRuntime(System);
  const nodeRuntime = isNodeRuntime(System);
  const systemEnv = System.get('@system-env') || {};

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

  if (nodeRuntime) {
    const nodejsCoreModules = ['assert', 'buffer', 'child_process',
      'cluster', 'console', 'crypto', 'dgram', 'dns', 'domain', 'events', 'fs',
      'http', 'https', 'module', 'net', 'os', 'path', 'punycode', 'querystring',
      'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls',
      'tty', 'url', 'util', 'v8', 'vm', 'zlib', 'constants', 'worker_threads', 'process'];
    map = nodejsCoreModules.reduce((map, ea) => { map[ea] = map['node:' + ea] = '@node/' + ea; return map; }, {});
    config.map = obj.merge(map, config.map);
  }

  config.packageConfigPaths = config.packageConfigPaths || [];

  const initialSystem = unwrapSystemJS(GLOBAL.System);
  if (!config.transpiler && !System.transpiler && initialSystem && initialSystem !== System) {
    if (isLivelyTranspiler(initialSystem.transpiler)) {
      const transpiler = initialSystem.transpiler;
      const transpilerMod = initialSystem.get(transpiler);
      if (transpilerMod) System.set(transpiler, transpilerMod);
      System.config({
        transpiler,
        babelOptions: Object.assign({}, initialSystem.babelOptions || {}, config.babelOptions)
      });
    } else if (initialSystem.transpiler) {
      System.config({
        transpiler: initialSystem.transpiler,
        babelOptions: Object.assign({}, initialSystem.babelOptions || {}, config.babelOptions)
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

function postNormalize (System, normalizeResult, isSync, keepTrailingSlash = true) {
  // rk 2017-05-13: FIXME, we currently use a form like
  // System.decanonicalize("lively.lang/") to figure out the package base path...
  if (keepTrailingSlash && normalizeResult.endsWith('/')) {
    return normalizeResult;
  }

  // lookup package main
  const base = normalizeResult.replace(/\/$/, '').replace('/index.js', '');

  const { packageRegistry } = System.get('@lively-env');
  if (packageRegistry) {
    const referencedPackage = packageRegistry.findPackageWithURL(base);

    if (referencedPackage) {
      let { main = 'index.js' } = referencedPackage.config;
      let withMain = join(referencedPackage.url, main.replace(dotSlashStartRe, ''));
      return withMain;
    }
  } else {
    const packages = System.getConfig().packages || {};
    if (base in packages) {
      let main = packages[base].main;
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
      const indexNode = normalized.replace(/\.js$/, '/index.node');
      if (await checkExistence(indexNode, System)) return indexNode;
      return normalized;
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

async function importHook (proceed, name, parent) {
  // Frozen bundles use registry records rather than live module interfaces.
  if (!isLivelyTranspiler(this.transpiler)) return proceed(name, parent);
  const id = this.decanonicalize(name, parent);
  // SystemJS returns cached modules before invoking the resolution hooks.
  if (/\.(?:[cm]?js|jsx)(?:!cjs)?$/.test(id) && this.get(id)) {
    classHolder.module(this, id).assertEnvironment();
  }
  return proceed(name, parent);
}

async function normalizeHook (proceed, name, parent, parentAddress) {
  const System = this;
  if (parent && name === 'cjs') {
    return 'cjs';
  }
  if (name === 'lively.fetch') return name;
  if (name === '@system-env') return name;
  const nativeResolution = usesNativeResolution(System, name, parent);
  // preNormalize needs the CJS plugin marker to select Node's require export
  // condition; SystemJS itself must receive the marker-free parent afterwards.
  let stage1 = preNormalize(System, name, parent);
  if (!name.endsWith('/') && stage1.endsWith('/')) stage1 = stage1.replace(/\/+$/, '');
  if (parent && parent.endsWith('!cjs')) {
    parent = parent.replace('!cjs', '');
  }
  const preserveResolvedURL = nativeResolution || stage1.startsWith('file:');
  const stage2 = await proceed(stage1, parent, true);
  let stage3 = preserveResolvedURL ? (stage2 || stage1) : postNormalize(System, stage2 || stage1, false, name.endsWith('/'));
  if (isLivelyTranspiler(System.transpiler)) {
    stage3 = await finalizeNormalization(System, name, stage3);
  }
  propagateImportMapCache(System, stage1, stage2, stage3);
  System.debug && console.log(`[normalize] ${name} => ${stage3}`);

  if (System.METADATA?.[stage2] && !System.METADATA[stage3]) {
    System.METADATA[stage3] = System.METADATA[stage2];
  }

  if (isLivelyTranspiler(System.transpiler) && /\.(?:[cm]?js|jsx)(?:!cjs)?$/.test(stage3)) {
    classHolder.module(System, stage3).assertEnvironment?.();
  }

  return stage3;
}

function decanonicalizeHook (proceed, name, parent, isPlugin) {
  const System = this;
  const nativeResolution = usesNativeResolution(System, name, parent);
  let stage1 = preNormalize(System, name, parent);
  if (!name.endsWith('/') && stage1.endsWith('/')) stage1 = stage1.replace(/\/+$/, '');
  if (parent && parent.endsWith('!cjs')) {
    parent = parent.replace('!cjs', '');
  }
  let stage2 = proceed(stage1, parent, isPlugin);
  if (stage1.endsWith('/')) {
    const isNodePath = stage2.startsWith('file:');
    const packages = this.packages || this.getConfig().packages || {};
    const pkgKey = stage1.replace(/\/*$/, '');
    let main = (packages[pkgKey] || packages[(isNodePath ? 'file://' : '') + pkgKey])?.main || 'index.js';
    if (main?.startsWith('./')) main = main.replace('./', '');
    if (stage2.endsWith(main)) stage2 = stage2.replace(main, '');
    else if (!stage2.endsWith('/')) stage2 += '/';
  }
  let stage3 = nativeResolution || stage1.startsWith('file:') ? stage2 : postNormalize(System, stage2, true, name.endsWith('/'));
  if (/^[^:]+:\/\//.test(stage3)) stage3 = urlResolve(stage3);
  System.debug && console.log(`[normalizeSync] ${name} => ${stage3}`);
  return stage3;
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

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// debugging
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function printSystemConfig (System) {
  System = getSystem(System);
  const cfg = System.getConfig();
  const json = {
    baseURL: cfg.baseURL,
    transpiler: cfg.transpiler,
    map: cfg.map,
    meta: cfg.meta,
    packages: cfg.packages,
    paths: cfg.paths,
    packageConfigPaths: cfg.packageConfigPaths,
    bundles: cfg.bundles
  };
  return JSON.stringify(json, null, 2);
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// on-load / import extensions
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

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
