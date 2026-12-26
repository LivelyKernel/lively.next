/* global window, global, self, document, location, process, WorkerGlobalScope, nw, fetch */
import { obj, string, promise } from 'lively.lang';
import { emit } from 'lively.notifications';
import { isURL, join, urlResolve } from './url-helpers.js';
import { classHolder } from './cycle-breaker.js';
import { _require, _resolve } from './nodejs.js';
import { createSystemNodeRequire } from './system6-boot.js';

const toStringTag = typeof Symbol !== 'undefined' && Symbol.toStringTag;

const VIRTUAL_MODULE_IDS = new Set([
  '@empty',
  '@system-env',
  '@lively-env',
  '@jspm_generator',
  '@@global-helpers',
  'lively.fetch',
  'cjs',
  'stub-transpiler',
  'lively.transpiler.babel',
  'lively.transpiler.swc'
]);

const sourceMapPrefix = '\n//# sourceMapping' + 'URL=data:application/json;base64,';
function inlineSourceMap (sourceMapString) {
  if (!sourceMapString) return '';
  return sourceMapPrefix + string.base64EncodeUnicode(sourceMapString);
}

export function getGlobal () {
  if (typeof window !== 'undefined') return window;
  if (typeof global !== 'undefined') return global;
  if (typeof self !== 'undefined') return self;
  return globalThis;
}

export function unwrapSystemJS (raw) {
  if (!raw) return raw;
  if (raw.System && typeof raw.System.import === 'function') return raw.System;
  if (raw.default && typeof raw.default.import === 'function') return raw.default;
  if (raw.default?.System && typeof raw.default.System.import === 'function') return raw.default.System;
  return raw;
}

export function detectRuntimeEnv () {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined';
  const isWorker = typeof WorkerGlobalScope !== 'undefined';
  const isNw = hasWindow && (
    (typeof nw !== 'undefined' && nw && typeof nw.require === 'function') ||
    (typeof globalThis !== 'undefined' && globalThis.nw && typeof globalThis.nw.require === 'function')
  );
  const isElectron = typeof process !== 'undefined' && !!(process.versions && process.versions.electron);
  const isNode = !hasWindow && !isWorker && typeof process !== 'undefined' && !!(process.versions && process.versions.node);
  return {
    browser: hasWindow || isWorker,
    worker: isWorker,
    nw: isNw,
    electron: isElectron,
    node: isNode,
    nodeRequire: isNode,
    nodeBuiltins: isNode,
    production: false,
    dev: true
  };
}

function defaultBaseURI () {
  if (typeof document !== 'undefined') {
    const baseEl = document.querySelector?.('base[href]');
    if (baseEl?.href) return ensureTrailingSlash(baseEl.href);
    if (document.baseURI) {
      const href = document.baseURI.split('#')[0].split('?')[0];
      return href.slice(0, href.lastIndexOf('/') + 1);
    }
  }
  if (typeof location !== 'undefined' && location.href) {
    const href = location.href.split('#')[0].split('?')[0];
    return href.slice(0, href.lastIndexOf('/') + 1);
  }
  if (typeof process !== 'undefined' && typeof process.cwd === 'function') {
    let cwd = process.cwd().replace(/\\/g, '/');
    if (!cwd.startsWith('/')) cwd = '/' + cwd;
    return ensureTrailingSlash('file://' + cwd);
  }
  return 'file:///';
}

function ensureTrailingSlash (url) {
  if (!url) return url;
  return url.endsWith('/') ? url : url + '/';
}

function stripTrailingSlash (url) {
  if (!url) return url;
  return url.replace(/\/+$/, '');
}

export function resolveRelativeURL (rel, base) {
  if (!rel) return base || '';
  if (isURL(rel)) return urlResolve(rel);
  if (/^[a-z][a-z0-9+.-]*:/i.test(rel)) return rel;

  base = base || defaultBaseURI();

  if (rel.startsWith('//')) {
    const schemeEnd = base.indexOf(':');
    return schemeEnd > -1 ? urlResolve(base.slice(0, schemeEnd + 1) + rel) : rel;
  }

  if (rel.startsWith('/')) {
    if (base.startsWith('file://')) {
      return urlResolve('file://' + rel);
    }
    const m = base.match(/^([^:]+:\/\/[^/]*)/);
    if (m) return urlResolve(m[1] + rel);
    return urlResolve(rel);
  }

  const baseDir = base.endsWith('/') ? base : base.slice(0, base.lastIndexOf('/') + 1);
  return resolveDotSegments(baseDir + rel);
}

function resolveDotSegments (url) {
  const m = url.match(/^([^:]+:\/\/)(.*)/);
  if (!m) return url;
  const scheme = m[1];
  const rest = m[2];
  // Preserve authority for non-file schemes (e.g. http://host:port, local://pkg)
  let authority = '';
  let pathPart = rest;
  if (scheme !== 'file://') {
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) return scheme + rest;
    authority = rest.slice(0, slashIdx);
    pathPart = rest.slice(slashIdx);
  }

  const endsWithSlash = pathPart.endsWith('/') || pathPart.endsWith('/.') || pathPart.endsWith('/..');
  const rawSegments = pathPart.split('/');
  const out = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length) out.pop();
    } else {
      out.push(seg);
    }
  }
  const leadingSlash = pathPart.startsWith('/') ? '/' : '';
  const trailingSlash = endsWithSlash && out.length > 0 ? '/' : '';
  const joined = leadingSlash + out.join('/') + trailingSlash;
  return scheme + authority + (joined || (leadingSlash ? '/' : ''));
}

export function normalizeBaseURL (baseURL, baseURI = defaultBaseURI()) {
  if (!baseURL) return ensureTrailingSlash(baseURI);
  let normalized = String(baseURL).replace(/\\/g, '/');
  if (/^[a-z]:\//i.test(normalized)) normalized = 'file:///' + normalized;
  else if (normalized.startsWith('/')) normalized = resolveRelativeURL(normalized, baseURI);
  else if (!isURL(normalized)) normalized = resolveRelativeURL(normalized, baseURI);
  else normalized = resolveDotSegments(normalized);
  return ensureTrailingSlash(normalized);
}

export function normalizeCjsUseDefaultNamespace (exports) {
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

export function createModuleNamespace (exports) {
  exports = normalizeCjsUseDefaultNamespace(exports);
  const ns = Object.create(null);
  if (exports && (typeof exports === 'object' || typeof exports === 'function')) {
    const descriptors = Object.getOwnPropertyDescriptors(exports);
    for (const key in descriptors) {
      try {
        Object.defineProperty(ns, key, descriptors[key]);
      } catch (e) {
        ns[key] = exports[key];
      }
    }
    if (typeof Object.getOwnPropertySymbols === 'function') {
      for (const sym of Object.getOwnPropertySymbols(exports)) {
        if (sym === toStringTag) continue;
        try {
          Object.defineProperty(ns, sym, Object.getOwnPropertyDescriptor(exports, sym));
        } catch (e) {
          ns[sym] = exports[sym];
        }
      }
    }
  }
  if (toStringTag) {
    Object.defineProperty(ns, toStringTag, { value: 'Module' });
  }
  return ns;
}

function normalizeNodeExports (raw) {
  if (raw === null || raw === undefined) return { default: raw, __useDefault: true };
  if (typeof raw !== 'object' && typeof raw !== 'function') return { default: raw, __useDefault: true };
  const out = {};
  const descriptors = Object.getOwnPropertyDescriptors(raw);
  for (const key in descriptors) {
    if (key === 'default' || key === '__useDefault' || key === '__esModule') continue;
    try {
      Object.defineProperty(out, key, descriptors[key]);
    } catch (e) {
      out[key] = raw[key];
    }
  }
  out.default = ('__esModule' in raw && raw.__esModule && 'default' in raw) ? raw.default : raw;
  out.__useDefault = true;
  if (raw.__esModule) out.__esModule = true;
  return out;
}

// Clean global-script export sniffer (replaces SystemJS 0.21 @@global-helpers)
const ignoredGlobalProps = new Set([
  '_g', 'sessionStorage', 'localStorage', 'clipboardData', 'frames', 'frameElement', 'external',
  'mozAnimationStartTime', 'webkitStorageInfo', 'webkitIndexedDB', 'mozInnerScreenY', 'mozInnerScreenX'
]);

function readMemberExpression (pathExpr, root) {
  const parts = pathExpr.split('.');
  let val = root;
  while (parts.length && val != null) val = val[parts.shift()];
  return val;
}

export function createPrepareGlobal (G) {
  return function prepareGlobal (moduleName, exportsSpec, globals, encapsulate) {
    const curDefine = G.define;
    G.define = undefined;

    let oldGlobals;
    if (globals) {
      oldGlobals = {};
      for (const g in globals) {
        oldGlobals[g] = G[g];
        G[g] = globals[g];
      }
    }

    const snapshot = {};
    if (!exportsSpec || encapsulate) {
      for (const prop of Object.keys(G)) {
        if (ignoredGlobalProps.has(prop)) continue;
        try { snapshot[prop] = G[prop]; } catch (e) { ignoredGlobalProps.add(prop); }
      }
    }

    return function retrieveGlobal () {
      let globalValue;
      if (exportsSpec) {
        if (typeof exportsSpec === 'string') {
          globalValue = readMemberExpression(exportsSpec, G);
        } else if (Array.isArray(exportsSpec)) {
          globalValue = {};
          exportsSpec.forEach((expr, i) => {
            const val = readMemberExpression(expr, G);
            if (i === 0) globalValue.default = val;
            globalValue[expr.split('.').pop()] = val;
          });
        }
      } else {
        globalValue = {};
        let singleGlobal;
        let multiple = false;
        for (const prop of Object.keys(G)) {
          if (ignoredGlobalProps.has(prop)) continue;
          let value;
          try { value = G[prop]; } catch (e) { ignoredGlobalProps.add(prop); continue; }
          if (snapshot[prop] === value || typeof value === 'undefined') continue;
          if (encapsulate) G[prop] = undefined;
          globalValue[prop] = value;
          if (typeof singleGlobal !== 'undefined') {
            if (singleGlobal !== value) multiple = true;
          } else {
            singleGlobal = value;
          }
        }
        globalValue = multiple ? globalValue : singleGlobal;
      }

      if (oldGlobals) {
        for (const g in oldGlobals) G[g] = oldGlobals[g];
      }
      G.define = curDefine;
      return globalValue;
    };
  };
}

function resolveNodeRequire (config, runtimeEnv) {
  if (!runtimeEnv.node) return undefined;
  if (config?._nodeRequire) return config._nodeRequire;
  const G = getGlobal();
  if (G.System?._nodeRequire) return G.System._nodeRequire;
  return createSystemNodeRequire();
}

function isValidURL (str) {
  try {
    new URL(str);
    return true;
  } catch (_) {
    return false;
  }
}

function matchesWildcard (pattern, target) {
  if (pattern === target) return true;
  if (!pattern.includes('*')) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$').test(target);
}

function findLongestPrefixMatch (target, mapObj) {
  if (!mapObj) return null;
  if (Object.prototype.hasOwnProperty.call(mapObj, target)) return target;
  let best = null;
  for (const key in mapObj) {
    if (!Object.prototype.hasOwnProperty.call(mapObj, key)) continue;
    if (target === key) return key;
    const prefix = key.endsWith('/') ? key : key + '/';
    if (target.startsWith(prefix) && (!best || key.length > best.length)) {
      best = key;
    }
  }
  return best;
}

function evaluateConditionalMap (mappedObject, loader) {
  if (typeof mappedObject === 'string') return mappedObject;
  if (!mappedObject || typeof mappedObject !== 'object') return mappedObject;
  const env = loader.get('@system-env') || {};
  for (const expr in mappedObject) {
    if (!Object.prototype.hasOwnProperty.call(mappedObject, expr)) continue;
    const negate = expr[0] === '~';
    const path = negate ? expr.slice(1) : expr;
    const val = readMemberExpression(path, env);
    if ((!negate && val) || (negate && !val)) {
      const resolved = mappedObject[expr];
      if (typeof resolved !== 'string') {
        throw new Error('Unable to map a package conditional to a package conditional.');
      }
      return resolved;
    }
  }
  return undefined;
}

export function findConfiguredPackageForURL (url, cfg) {
  if (!url || !cfg?.packages) return null;
  let bestPkgUrl = null;
  for (const pkgUrl in cfg.packages) {
    if (!Object.prototype.hasOwnProperty.call(cfg.packages, pkgUrl)) continue;
    const normalized = stripTrailingSlash(pkgUrl);
    if (url === normalized || url.startsWith(normalized + '/')) {
      if (!bestPkgUrl || normalized.length > bestPkgUrl.length) {
        bestPkgUrl = normalized;
      }
    }
  }
  return bestPkgUrl ? { packageURL: bestPkgUrl, systemPackage: cfg.packages[bestPkgUrl] || cfg.packages[bestPkgUrl + '/'] } : null;
}

export function getMetaForURL (System, url) {
  const cfg = System._livelyConfig;
  const merged = {};
  if (!cfg) return merged;

  // 1. Global wildcard meta matches (shortest -> longest)
  const metaKeys = Object.keys(cfg.meta || {}).sort((a, b) => a.length - b.length);
  for (const key of metaKeys) {
    if (key.includes('*') && matchesWildcard(key, url)) {
      Object.assign(merged, cfg.meta[key]);
    }
  }

  // 2. Package-local meta matches
  const pkgMatch = findConfiguredPackageForURL(url, cfg);
  if (pkgMatch?.systemPackage?.meta) {
    const relPath = url.slice(pkgMatch.packageURL.length).replace(/^\//, '');
    const pkgMeta = pkgMatch.systemPackage.meta;
    for (const key of Object.keys(pkgMeta).sort((a, b) => a.length - b.length)) {
      const cleanKey = key.replace(/^\.\//, '');
      if (cleanKey === relPath || (cleanKey.includes('*') && matchesWildcard(cleanKey, relPath))) {
        Object.assign(merged, pkgMeta[key]);
      }
    }
  }

  // 3. Exact global meta match
  if (cfg.meta?.[url]) {
    Object.assign(merged, cfg.meta[url]);
  }

  return merged;
}

function applyPaths (name, paths) {
  if (!paths) return name;
  if (Object.prototype.hasOwnProperty.call(paths, name)) return paths[name];
  for (const pattern in paths) {
    if (!Object.prototype.hasOwnProperty.call(paths, pattern)) continue;
    const starIdx = pattern.indexOf('*');
    if (starIdx === -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (name.startsWith(prefix) && name.endsWith(suffix) && name.length >= prefix.length + suffix.length) {
      const matched = name.slice(prefix.length, name.length - suffix.length);
      return paths[pattern].replace('*', matched);
    }
  }
  return name;
}

export function resolveWithLivelyConfig (System, name, parent) {
  if (!name) return name;
  const cfg = System._livelyConfig;

  if (VIRTUAL_MODULE_IDS.has(name) || name.startsWith('@node/')) {
    return name;
  }

  let target = name;

  // 1. Package-local map (based on parent)
  const parentPkg = parent ? findConfiguredPackageForURL(parent, cfg) : null;
  if (parentPkg?.systemPackage?.map) {
    const matchKey = findLongestPrefixMatch(target, parentPkg.systemPackage.map);
    if (matchKey) {
      const mapped = evaluateConditionalMap(parentPkg.systemPackage.map[matchKey], System);
      if (mapped) {
        const rest = target.slice(matchKey.length);
        target = rest ? mapped.replace(/\/$/, '') + rest : mapped;
        if (target.startsWith('.')) {
          target = resolveRelativeURL(target, ensureTrailingSlash(parentPkg.packageURL));
        }
      }
    }
  }

  if (VIRTUAL_MODULE_IDS.has(target) || target.startsWith('@node/')) {
    return target;
  }

  // 2. Global map
  if (cfg?.map) {
    const matchKey = findLongestPrefixMatch(target, cfg.map);
    if (matchKey) {
      const mapped = evaluateConditionalMap(cfg.map[matchKey], System);
      if (mapped) {
        const rest = target.slice(matchKey.length);
        target = rest ? mapped.replace(/\/$/, '') + rest : mapped;
      }
    }
  }

  if (VIRTUAL_MODULE_IDS.has(target) || target.startsWith('@node/')) {
    return target;
  }

  // 3. Paths (with wildcard support)
  if (cfg?.paths) {
    target = applyPaths(target, cfg.paths);
  }

  // 4. Already registered non-URL virtual module (e.g. 'mocha', 'chai')
  if (!target.startsWith('.') && !target.startsWith('/') && !isURL(target) && System.has(target)) {
    return target;
  }

  // 5. URL / relative / baseURL resolution
  const isRelative = target === '.' || target === '..' || target.startsWith('./') || target.startsWith('../') || target.startsWith('/');
  if (isURL(target)) {
    target = resolveDotSegments(target);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    // e.g. data:, blob:, node:
    return target;
  } else if (isRelative) {
    target = resolveRelativeURL(target, parent || cfg.baseURL);
  } else {
    target = resolveRelativeURL(target, cfg.baseURL);
  }

  // 6. Configured package main resolution (matches SystemJS 0.21 package main behavior)
  if (!name.endsWith('/') && cfg?.packages) {
    const stripped = stripTrailingSlash(target);
    const pkgCfg = cfg.packages[stripped] || cfg.packages[stripped + '/'];
    if (pkgCfg?.main) {
      const main = pkgCfg.main.replace(/^\.?\//, '');
      target = stripped + '/' + main;
    }
  }

  return target;
}

function evaluateSystemRegister (loader, url, source, metadata) {
  let evalSource = String(source);
  if (evalSource.indexOf('//# sourceURL=') < 0) {
    evalSource += `\n//# sourceURL=${url}!transpiled`;
  }
  if (metadata?.sourceMap && evalSource.indexOf('//# sourceMappingURL=') < 0) {
    const mapStr = typeof metadata.sourceMap === 'string'
      ? metadata.sourceMap
      : JSON.stringify(metadata.sourceMap);
    evalSource += inlineSourceMap(mapStr);
  }

  const G = loader.global;
  const isBootstrapLoader = loader === G.BootstrapSystem ||
    loader === G.lively?.FreezerRuntime?.oldSystem ||
    loader === G.lively?.frozenModules?.oldSystem;

  if (loader === G.System) {
    G.SystemJS = loader;
    (0, eval)(evalSource); // eslint-disable-line no-eval
  } else if (isBootstrapLoader) {
    // Frozen resurrection chunks loaded through BootstrapSystem (oldSystem)
    // after bootstrap swapped global.System must evaluate in global scope so
    // bundled modules resolve `System` dynamically against live global.System
    // (e.g. `System.lint` in BrowserModel.save), while synchronous top-level
    // registration still targets `loader`.
    const prevSystem = G.System;
    const prevSystemJS = G.SystemJS;
    G.System = G.SystemJS = loader;
    try {
      (0, eval)(evalSource); // eslint-disable-line no-eval
    } finally {
      G.System = prevSystem;
      G.SystemJS = prevSystemJS;
    }
  } else {
    // Evaluate with loader bound lexically to both System and SystemJS so isolated
    // getSystem(...) instances never collide on global.System or lastRegister.
    const fn = new Function('System', 'SystemJS', evalSource); // eslint-disable-line no-new-func
    fn.call(G, loader, loader);
  }
  const registration = loader.getRegister(url);
  if (!registration) {
    throw new Error(`[lively.modules] Module ${url} did not call System.register()`);
  }
  return registration;
}

const cjsRequireRegEx = /(?:^\uFEFF?|[^$_a-zA-Z\xA0-\uFFFF."'])require\s*\(\s*(['"])([^'"\\]*(?:\\.[^'"\\]*)*)\1\s*\)/g;
const cjsExportsRegEx = /(?:^\uFEFF?|[^$_a-zA-Z\xA0-\uFFFF."'])(?:module\.exports\b|exports\.[a-zA-Z_$]|exports\[|Object\.defineProperty\s*\(\s*exports\b)/;

function stripCommentsForFormatDetect (source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function isLikelyCommonJS (source) {
  const sample = stripCommentsForFormatDetect(String(source));
  cjsRequireRegEx.lastIndex = 0;
  return cjsExportsRegEx.test(sample) || cjsRequireRegEx.test(sample);
}

function extractCjsRequires (source) {
  const deps = [];
  const sample = stripCommentsForFormatDetect(String(source));
  cjsRequireRegEx.lastIndex = 0;
  let m;
  while ((m = cjsRequireRegEx.exec(sample)) !== null) {
    if (m[2] && !deps.includes(m[2])) deps.push(m[2]);
  }
  return deps;
}

function evaluateCjsModule (loader, url, source, metadata) {
  const mod = classHolder.module(loader, url);
  const env = loader.get('@system-env');
  const isNode = env?.node && !env?.browser && !env?.nw;

  // In non-Node runtimes, declare statically detectable require() targets as
  // SystemJS dependencies so they are loaded before execute() runs.
  const deps = isNode ? [] : extractCjsRequires(source);
  const depValues = new Array(deps.length);

  return [deps, (_export) => ({
    setters: deps.map((_, i) => (ns) => { depValues[i] = ns; }),
    execute () {
      const cjsModule = { id: url, exports: {} };

      const localRequire = (depName) => {
        const depIdx = deps.indexOf(depName);
        if (depIdx !== -1 && depValues[depIdx]) {
          const ns = depValues[depIdx];
          return ns.__useDefault ? ns.default : ns;
        }
        let depId = depName;
        try {
          depId = loader.decanonicalize(depName, url);
          const loaded = loader.get(depId);
          if (loaded) return loaded.__useDefault ? loaded.default : loaded;
        } catch (_) {}
        if (isNode && loader._nodeRequire) {
          return _require(mod, depName);
        }
        throw new Error(`[lively.modules] CJS require("${depName}") failed in ${url}: module ${depId} is not loaded`);
      };
      if (isNode && loader._nodeRequire) {
        localRequire.resolve = (depName) => _resolve(mod, depName);
      }

      let evalSource = String(source);
      if (evalSource.indexOf('//# sourceURL=') < 0) {
        evalSource += `\n//# sourceURL=${url}`;
      }

      let filename = url.startsWith('file://') ? url.slice('file://'.length) : url;
      let dirname = filename.slice(0, Math.max(0, filename.lastIndexOf('/')));
      if (isNode && loader._nodeRequire && url.startsWith('file://')) {
        try {
          filename = loader._nodeRequire('node:url').fileURLToPath(url);
          dirname = loader._nodeRequire('node:path').dirname(filename);
        } catch (_) {}
      }

      const fn = new Function('require', 'exports', 'module', '__filename', '__dirname', 'System', 'SystemJS', evalSource); // eslint-disable-line no-new-func
      fn.call(cjsModule.exports, localRequire, cjsModule.exports, cjsModule, filename, dirname, loader, loader);

      const exported = normalizeNodeExports(cjsModule.exports);
      _export(exported);
    }
  })];
}

function evaluateGlobalModule (loader, url, source, metadata) {
  const globalHelpers = loader.get('@@global-helpers');
  const exportName = metadata?.exports;
  let globals;
  if (metadata?.globals) {
    globals = {};
    for (const g in metadata.globals) {
      if (metadata.globals[g]) {
        const depId = loader.decanonicalize(metadata.globals[g], url);
        const dep = loader.get(depId);
        globals[g] = dep?.__useDefault ? dep.default : dep;
      }
    }
  }

  const retrieveGlobal = globalHelpers.prepareGlobal(url, exportName, globals);
  let evalSource = String(source);
  if (exportName) {
    evalSource += `\nSystem.global[${JSON.stringify(exportName)}] = ${exportName};`;
  }
  if (evalSource.indexOf('//# sourceURL=') < 0) {
    evalSource += `\n//# sourceURL=${url}`;
  }

  const G = loader.global;
  const prevSystem = G.System;
  const prevSystemJS = G.SystemJS;
  try {
    G.System = G.SystemJS = loader;
    (0, eval)(evalSource); // eslint-disable-line no-eval
  } finally {
    G.System = prevSystem;
    G.SystemJS = prevSystemJS;
  }

  const retrieved = retrieveGlobal();
  const exported = normalizeNodeExports(retrieved);
  return [[], (_export) => ({
    setters: [],
    execute () { _export(exported); }
  })];
}

export function wrapRegistrationForLively (loader, url, registration, metadata) {
  const [rawDeps, origDeclare] = registration;
  const deps = Array.isArray(rawDeps) ? rawDeps.slice() : [];
  const existing = loader.loads[url];
  const record = existing || {
    key: url,
    name: url,
    deps: deps.slice(),
    depMap: {},
    setters: [],
    execute: null,
    exports: {},
    _export: null,
    metadata: metadata || {},
    registration,
    __lively_modules__: { evalOnlyExport: {} }
  };

  record.deps = deps.slice();
  record.metadata = metadata || record.metadata || {};
  record.registration = registration;
  for (const dep of deps) {
    if (!record.depMap[dep]) {
      try { record.depMap[dep] = loader.decanonicalize(dep, url); } catch (_) {}
    }
  }
  loader.loads[url] = record;

  // Arity 2 is critical: SystemJS 6 checks registration[1].length === 2
  // to decide whether to pass { import, meta } (_context).
  const wrappedDeclare = function (_export, _context) {
    record._export = (nameOrObj, value) => {
      // Call SystemJS 6's _export BEFORE mirroring onto record.exports:
      // once record.exports points at SystemJS 6's live namespace (load.n),
      // mutating it beforehand makes SystemJS 6 think the export didn't change
      // and skip notifying importerSetters!
      const result = _export(nameOrObj, value);
      if (record.exports) {
        if (typeof nameOrObj === 'string') {
          if (!Object.prototype.hasOwnProperty.call(record.exports, nameOrObj) || record.exports[nameOrObj] !== value) {
            record.exports[nameOrObj] = value;
          }
        } else if (nameOrObj && typeof nameOrObj === 'object') {
          for (const k in nameOrObj) {
            if (!Object.prototype.hasOwnProperty.call(nameOrObj, k)) continue;
            if (!Object.prototype.hasOwnProperty.call(record.exports, k) || record.exports[k] !== nameOrObj[k]) {
              record.exports[k] = nameOrObj[k];
            }
          }
        }
      }
      return result;
    };

    if (_context && !_context.id) {
      _context.id = _context.meta?.url || url;
    }
    const declared = origDeclare(record._export, _context) || {};
    const origSetters = Array.isArray(declared.setters) ? declared.setters.slice() : [];
    record.setters = origSetters;
    record.execute = declared.execute || function () {};

    const wrappedSetters = deps.map((localDep, idx) => {
      return function livelyWrappedSetter (depNs) {
        const depId = record.depMap[localDep];
        const depRec = depId && loader.loads[depId];
        if (depRec?._notifiedImporters) depRec._notifiedImporters.add(url);
        const currentSetter = record.setters[idx];
        if (typeof currentSetter !== 'function') return;
        const mod = classHolder.module ? classHolder.module(loader, url) : null;
        const shouldTrack = mod && !mod.isEvalutionInProgress();
        if (shouldTrack) mod.evaluationStart();
        try {
          return currentSetter(depNs);
        } finally {
          if (shouldTrack) mod.evaluationEnd();
        }
      };
    });

    return {
      setters: wrappedSetters,
      execute () {
        return record.execute();
      }
    };
  };

  return [deps, wrappedDeclare];
}

export function installSystem6Adapter (System, config = {}, pipeline = {}) {
  const runtimeEnv = detectRuntimeEnv();
  const G = getGlobal();
  const proto = Object.getPrototypeOf(System);
  const protoSet = proto.set;
  const protoDelete = proto.delete;
  const protoGet = proto.get;
  const protoHas = proto.has;
  const protoEntries = proto.entries;

  if (!System._livelySystem6Installed) {
    System._livelySystem6Installed = true;
    System.global = G;
    if (G.System === System) G.SystemJS = System;
    System.loads = System.loads || {};
    System._livelyMetadata = System._livelyMetadata || {};
    System._lastRegister = undefined;
    System._namedRegisters = Object.create(null);

    const nodeReq = resolveNodeRequire(config, runtimeEnv);
    if (nodeReq) System._nodeRequire = nodeReq;
    else delete System._nodeRequire;

    const initialBaseURL = normalizeBaseURL(config.baseURL || System.baseURL || defaultBaseURI());
    const existingMeta = (System.meta && typeof System.meta === 'object') ? { ...System.meta } : {};
    const existingTranspiler = typeof System.transpiler === 'string' ? System.transpiler : null;
    const existingTrace = typeof System.trace === 'boolean' ? System.trace : false;
    const cfg = System._livelyConfig = {
      baseURL: initialBaseURL,
      map: {},
      meta: existingMeta,
      packages: {},
      paths: {},
      bundles: {},
      packageConfigPaths: [],
      transpiler: existingTranspiler,
      babelOptions: {},
      trace: existingTrace
    };

    // Per-instance register / getRegister so isolated getSystem(...) instances
    // never collide on SystemJS 6's module-scoped lastRegister or browser <script> heuristics.
    System.register = function (nameOrDeps, depsOrDeclare, maybeDeclare) {
      let reg;
      if (typeof nameOrDeps === 'string') {
        reg = [depsOrDeclare, maybeDeclare];
        this._namedRegisters[nameOrDeps] = reg;
        this._lastRegister = reg;
      } else {
        reg = [nameOrDeps, depsOrDeclare];
        this._lastRegister = reg;
      }
      if (this.moduleRegisters && this._currentFile) {
        let key;
        try { key = new URL(this._currentFile, this.baseURL).href; } catch (_) { key = this.baseURL + this._currentFile; }
        if (!this.moduleRegisters[key]) this.moduleRegisters[key] = reg;
      }
    };

    System.getRegister = function (url) {
      let reg = this._lastRegister;
      this._lastRegister = undefined;
      if (!reg && url && this._namedRegisters[url]) {
        reg = this._namedRegisters[url];
        delete this._namedRegisters[url];
      }
      return reg;
    };

    System.newModule = createModuleNamespace;

    // Suppress SystemJS 6's W3 "not a valid URL" warning for Lively virtual IDs
    // (@lively-env, @system-env, lively.transpiler.*, mocha, chai, etc.)
    // and clear prior failed loads before setting.
    System.set = function (id, mod) {
      const ns = (toStringTag && mod && mod[toStringTag] === 'Module')
        ? mod
        : createModuleNamespace(mod);
      if (protoHas.call(this, id) && protoGet.call(this, id) === null) {
        protoDelete.call(this, id);
      }
      if (isValidURL(id)) {
        return protoSet.call(this, id, ns);
      }
      const origWarn = console.warn;
      console.warn = function (first, ...rest) {
        const msg = first && (first.message || String(first));
        if (typeof msg === 'string' && msg.includes('SystemJS Error#W3')) return;
        return origWarn.call(this, first, ...rest);
      };
      try {
        return protoSet.call(this, id, ns);
      } finally {
        console.warn = origWarn;
      }
    };

    System.get = function (id) {
      return protoGet.call(this, id);
    };

    System.has = function (id) {
      return protoHas.call(this, id);
    };

    System.delete = function (id) {
      return protoDelete.call(this, id);
    };

    System.entries = function () {
      return protoEntries.call(this);
    };

    if (!System.registry) {
      System.registry = {
        has: key => System.has(key),
        get: key => System.get(key),
        set: (key, mod) => System.set(key, mod),
        delete: key => System.delete(key),
        keys: () => Array.from(System.entries(), ([k]) => k)[Symbol.iterator](),
        values: () => Array.from(System.entries(), ([, v]) => v)[Symbol.iterator](),
        entries: () => System.entries(),
        [Symbol.iterator]: () => System.entries()
      };
    }

    System.prepareImport = function () {
      return Promise.resolve();
    };

    System.createContext = function (parentId) {
      const loader = this;
      return {
        url: parentId,
        resolve (id, parentUrl) {
          return Promise.resolve(loader.normalize(id, parentUrl || parentId));
        }
      };
    };

    System.config = function (newCfg) {
      if (!newCfg || typeof newCfg !== 'object') return;
      if (newCfg.baseURL) {
        cfg.baseURL = normalizeBaseURL(newCfg.baseURL);
      }
      if (newCfg.map) {
        Object.assign(cfg.map, newCfg.map);
      }
      if (newCfg.paths) {
        Object.assign(cfg.paths, newCfg.paths);
      }
      if (newCfg.bundles) {
        Object.assign(cfg.bundles, newCfg.bundles);
      }
      if (newCfg.packageConfigPaths) {
        cfg.packageConfigPaths = newCfg.packageConfigPaths.slice();
      }
      if ('transpiler' in newCfg) {
        cfg.transpiler = newCfg.transpiler;
      }
      if (newCfg.babelOptions) {
        cfg.babelOptions = { ...cfg.babelOptions, ...newCfg.babelOptions };
      }
      if ('trace' in newCfg) {
        cfg.trace = !!newCfg.trace;
      }
      if (newCfg.meta) {
        for (const rawKey in newCfg.meta) {
          if (!Object.prototype.hasOwnProperty.call(newCfg.meta, rawKey)) continue;
          const key = (rawKey.startsWith('./') || rawKey.startsWith('../'))
            ? resolveRelativeURL(rawKey, cfg.baseURL)
            : rawKey;
          const val = newCfg.meta[rawKey];
          if (val && typeof val === 'object' && Object.keys(val).length === 0) {
            delete cfg.meta[key];
          } else {
            cfg.meta[key] = { ...(cfg.meta[key] || {}), ...val };
          }
        }
      }
      if (newCfg.packages) {
        for (const rawKey in newCfg.packages) {
          if (!Object.prototype.hasOwnProperty.call(newCfg.packages, rawKey)) continue;
          const pkgVal = newCfg.packages[rawKey];
          const normalizedKey = stripTrailingSlash(
            isURL(rawKey) ? resolveDotSegments(rawKey) : resolveRelativeURL(rawKey, cfg.baseURL)
          );
          if (!pkgVal || (typeof pkgVal === 'object' && Object.keys(pkgVal).length === 0)) {
            delete cfg.packages[normalizedKey];
          } else {
            const existing = cfg.packages[normalizedKey] || {};
            cfg.packages[normalizedKey] = {
              ...existing,
              ...pkgVal,
              map: { ...(existing.map || {}), ...(pkgVal.map || {}) },
              meta: { ...(existing.meta || {}), ...(pkgVal.meta || {}) }
            };
          }
        }
      }
      // Also preserve any custom top-level properties (e.g. plugin options)
      const known = new Set([
        'baseURL', 'map', 'meta', 'packages', 'paths', 'bundles',
        'packageConfigPaths', 'transpiler', 'babelOptions', 'trace',
        'useModuleTranslationCache', '_nodeRequire'
      ]);
      for (const k in newCfg) {
        if (!known.has(k) && Object.prototype.hasOwnProperty.call(newCfg, k)) {
          this[k] = newCfg[k];
        }
      }
    };

    System.getConfig = function () {
      return {
        baseURL: cfg.baseURL,
        map: { ...cfg.map },
        meta: { ...cfg.meta },
        packages: cfg.packages,
        paths: { ...cfg.paths },
        bundles: { ...cfg.bundles },
        packageConfigPaths: cfg.packageConfigPaths.slice(),
        transpiler: cfg.transpiler,
        babelOptions: { ...cfg.babelOptions },
        trace: cfg.trace
      };
    };

    System.getMeta = function (url) {
      return getMetaForURL(this, url);
    };

    const configProps = [
      'baseURL', 'map', 'meta', 'packages', 'paths', 'bundles',
      'packageConfigPaths', 'transpiler', 'babelOptions', 'trace'
    ];
    for (const prop of configProps) {
      Object.defineProperty(System, prop, {
        configurable: true,
        enumerable: true,
        get () { return cfg[prop]; },
        set (val) {
          if (prop === 'baseURL') cfg.baseURL = normalizeBaseURL(val);
          else cfg[prop] = val;
        }
      });
    }

    // Read-only compatibility aliases for any external code still touching System.CONFIG / System._loader
    Object.defineProperty(System, 'CONFIG', {
      configurable: true,
      get () { return cfg; }
    });
    Object.defineProperty(System, 'METADATA', {
      configurable: true,
      get () { return System._livelyMetadata; }
    });
    Object.defineProperty(System, '_loader', {
      configurable: true,
      get () {
        return {
          get modules () {
            const out = {};
            for (const [id, ns] of System.entries()) out[id] = ns;
            return out;
          },
          get moduleRecords () { return System.loads; },
          get transpilerPromise () { return System._transpilerPromise; },
          set transpilerPromise (p) { System._transpilerPromise = p; }
        };
      }
    });

    // Base sync & async resolution
    System.decanonicalize = System.normalizeSync = System.resolveSync = function baseResolveSync (name, parent) {
      return resolveWithLivelyConfig(this, name, parent);
    };

    System.normalize = async function baseNormalize (name, parent) {
      return resolveWithLivelyConfig(this, name, parent);
    };

    // SystemJS 6 official resolve hook — supports async Promise<string> and records depMap!
    System.resolve = function livelyResolve (id, parentUrl) {
      const loader = this;
      return Promise.resolve(loader.normalize(id, parentUrl)).then(resolved => {
        if (parentUrl && loader.loads[parentUrl]) {
          loader.loads[parentUrl].depMap[id] = resolved;
        }
        return resolved;
      });
    };

    // Dual-mode fetch hook: Lively load objects go through System.resource, raw URL strings use global fetch
    System.fetch = function baseFetch (loadOrUrl, opts) {
      if (typeof loadOrUrl === 'string') {
        if (typeof fetch === 'function') return fetch(loadOrUrl, opts);
        return this.resource(loadOrUrl).read().then(text => ({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: { get: () => 'application/javascript' },
          text: () => Promise.resolve(text)
        }));
      }
      if (this.moduleSources?.[loadOrUrl.name]) return Promise.resolve(this.moduleSources[loadOrUrl.name]);
      return this.resource(loadOrUrl.name).read();
    };

    // Default translate delegates to configured transpiler module
    System.translate = async function baseTranslate (load, opts) {
      const transpilerName = this.transpiler;
      if (transpilerName) {
        const tMod = this.get(transpilerName);
        if (tMod && typeof tMod.translate === 'function') {
          return await tMod.translate.call(this, load, opts);
        }
      }
      if (this._transpilerPromise) {
        const t = await this._transpilerPromise;
        if (t && typeof t.translate === 'function') {
          return await t.translate.call(this, load, opts);
        }
      }
      return load.source;
    };

    // SystemJS 6 official instantiate hook — unified Lively fetch -> cache -> transpile -> eval -> record pipeline
    System.instantiate = async function livelyInstantiate (url, firstParentUrl) {
      const loader = this;

      // 1. Resurrection / pre-registered bundle shortcut
      if (loader.skipInstantiation && loader.moduleRegisters?.[url]) {
        return wrapRegistrationForLively(loader, url, loader.moduleRegisters[url], { format: 'register' });
      }

      // 2. Empty virtual module
      if (url === '@empty') {
        return [[], () => ({ setters: [], execute () {} })];
      }

      // 3. Node built-in / @node/* modules
      if (url.startsWith('@node/')) {
        if (!loader._nodeRequire) {
          return [[], () => ({ setters: [], execute () {} })];
        }
        const modName = url.slice('@node/'.length);
        const raw = loader._nodeRequire(modName);
        const exported = normalizeNodeExports(raw);
        return [[], (_export) => ({
          setters: [],
          execute () { _export(exported); }
        })];
      }

      // 4. Construct load object with merged metadata
      const meta = getMetaForURL(loader, url);
      const isCjs = !!(meta.isCjs || loader._livelyMetadata?.[url]?.isCjs);
      const loadObj = {
        name: url,
        address: url,
        metadata: { ...meta, ...(loader._livelyMetadata?.[url] || {}), ...(isCjs ? { isCjs: true } : {}) },
        source: undefined
      };

      // 5. Fetch source (hookable via installHook(System, 'fetch', ...))
      loadObj.source = await loader.fetch(loadObj);
      if (loader.moduleSources) loader.moduleSources[url] = loadObj.source;

      // 6. Defined / ignored modules (e.g. worker-init.js)
      if (loadObj.metadata.format === 'defined') {
        return [[], () => ({ setters: [], execute () {} })];
      }

      // 7. JSON modules
      if (url.endsWith('.json') || loadObj.metadata.format === 'json') {
        const parsed = JSON.parse(loadObj.source);
        const exported = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          ? { ...parsed, default: parsed, __useDefault: true }
          : { default: parsed, __useDefault: true };
        return wrapRegistrationForLively(loader, url, [[], (_export) => ({
          setters: [],
          execute () { _export(exported); }
        })], { ...loadObj.metadata, format: 'json' });
      }

      // 8. CSS modules
      if (url.endsWith('.css') || loadObj.metadata.format === 'css') {
        return [[], () => ({ setters: [], execute () {} })];
      }

      const explicitFormat = loadObj.metadata.format;
      // 9. Run Lively customTranslate (cache lookup, Node cache wrapper, format detection, module env prep)
      if (typeof pipeline.customTranslate === 'function') {
        loadObj.source = await pipeline.customTranslate.call(loader, loadObj);
      }

      const isSystemRegisterSource = (src) => {
        const head = stripCommentsForFormatDetect(src.slice(0, 2000))
          .replace(/^(?:\s*['"](?:use strict|format (?:register|system))['"]\s*;?)+/, '');
        return /^\s*(?:BootstrapSystem\._currentFile\s*=[^;]+;\s*)?(?:System|SystemJS|BootstrapSystem)\.register\s*\(/.test(head);
      };

      let format = loadObj.metadata.format;
      if (!format && typeof loadObj.source === 'string') {
        if (isSystemRegisterSource(loadObj.source)) {
          format = loadObj.metadata.format = 'register';
        } else if (typeof pipeline.detectModuleFormat === 'function') {
          format = loadObj.metadata.format = pipeline.detectModuleFormat(loadObj.source, loadObj.metadata);
        } else {
          format = 'esm';
        }
      }
      // detectModuleFormat() falls back to 'global' for unannotated CommonJS modules
      // (like npm packages such as semver). Auto-detect CJS unless 'global' was explicitly configured.
      if ((!format || format === 'global') && explicitFormat !== 'global' && typeof loadObj.source === 'string') {
        if (isSystemRegisterSource(loadObj.source)) {
          format = loadObj.metadata.format = 'register';
        } else if (isLikelyCommonJS(loadObj.source)) {
          format = loadObj.metadata.format = 'cjs';
        }
      }
      format = format || 'esm';

      // 10. Format-specific compilation & registration
      let registration;
      if (format === 'register' || format === 'system') {
        registration = evaluateSystemRegister(loader, url, loadObj.source, loadObj.metadata);
      } else if (format === 'esm' || format === 'es6') {
        const translated = await loader.translate(loadObj, {});
        loadObj.source = translated;
        if (typeof pipeline.postCustomTranslate === 'function') {
          await pipeline.postCustomTranslate.call(loader, loadObj);
        }
        registration = evaluateSystemRegister(loader, url, loadObj.source, loadObj.metadata);
      } else if (format === 'cjs') {
        registration = evaluateCjsModule(loader, url, loadObj.source, loadObj.metadata);
      } else {
        // global / script format
        registration = evaluateGlobalModule(loader, url, loadObj.source, loadObj.metadata);
      }

      return wrapRegistrationForLively(loader, url, registration, loadObj.metadata);
    };

    // SystemJS 6 official onload hook — replaces REGISTRY Proxy & instantiate_triggerOnLoadCallbacks
    System.onload = function livelyOnload (err, id, deps) {
      if (err) return;
      const rec = this.loads[id];
      const liveNs = this.get(id);
      if (rec && liveNs) {
        // Mirror live exports onto rec.exports (kept as a plain object so
        // Object.prototype.toString.call(rec.exports) remains '[object Object]'
        // while liveNs remains '[object Module]').
        if (!rec.exports || rec.exports === liveNs) rec.exports = {};
        for (const k of Object.keys(liveNs)) {
          rec.exports[k] = liveNs[k];
        }
        if (Array.isArray(deps) && rec.deps) {
          deps.forEach((depId, i) => {
            const localDep = rec.deps[i];
            if (localDep && depId) rec.depMap[localDep] = depId;
          });
        }
      }

      const livelyEnv = this.get('@lively-env');
      if (livelyEnv) {
        const mod = classHolder.module ? classHolder.module(this, id) : null;
        if (mod && mod._source && typeof mod.warnAboutMissingImports === 'function') {
          mod.warnAboutMissingImports().catch(err => {
            if (this.debug) console.warn(`Cannot check imports of ${id}: ${err}`);
          });
        }
        const callbacks = livelyEnv.onLoadCallbacks;
        if (callbacks?.length && mod) {
          for (let i = callbacks.length; i--;) {
            const { moduleName, resolved, callback } = callbacks[i];
            const cbId = resolved ? moduleName : this.decanonicalize(moduleName);
            if (cbId !== id) continue;
            callbacks.splice(i, 1);
            try { callback(mod); } catch (e) { console.error(e); }
          }
        }
      }

      emit('lively.modules/moduleloaded', { module: id }, Date.now(), this);

      if (this._loadingIndicator) {
        this._loadingIndicator.remove();
        this._loadingIndicator = null;
      }
    };

    // Register core virtual modules
    System.set('@system-env', System.newModule(runtimeEnv));
    System.set('@@global-helpers', System.newModule({
      prepareGlobal: createPrepareGlobal(G)
    }));
    System.set('@empty', System.newModule({}));
  }

  // Apply caller config (baseURL, map, meta, packages, transpiler, etc.)
  if (config._nodeRequire && runtimeEnv.node) {
    System._nodeRequire = config._nodeRequire;
  }
  System.config(config);

  return System;
}
