/* global System */
import { nodes, isValidIdentifier, parse, walk } from 'lively.ast';
const { funcCall, member, literal } = nodes;
import { evalCodeTransform, evalCodeTransformOfSystemRegisterSetters } from 'lively.vm';
import { string, obj, properties } from 'lively.lang';
import { classToFunctionTransform } from 'lively.classes';

import module, { detectModuleFormat } from './module.js';
import { BrowserModuleTranslationCache, NodeModuleTranslationCache } from './cache.js';

function isNodeRuntime (System) {
  try {
    const env = System.get('@system-env');
    return !!env?.node && !env?.browser && !env?.nw;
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

const node_modulesDir = System.decanonicalize('lively.modules/node_modules/');

let exceptions = [
  // id => id.indexOf(resolve("node_modules/")) > -1,
  // id => canonicalURL(id).indexOf(node_modulesDir) > -1,
  id => !id.endsWith('.js') && !id.endsWith('.mjs') && !id.endsWith('.jsx') && !id.startsWith('https://jspm.dev') && !id.startsWith('esm://'),
  // Runtime mounts can resolve parser files outside their package metadata URL.
  id => id.endsWith('dist/acorn.js') || id.endsWith('lively.ast/lib/acorn-decorators.mjs') ||
        id.endsWith('bowser.js') || id.endsWith('TweenMax.min.js'),
  id => id.endsWith('babel-core/browser.js') || id.endsWith('system.src.js') || id.includes('systemjs-plugin-babel')
];

function getExceptions () { return exceptions; }
function setExceptions (v) { return exceptions = v; }

function applyKnownModuleFixups (loadName, source) {
  // Whitelisted runtime fixups for known jspm transpilation/runtime issues.
  if (/^esm:\/\/ga\.jspm\.io\/npm:readable-stream@1\.1\.14\/_\/5d62078e\.js$/.test(loadName)) {
    const from = 'function chunkInvalid(e,t){var n=null;p.isBuffer(t)||p.isString(t)||p.isNullOrUndefined(t)||e.objectMode||(n=new TypeError("Invalid non-string/buffer chunk"));return n}';
    const to = 'function chunkInvalid(e,t){var n=null;if(!p.isBuffer(t)&&!p.isString(t)&&!p.isNullOrUndefined(t)&&!e.objectMode){if(t&&typeof t==="object"){e.objectMode=true;return null}n=new TypeError("Invalid non-string/buffer chunk")}return n}';
    if (source.includes(from)) return source.replace(from, to);
  }
  return source;
}

export function prepareCodeForCustomCompile (System, source, moduleId, module, debug) {
  source = String(source);

  let {
    sourceAccessorName,
    recorder,
    recorderName,
    dontTransform,
    varDefinitionCallbackName,
    embedOriginalCode = true
  } = module;
  sourceAccessorName = embedOriginalCode ? sourceAccessorName : undefined;

  const options = {
    topLevelVarRecorder: recorder,
    varRecorderName: recorderName,
    sourceAccessorName,
    dontTransform,
    jsx: moduleId.endsWith('.jsx'),
    recordGlobals: true,
    keepPreviouslyDeclaredValues: true,
    declarationWrapperName: varDefinitionCallbackName,
    evalId: module.nextEvalId(),
    classTransform: classToFunctionTransform,
    currentModuleAccessor: funcCall(
      member(
        funcCall(
          member(member('__lvVarRecorder', 'System'), 'get'),
          literal('@lively-env')),
        'moduleEnv'),
      literal(moduleId))
  };
  const isGlobal = recorderName === 'System.global';
  let header = (debug ? `console.log("[lively.modules] executing module ${moduleId}");\n` : '');
  let footer = '';

  if (isGlobal) {
    // FIXME how to update exports in that case?
    delete options.declarationWrapperName;
  } else {
    header += `SystemJS.get("@lively-env").evaluationStart("${moduleId}");\n` +
            `var ${recorderName} = SystemJS.get("@lively-env").moduleEnv("${moduleId}").recorder;\n` +
            (embedOriginalCode ? `\nvar ${sourceAccessorName} = ${JSON.stringify(source)};\n` : '');
    footer += `\nSystemJS.get("@lively-env").evaluationEnd("${moduleId}");`;
  }

  try {
    const rewrittenSource = header + evalCodeTransform(source, options) + footer;
    if (debug && typeof $world !== 'undefined' && $world.get('log') && $world.get('log').isText) $world.get('log').textString = rewrittenSource;
    return { source: rewrittenSource, options };
  } catch (e) {
    console.error(`Error in prepareCodeForCustomCompile of ${moduleId} ${e.stack}`);
    return { source, options };
  }
}

export function prepareTranslatedCodeForSetterCapture (System, source, moduleId, module, options, debug) {
  source = String(source);
  const tfmOptions = {
    ...options,
    classTransform: classToFunctionTransform,
    topLevelVarRecorder: module.recorder,
    varRecorderName: module.recorderName,
    dontTransform: module.dontTransform,
    recordGlobals: true,
    moduleId,
    declarationWrapperName: module.varDefinitionCallbackName,
    currentModuleAccessor: funcCall(
      member(
        funcCall(
          member(member('__lvVarRecorder', 'System'), 'get'),
          literal('@lively-env')),
        'moduleEnv'),
      literal(moduleId))
  };

  try {
    const rewrittenSource = evalCodeTransformOfSystemRegisterSetters(source, tfmOptions);
    if (debug && typeof $world !== 'undefined' && $world.get('log') && $world.get('log').isText) $world.get('log').textString += rewrittenSource;
    return rewrittenSource;
  } catch (e) {
    console.error('Error in prepareTranslatedCodeForSetterCapture', e.stack);
    return source;
  }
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

/** Whether `System` compiles module `id` for debugging when its source has a debugger statement. */
function interceptsDebuggerStatements (System, id) {
  return !!System.debuggerInterception && !/^esm:|\/node_modules\//.test(id);
}

/**
 * The key of a module translation in the translation cache: the compile options that differ from
 * the defaults, followed by the hash of the module source. The key of a translation with the
 * default options is the source hash the server lists in `__JS_FILE_HASHES__`; the key of any
 * other translation starts with an option, so that loaders that compare the number a key starts
 * with to that hash find only translations with the default options current. Sources that mention
 * `debugger` are marked, since `System.debuggerInterception` decides whether they are compiled for
 * debugging.
 */
export function translationCacheKey (sourceHash, { mentionsDebugger, debuggingEnabled, retainRuntimeClosures, embedOriginalCode }) {
  return [mentionsDebugger && 'debugger', debuggingEnabled && 'debugging', retainRuntimeClosures && 'closures',
    embedOriginalCode !== undefined && 'embed-' + embedOriginalCode, String(sourceHash)]
    .filter(Boolean).join(':');
}

/**
 * Whether the translation `stored` (`{hash, source}` of the translation cache) compiles the source
 * of module `id` that the server hashes as `sourceHash` with the module's current options. Before
 * the source is read it is unknown whether a source that mentions `debugger` has a debugger
 * statement, so the translation of such a module is current only where debugger statements are not
 * intercepted or debugging is set explicitly. Loaders that do not mark these sources store every
 * translation under the plain source hash: a translation without the mark whose code mentions
 * `debugger`, as the code of a debugger statement does, counts as the translation of such a source.
 */
export function isCachedTranslationCurrent (System, id, stored, sourceHash) {
  const key = stored?.hash;
  if (sourceHash === undefined || typeof key !== 'string') return false;
  const mod = System.get('@lively-env')?.loadedModules?.[id];
  const marked = key.split(':').includes('debugger');
  const mentionsDebugger = marked || /\bdebugger\b/.test(stored.source);
  const debuggingEnabled = mod?._debuggingEnabled ??
    (mentionsDebugger && interceptsDebuggerStatements(System, id) ? undefined : false);
  if (debuggingEnabled === undefined) return false;
  return key === translationCacheKey(sourceHash, {
    mentionsDebugger: marked, debuggingEnabled, retainRuntimeClosures: mod?.retainRuntimeClosures, embedOriginalCode: mod?._embedOriginalCode
  });
}

function containsDebuggerStatement (System, load) {
  try {
    let found = false;
    walk.full(parse(load.source), node => { if (node.type === 'DebuggerStatement') found = true; });
    return found;
  } catch (error) {
    // Syntax lively.ast cannot read, such as JSX, is read by the transpiler.
    const Transpiler = System.get(System.transpiler)?.default;
    if (typeof Transpiler?.prototype?.containsDebuggerStatement !== 'function') return false;
    // Source that no parser reads fails to compile, which reports the syntax error.
    try { return new Transpiler(System, load.name, {}).containsDebuggerStatement(load.source); } catch (error) { return false; }
  }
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

  const ignored = (meta && meta.hasOwnProperty('instrument') && !meta.instrument) ||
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

  load.source = applyKnownModuleFixups(load.name, String(load.source));

  const start = load.metadata.ts = Date.now();

  const format = detectModuleFormat(load.source, meta);
  const mod = module(System, load.name);
  let instrumented = false;
  const isEsm = format === 'esm';

  mod.setSource(load.source);

  // Instrument only modules with an actual stop, or modules explicitly enabled
  // by the user. Strings/comments mentioning debugger do not activate it.
  const mentionsDebugger = /\bdebugger\b/.test(load.source);
  mod._automaticDebugging = isEsm && interceptsDebuggerStatements(System, load.name) && mentionsDebugger &&
    !mod.isMochaTest() && containsDebuggerStatement(System, load);
  if (mod.debuggingEnabled) await mod.ensureModuleDebugger();

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // cache experiment part 1
  let useCache, indexdb, hashForCache;
  try {
    useCache = System.useModuleTranslationCache;
    indexdb = System.global.indexedDB;
    if (useCache) {
      const sourceHash = string.hashCode(load.source);
      // The key with the module's current options. A translator can change them while it
      // compiles the module, such as debugging of a module it cannot compile for debugging.
      meta.currentTranslationCacheKey = () => translationCacheKey(sourceHash, {
        mentionsDebugger, debuggingEnabled: mod.debuggingEnabled, retainRuntimeClosures: mod.retainRuntimeClosures, embedOriginalCode: mod._embedOriginalCode
      });
      hashForCache = meta.currentTranslationCacheKey();
    }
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
  let source = load.source;

  mod.recorderName = '__lvVarRecorder';
  if (mod.recorder === System.global) { mod.unloadEnv(); }
  load.metadata['lively.modules instrumented'] = true;
  if (isEsm) load.metadata.format = 'esm';
  load.metadata.module = mod;

  if (!instrumented) {
    debug && console.log("[lively.modules] customTranslate ignoring %s b/c don't know how to handle format %s", load.name, load.metadata.format);
  }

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
  const { currentTranslationCacheKey, compileOptions: options, sourceMap = {} } = load.metadata;
  // Hashing is skipped per load when the cache was disabled during translate.
  const useCache = System.useModuleTranslationCache && typeof currentTranslationCacheKey === 'function';
  const mod = load.metadata.module;
  // The translation is stored under the options it was compiled with.
  const hashForCache = useCache && currentTranslationCacheKey();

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
  } else if (useCache && indexdb) {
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
  // brittle, since it relies on the particular format that SystemJS returns us!
  // The result of System.translate is source code for a call to
  // System.register that can't be run standalone. We parse the necessary
  // details from it that we will use to re-define the module
  // (dependencies, setters, execute)
  // Note: this only works for esm modules!
  load.source = await customTranslate.bind(System)(load); // do that beforehand
  // invoke the babel transpiler directly without doing the funny Systemjs dance
  const localDeps = [];
  let declareSource = await System.translate(load, { depNames: localDeps, esmLoad: true });
  declareSource += `//# sourceURL=${load.name}!transpiled`;
  if (load.metadata.sourceMap) declareSource += inlineSourceMap(JSON.stringify(load.metadata.sourceMap));
  // Bundlers can rename the local System parameter; generated code still uses System.
  const declare = new Function('System', 'source', 'return eval(source);')(System, declareSource);
  return { declare, localDeps };
}

function instrumentSourceOfGlobalModuleLoad (System, load) {
  return System.translate(load).then(translated => ({ translated }));
}

export {
  getExceptions, setExceptions,
  instrumentSourceOfEsmModuleLoad, instrumentSourceOfGlobalModuleLoad
};
