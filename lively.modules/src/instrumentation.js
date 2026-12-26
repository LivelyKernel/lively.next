/* global System */
import { isValidIdentifier, acorn, transform } from 'lively.ast';
import { string, obj, properties } from 'lively.lang';

import module, { detectModuleFormat } from './module.js';
import { BrowserModuleTranslationCache, NodeModuleTranslationCache } from './cache.js';
import { resource } from 'lively.resources';

function isNodeRuntime (System) {
  try {
    const env = System?.get?.('@system-env');
    if (env) return !!env.node && !env.browser && !env.nw;
  } catch (_) {}
  return typeof window === 'undefined' &&
    typeof process !== 'undefined' &&
    !!process.versions?.node;
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// Functions below are for re-loading modules from change.js. We typically
// start with a load object that skips the normalize / fetch step. Since we need
// to jump in the "middle" of the load process and SystemJS does not provide an
// interface to this, we need to invoke the translate / instantiate / execute
// manually
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
let sourceMapPrefix = '\n//# sourceMapping' + 'URL=data:application/json;base64,';
function inlineSourceMap (sourceMapString) {
  if (!sourceMapString) return '';
  return sourceMapPrefix + string.base64EncodeUnicode(sourceMapString);
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// code instrumentation
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

let exceptions = [
  id => !id.endsWith('.js') && !id.endsWith('.mjs') && !id.endsWith('.jsx') && !id.startsWith('https://jspm.dev') && !id.startsWith('esm://'),
  // Runtime mounts can resolve parser files outside their package metadata URL.
  id => id.endsWith('dist/acorn.js') || id.endsWith('lively.ast/lib/acorn-decorators.mjs') ||
        id.endsWith('bowser.js') || id.endsWith('TweenMax.min.js'),
  id => id.endsWith('babel-core/browser.js') || id.endsWith('system.src.js') || id.endsWith('system.js') || id.endsWith('system-node.cjs') || id.includes('systemjs-plugin-babel')
];

function getExceptions () { return exceptions; }
function setExceptions (v) { return exceptions = v; }

/** Resolve CDN import metadata before either transpiler substitutes the virtual module ID. */
export function resolveEsmImportMeta (moduleId, source) {
  if (!moduleId.startsWith('esm://') || !source.includes('import') || !source.includes('meta')) return source;
  const moduleResource = resource(moduleId);
  const url = new URL(moduleResource.path(), moduleResource.getEsmURL()).href;
  let tokens;
  try {
    // Tokenization also handles newer grammar such as static blocks and import attributes.
    tokens = Array.from(acorn.Parser.tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }));
  } catch (err) {
    // Let the configured transpiler handle syntax the tokenizer does not recognize.
    return source;
  }
  const replacements = [];
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].type.label === 'import' && tokens[i + 1].type.label === '.' &&
        tokens[i + 2].type.label === 'name' && tokens[i + 2].value === 'meta' &&
        !['.', '?.'].includes(tokens[i - 1]?.type.label)) {
      replacements.push({
        target: { start: tokens[i].start, end: tokens[i + 2].end },
        replacementFunc: () => `({url:${JSON.stringify(url)}})`
      });
    }
  }
  return transform.replaceNodes(replacements, source).source;
}

export function applyKnownModuleFixups (loadName, source) {
  // Whitelisted runtime fixups for known jspm transpilation/runtime issues.
  if (/^esm:\/\/ga\.jspm\.io\/npm:readable-stream@1\.1\.14\/_\/5d62078e\.js$/.test(loadName)) {
    const from = 'function chunkInvalid(e,t){var n=null;p.isBuffer(t)||p.isString(t)||p.isNullOrUndefined(t)||e.objectMode||(n=new TypeError("Invalid non-string/buffer chunk"));return n}';
    const to = 'function chunkInvalid(e,t){var n=null;if(!p.isBuffer(t)&&!p.isString(t)&&!p.isNullOrUndefined(t)&&!e.objectMode){if(t&&typeof t==="object"){e.objectMode=true;return null}n=new TypeError("Invalid non-string/buffer chunk")}return n}';
    if (source.includes(from)) return source.replace(from, to);
  }
  if (/^esm:\/\/ga\.jspm\.io\/npm:@jspm\/core@[^/]+\/nodelibs\/browser\/path\.js$/.test(loadName)) {
    return source.replace(
      /\bvar ([$\w]+)=([$\w]+)\.win32;/,
      'var $1=$2.win32||Object.assign({},$2,{sep:"\\\\",delimiter:";"});if(!$2.win32&&Object.isExtensible($2))$2.win32=$1;'
    );
  }
  return source;
}

function isInstalledNodeDependency (System, load) {
  return isNodeRuntime(System) && load.name.includes('/node_modules/');
}

function isMarkedForNodeRequire (System, load) {
  // Check if this module's package is marked to use System._nodeRequire()
  const env = System.get('@lively-env');
  if (!env.nodeRequirePackages || env.nodeRequirePackages.size === 0) return null;

  const { packageRegistry } = env;
  if (!packageRegistry) return null;

  const pkg = packageRegistry.findPackageHavingURL(load.name);
  if (!pkg) return null;

  // Check if this package is in the nodeRequirePackages set
  for (const pkgName of env.nodeRequirePackages) {
    if (pkg.name === pkgName) {
      return pkgName; // Return the package name to require
    }
  }
  return null;
}

async function getCachedNodejsModule (System, load, markedPackageName) {
  // On nodejs we might run alongside normal node modules. To not load those
  // twice we have this little hack...
  try {
    const Module = System._nodeRequire('module').Module;
    const id = Module._resolveFilename(load.name.startsWith('file:')
      ? System._nodeRequire('node:url').fileURLToPath(load.name)
      : load.name);
    let nodeModule = Module._cache[id];

    // If not in cache but marked for node require, pre-load it
    if (!nodeModule && markedPackageName) {
      System.debug && console.log('[lively.modules getCachedNodejsModule] pre-loading %s via System._nodeRequire', markedPackageName);
      try {
        System._nodeRequire(id);
        nodeModule = Module._cache[id];
      } catch (e) {
        if (e.code === 'ERR_REQUIRE_ASYNC_MODULE' && System.nativeImport) {
          const exports = await System.nativeImport(load.name);
          (System._nativeModuleExports ||= new Map()).set(load.name, exports);
          return { id: load.name, exports, nativeImport: true };
        }
        System.debug && console.log('[lively.modules getCachedNodejsModule] failed to pre-load %s: %s', markedPackageName, e.message);
      }
    }

    return nodeModule;
  } catch (e) {
    System.debug && console.log('[lively.modules getCachedNodejsModule] %s unknown to nodejs', load.name);
  }
  return null;
}

async function addNodejsWrapperSource (System, load, markedPackageName) {
  // On nodejs we might run alongside normal node modules. To not load those
  // twice we have this little hack...
  const m = await getCachedNodejsModule(System, load, markedPackageName);
  if (m) {
    load.metadata.format = 'esm';
    const isESModule = Object.prototype.toString.call(m.exports) === '[object Module]';
    load.source = `var exports = ${m.nativeImport ? `System._nativeModuleExports.get(${JSON.stringify(m.id)})` : `System._nodeRequire(${JSON.stringify(m.id)})`};\n` +
                (isESModule ? (Object.hasOwn(m.exports, 'default') ? 'export default exports.default;\n' : '')
                  : 'export default exports; export var __useDefault = true;\n') +
                properties.allOwnPropertiesOrFunctions(m.exports).filter(k => k !== 'default' && k !== '__useDefault').map(k =>
                  isValidIdentifier(k)
                    ? `export var ${k} = exports['${k}'];`
                    : `/*ignoring export "${k}" b/c it is not a valid identifier*/`).join('\n');
    System.debug && console.log('[lively.modules customTranslate] loading %s from nodejs module cache', load.name);
    return true;
  }
  System.debug && console.log('[lively.modules customTranslate] %s not yet in nodejs module cache', load.name);
  return false;
}

export async function customTranslate (load) {
  // load like
  // {
  //   address: "file:///Users/robert/Lively/lively-dev/lively.vm/tests/test-resources/some-es6-module.js",
  //   name: "file:///Users/robert/Lively/lively-dev/lively.vm/tests/test-resources/some-es6-module.js",
  //   metadata: { deps: [/*...*/], entry: {/*...*/}, format: "esm", sourceMap: ... },
  //   source: "..."
  // }

  const System = this; const debug = System.debug;
  const isNode = isNodeRuntime(System);
  const meta = load.metadata;

  // JSON files should be handled by SystemJS's native JSON format handler.
  // Without this, detectLegacyFormat() classifies JSON as 'global' format,
  // which causes require('./file.json') in CJS modules to return an incorrect
  // value instead of the parsed JSON.
  if (load.name.endsWith('.json')) {
    load.metadata.format = 'json';
    return load.source;
  }

  // Check if this module should be loaded via System._nodeRequire()
  // Native CommonJS dependencies must execute through Node so each nested
  // require keeps the importer-specific Bun dependency context. Lively source
  // packages still use SystemJS instrumentation.
  const markedForNodeRequire = isNode && (isMarkedForNodeRequire(System, load) || isInstalledNodeDependency(System, load));

  const ignored = (meta && Object.prototype.hasOwnProperty.call(meta, 'instrument') && !meta.instrument) ||
              exceptions.some(exc => exc(load.name));

  // Only ignore if explicitly marked as ignored AND not marked for nodeRequire
  if (ignored && !markedForNodeRequire) {
    debug && console.log('[lively.modules customTranslate ignoring] %s', load.name);
    return load.source;
  }

  if (markedForNodeRequire && await addNodejsWrapperSource(System, load, markedForNodeRequire)) {
    debug && console.log('[lively.modules] loaded %s from nodejs cache', load.name);
    return load.source;
  }

  load.source = resolveEsmImportMeta(load.name, applyKnownModuleFixups(load.name, String(load.source)));

  const start = load.metadata.ts = Date.now();

  const format = detectModuleFormat(load.source, meta);
  const mod = module(System, load.name);
  const isEsm = format === 'esm';

  mod.setSource(load.source);

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // cache experiment part 1
  let useCache, indexdb, hashForCache;
  try {
    useCache = System.useModuleTranslationCache;
    indexdb = System.global.indexedDB;
    hashForCache = meta.hashForCache = useCache && String(string.hashCode(load.source));
    if (useCache && indexdb && isEsm) {
      let cache = System._livelyModulesTranslationCache ||
               (System._livelyModulesTranslationCache = new BrowserModuleTranslationCache());
      if (cache.constructor !== BrowserModuleTranslationCache) {
        obj.adoptObject(cache, BrowserModuleTranslationCache);
      }
      let stored = await cache.fetchStoredModuleSource(load.name);
      if (stored && stored.hash === hashForCache && stored.timestamp >= BrowserModuleTranslationCache.earliestDate) {
        if (stored.source) {
          meta.format = 'register';
          // the real deps will be populated when the
          // system register code is run, still need
          // to define it here to avoid an
          // undefined entry later!
          meta.deps = [];
          if (stored.sourceMap) meta.sourceMap = JSON.parse(stored.sourceMap);
          debug && console.log('[lively.modules customTranslate] loaded %s from browser cache after %sms', load.name, Date.now() - start);
          return Promise.resolve(stored.source);
        }
      }
    } else if (isNode && useCache && isEsm) {
      let cache =
        System._livelyModulesTranslationCache ||
        (System._livelyModulesTranslationCache = new NodeModuleTranslationCache());
      let stored = await cache.fetchStoredModuleSource(load.name);
      if (
        stored && stored.hash === hashForCache &&
        stored.timestamp >= NodeModuleTranslationCache.earliestDate
      ) {
        if (stored.source) {
          meta.format = 'register';
          meta.deps = []; // the real deps will be populated when the
          // system register code is run, still need
          // to define it here to avoid an
          // undefined entry later!

          debug &&
            console.log(
              '[lively.modules customTranslate] loaded %s from filesystem cache after %sms',
              load.name,
              Date.now() - start);
          
          if (stored.sourceMap) meta.sourceMap = stored.sourceMap;
          return Promise.resolve(stored.source);
        }
      }
    }
  } catch (e) {
    console.error(`[lively.modules customTranslate] error reading module translation cache: ${e.stack}`);
  }
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // FIXME: move all of the stuff below into the transpilation step, it is not needed here, just wrecks performance by
  //        needlessly stringifying AST nodes over and over. We achieve this by implementing a custom plugin called "lively-pre-transpile"
  //        The reason this was placed outside of babel in the first place was that a decade ago, babel was not yet supporting a majority
  //        of the ecmascript syntax out of the box.

  meta.compileOptions = {};

  mod.recorderName = '__lvVarRecorder';
  if (mod.recorder === System.global) { mod.unloadEnv(); }
  load.metadata['lively.modules instrumented'] = true;
  if (isEsm || format === 'cjs') load.metadata.format = format;
  load.metadata.module = mod;

  return load.source;
}

export async function postCustomTranslate (load) {
  // FIXME: Move this too into the transpilation step via a custom babel plugin "lively-post-transpile"
  const System = this;
  const start = load.metadata.ts;
  if (!load.metadata['lively.modules instrumented']) return; // if we already retrieved the source from cache, not need to store it again
  let translated = load.source;
  const debug = System.debug;
  const indexdb = System.global.indexedDB;
  const { hashForCache, compileOptions: options, sourceMap = {} } = load.metadata;
  // Hashing is skipped per load when the cache was disabled during translate.
  // Do not later write that boolean marker as filesystem cache content.
  const useCache = System.useModuleTranslationCache && typeof hashForCache === 'string';
  const mod = load.metadata.module;

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // cache experiment part 2
  if (isNodeRuntime(System) && useCache && load.name.startsWith('file:')) {
    let cache = System._livelyModulesTranslationCache ||
               (System._livelyModulesTranslationCache = new NodeModuleTranslationCache());
    try {
      await cache.cacheModuleSource(load.name, hashForCache, translated, await mod.exports(), sourceMap);
      debug && console.log('[lively.modules customTranslate] stored cached version in filesystem for %s', load.name);
    } catch (e) {
      console.error(`[lively.modules customTranslate] failed storing module cache: ${e.stack}`);
    }
  } else if (useCache && indexdb && hashForCache) {
    let cache = System._livelyModulesTranslationCache ||
               (System._livelyModulesTranslationCache = new BrowserModuleTranslationCache());
    try {
      await cache.cacheModuleSource(load.name, hashForCache, translated, await mod.exports(), sourceMap);
      debug && console.log('[lively.modules customTranslate] stored cached version for %s', load.name);
    } catch (e) {
      console.error(`[lively.modules customTranslate] failed storing module cache: ${e.stack}`);
    }
  }
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  debug && console.log('[lively.modules customTranslate] done %s after %sms', load.name, Date.now() - start);
  load.source = translated;
}

async function instrumentSourceOfEsmModuleLoad (System, load) {
  // Transpile the updated ESM module source into System.register(deps, declare)
  // and capture [deps, declare] synchronously on System so both Babel and SWC
  // transpilers work identically (with full livelyPostTranspile setter capture)
  // and never collide on global.System.
  load.source = await customTranslate.bind(System)(load);
  const localDeps = [];
  let registerSource = await System.translate(load, { depNames: localDeps });
  registerSource += `\n//# sourceURL=${load.name}!transpiled`;
  if (load.metadata.sourceMap) registerSource += inlineSourceMap(JSON.stringify(load.metadata.sourceMap));

  let declare = null;
  const hadOwnRegister = Object.prototype.hasOwnProperty.call(System, 'register');
  const prevRegister = System.register;
  System.register = function (nameOrDeps, depsOrDeclare, maybeDeclare) {
    const deps = typeof nameOrDeps === 'string' ? depsOrDeclare : nameOrDeps;
    const fn = typeof nameOrDeps === 'string' ? maybeDeclare : depsOrDeclare;
    if (Array.isArray(deps)) localDeps.splice(0, localDeps.length, ...deps);
    declare = fn;
  };
  let evalResult;
  try {
    // Bundlers can rename the local System parameter; generated code still uses System / SystemJS.
    evalResult = new Function('System', 'SystemJS', 'source', 'return eval(source);').call(
      System.global, System, System, registerSource
    );
  } finally {
    if (hadOwnRegister) System.register = prevRegister;
    else delete System.register;
  }
  if (typeof declare !== 'function' && typeof evalResult === 'function') {
    declare = evalResult;
  }
  return { declare, localDeps };
}

function instrumentSourceOfGlobalModuleLoad (System, load) {
  return System.translate(load).then(translated => ({ translated }));
}

export {
  getExceptions, setExceptions,
  instrumentSourceOfEsmModuleLoad, instrumentSourceOfGlobalModuleLoad
};
