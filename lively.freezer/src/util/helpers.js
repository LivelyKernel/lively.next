/* global System,global,process,Buffer */
import * as classes from 'lively.classes';
import { toJsIdentifier } from 'lively.classes/util.js';
import { resource, StoreWriteSink, ProgressFilter, TemplateStore } from 'lively.resources';
import { arr, Path, fun, string } from 'lively.lang';
import { es5Transpilation, stringifyFunctionWithoutToplevelRecorder } from 'lively.source-transform';
import runEval from './eval.cjs';
import zlib from 'zlib';

export const ROOT_ID = '__rootModule__';

function isNodeRuntime () {
  try {
    const env = typeof System !== 'undefined' && System.get('@system-env');
    if (env) return !!env.node && !env.browser && !env.nw;
  } catch (_) {}
  return typeof window === 'undefined' &&
    typeof global !== 'undefined' &&
    typeof process !== 'undefined' &&
    !!process.versions?.node;
}

export const isNode = isNodeRuntime();

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// helper
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

export function findUniqJsName (name, boundNames = []) {
  name = toJsIdentifier(name, true);
  while (boundNames.includes(name)) name = string.incName(name);
  return name;
}

// await gzip(await gzip('hello'), false)

// problem: when we encode the compressed string in utf8 it gets fucked up during transmission
// solution: when compressed string is sent between client and server translate to base64

export async function gzip (blob, inflate = true, useBrotli = false) {
  // if this is not node, perform a remote eval instead
  // blob is a string in utf8 format, convert it to base64 for safe transmission
  if (!isNode) {
    let { default: EvalBackendChooser } = await System.import('lively.ide/js/eval-backend-ui.js');
    let { RemoteCoreInterface } = await System.import('lively-system-interface/interfaces/interface.js');
    // fetch next available nodejs env
    let remoteInterface = (await EvalBackendChooser.default.allEvalBackends())
      .map(backend => backend.coreInterface)
      .find(coreInterface => coreInterface instanceof RemoteCoreInterface);
    let res = await remoteInterface.runEvalAndStringify(`
        let { gzip } = await System.import('lively.freezer/src/util/helpers.js');
        await gzip(${
           JSON.stringify(blob) // JSON.stringify(inflate ? blob : btoa(blob))
        }, ${inflate}, ${useBrotli});`);
    return res;
  }
  if (!isNode) return;
  let compressionFn = useBrotli
    ? (inflate ? zlib.brotliCompressSync : zlib.brotliDecompressSync)
    : (inflate ? zlib.gzipSync : zlib.gunzipSync);
  blob = inflate ? blob : new Buffer(blob, 'base64');
  let compressed = compressionFn(blob);
  return compressed.toString(inflate ? 'base64' : 'utf8');
}

// await brotli(await brotli('hello'), false)
export async function brotli (blob, inflate = true) {
  return await gzip(blob, inflate, true);
}

/**
 * In order to ensure that our connections are initialized in a lively.vm/lively.ast free environment
 * without Babel support, we need to transpile these source strings in advance.
 * @param { object } snap - The snapshot to convert the connection objects for.
 */
export function transpileAttributeConnections (snap) {
  const transpile = fun.compose((c) => `(${c})`, es5Transpilation, stringifyFunctionWithoutToplevelRecorder);
  Object.values(snap.snapshot).filter(m => Path(['lively.serializer-class-info', 'className']).get(m) === 'AttributeConnection').forEach(m => {
    if (m.props.converterString) {
      return m.props.converterString.value = transpile(m.props.converterString.value);
    }
    if (m.props.updaterString) {
      return m.props.updaterString.value = transpile(m.props.updaterString.value);
    }
  });
}

/**
 * rms 27.9.20
 * Given that Google Closure is at the core of what anything that drives this company's revenue,
 * it is surprising how often it can be crashed by certain kinds of syntax trees.
 * This method checks for known issues with certain modules, and attempts to fix the source accordingly.
 */
export function fixSourceForBugsInGoogleClosure (id, source) {
  if (id.includes('rollup')) {
    return source.replace('if(({entryModules:this.entryModules,implicitEntryModules:this.implicitEntryModules}=await this.moduleLoader.addEntryModules((e=this.options.input,Array.isArray(e)?e.map(e=>({fileName:null,id:e,implicitlyLoadedAfter:[],importer:void 0,name:null})):Object.keys(e).map(t=>({fileName:null,id:e[t],implicitlyLoadedAfter:[],importer:void 0,name:t}))),!0)),0===this.entryModules.length)',
      `({entryModules:this.entryModules,implicitEntryModules:this.implicitEntryModules}=await this.moduleLoader.addEntryModules((e=this.options.input,Array.isArray(e)?e.map(e=>({fileName:null,id:e,implicitlyLoadedAfter:[],importer:void 0,name:null})):Object.keys(e).map(t=>({fileName:null,id:e[t],implicitlyLoadedAfter:[],importer:void 0,name:t}))),!0))
      if(0===this.entryModules.length)`);
  }
  if (id.includes('lottie-web') && source.includes('var loopIn, loop_in, loopOut, loop_out, smooth;')) {
    return source.replace('var loopIn, loop_in, loopOut, loop_out, smooth;', `function __capture__(...args) { if (args[100]) console.log(args) }; var loopIn, loop_in, loopOut, loop_out, smooth; __capture__($bm_sum, $bm_sub, $bm_mul, $bm_div, $bm_mod, radiansToDegrees, length);
`);
  }
  return source;
}

/** Evaluates `code` in the first Node.js eval backend and returns its result. */
export async function evalOnServer (code, options = {}) {
  if (isNode) {
    return runEval(code, options);
  }
  const { default: EvalBackendChooser } = await System.import('lively.ide/js/eval-backend-ui.js');
  const { RemoteCoreInterface } = await System.import('lively-system-interface/interfaces/interface.js');
  // fetch next available nodejs env
  const remoteInterface = (await EvalBackendChooser.default.allEvalBackends())
    .map(backend => backend.coreInterface)
    .find(coreInterface => coreInterface instanceof RemoteCoreInterface);
  return await remoteInterface.runEvalAndStringify(code, { classTransform: classes.classToFunctionTransform, ...options });
}

export async function compileOnServer (code, resolver, useTerser = true) {
  resolver.setStatus({ status: useTerser ? 'Transpiling and minifying source...' : 'Minifying source with SWC...' });
  if (isNode) return runEval(`require('lively.freezer/src/minify.cjs')(${JSON.stringify(code)}, ${JSON.stringify(useTerser)})`);
  return evalOnServer(`System._nodeRequire(System._nodeRequire('node:url').fileURLToPath(new URL('lively.freezer/src/minify.cjs', System.baseURL)))(${JSON.stringify(code)}, ${JSON.stringify(useTerser)})`);
}

/**
 * This converts a json string into a module source code that
 * can be bundled by rollup. The lively.modules system supports
 * importing json files out of the box, rollup needs a little bit
 * more help.
 * @param { string } jsonString - The content of the json file.
 */
export function translateToEsm (jsonString) {
  let source = '';
  if (jsonString.match(/\nexport/)) return jsonString;
  for (const [key, value] of Object.entries(JSON.parse(jsonString))) {
    source += `export var ${key} = ${JSON.stringify(value)};\n`;
  }
  return source;
}

export function instrumentStaticSystemJS (system) {
  const defaultBase = (() => {
    const href = (typeof document !== 'undefined' && document.baseURI) ||
      (typeof location !== 'undefined' && location.href) || '';
    const clean = href.split('#')[0].split('?')[0];
    return clean ? clean.slice(0, clean.lastIndexOf('/') + 1) : './';
  })();

  system.baseURL = system.baseURL || defaultBase;
  system.meta = system.meta || {};
  if (!system.global) system.global = window;
  if (typeof window !== 'undefined' && !window.SystemJS) window.SystemJS = system;

  if (!system.newModule) {
    system.newModule = (exports) => {
      const ns = Object.assign(Object.create(null), exports);
      if (typeof Symbol !== 'undefined' && Symbol.toStringTag) {
        Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
      }
      return ns;
    };
  }

  const _origSet = system.set ? system.set.bind(system) : null;
  if (_origSet) {
    system.set = (id, mod) => {
      const origWarn = console.warn;
      console.warn = function (first, ...rest) {
        const msg = first && (first.message || String(first));
        if (typeof msg === 'string' && msg.includes('SystemJS Error#W3')) return;
        return origWarn.call(this, first, ...rest);
      };
      try {
        return _origSet(id, mod);
      } finally {
        console.warn = origWarn;
      }
    };
  }

  const _origGet = system.get ? system.get.bind(system) : () => {};
  system.get = (id, recorder = true) => (lively.FreezerRuntime && lively.FreezerRuntime.get(id, recorder)) || _origGet(id);
  if (!system.registry && typeof system.has === 'function') {
    system.registry = {
      has: key => system.has(key),
      get: key => system.get(key),
      set: (key, mod) => system.set(key, mod),
      delete: key => system.delete(key),
      keys: () => Array.from(system.entries(), ([k]) => k)[Symbol.iterator](),
      values: () => Array.from(system.entries(), ([, v]) => v)[Symbol.iterator](),
      entries: () => system.entries(),
      [Symbol.iterator]: () => system.entries()
    };
  }
  const _origDecanonicalize = system.decanonicalize ? system.decanonicalize.bind(system) : (id) => id;
  system.decanonicalize = (id) =>
    lively.FreezerRuntime ? lively.FreezerRuntime.decanonicalize(id) : _origDecanonicalize(id);
  window._missingExportShim = () => {};
  system.moduleRegisters = {};
  system.moduleSources = {};

  const resolveRegisterKey = (file) => {
    if (!file) return system.baseURL;
    try { return new URL(file, system.baseURL).href; } catch (_) { return system.baseURL + file; }
  };

  const _originalRegister = system.register.bind(system);
  system.register = (name, deps, def) => {
    let res;
    if (typeof name !== 'string') {
      def = deps;
      deps = name;
      let registerFn = (exports, module) => {
        if (module && !module.id && module.meta && module.meta.url) module.id = module.meta.url;
        let r = def(exports, module);
        if (!r.setters) r.setters = [];
        return r;
      };
      res = _originalRegister(deps, registerFn);
      const key = resolveRegisterKey(system._currentFile);
      if (!system.moduleRegisters[key]) { system.moduleRegisters[key] = [deps, registerFn]; }
    } else {
      let registerFn = (exports, module) => {
        if (module && !module.id && module.meta && module.meta.url) module.id = module.meta.url;
        let r = def(exports, module);
        if (!r.setters) r.setters = [];
        return r;
      };
      res = _originalRegister(name, deps, registerFn);
      const key = resolveRegisterKey(system._currentFile || name);
      if (!system.moduleRegisters[key]) { system.moduleRegisters[key] = [deps, registerFn]; }
    }
    return res;
  };

  const _origInstantiate = system.instantiate ? system.instantiate.bind(system) : null;
  if (_origInstantiate) {
    system.instantiate = function (url, firstParentUrl) {
      if (this.skipInstantiation && this.moduleRegisters?.[url]) {
        return Promise.resolve(this.moduleRegisters[url]);
      }
      return _origInstantiate(url, firstParentUrl);
    };
  }

  const _origResolve = system.resolve ? system.resolve.bind(system) : null;
  if (_origResolve) {
    system.resolve = function (id, parentUrl) {
      const isBare = !id.startsWith('.') && !id.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(id);
      if (isBare && this.has?.(id)) {
        return id;
      }
      try {
        return _origResolve(id, parentUrl || this.baseURL);
      } catch (err) {
        if (isBare) {
          return resolveRegisterKey(id);
        }
        throw err;
      }
    };
  }

  system.config = (cfg) => {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.baseURL) {
      try {
        const resolved = new URL(cfg.baseURL, defaultBase).href;
        system.baseURL = resolved.endsWith('/') ? resolved : resolved + '/';
      } catch (_) {
        system.baseURL = cfg.baseURL.endsWith('/') ? cfg.baseURL : cfg.baseURL + '/';
      }
    }
    if (cfg.meta) {
      for (const rawKey in cfg.meta) {
        if (!Object.prototype.hasOwnProperty.call(cfg.meta, rawKey)) continue;
        const key = (rawKey.startsWith('./') || rawKey.startsWith('../'))
          ? resolveRegisterKey(rawKey)
          : rawKey;
        system.meta[key] = Object.assign({}, system.meta[key] || {}, cfg.meta[rawKey]);
      }
    }
    if ('transpiler' in cfg) system.transpiler = cfg.transpiler;
    if ('trace' in cfg) system.trace = !!cfg.trace;
  };

  if (system.set && system.newModule) {
    system.set('stub-transpiler', system.newModule({
      translate: (load) => load.source
    }));
  }

  system.config({ transpiler: 'stub-transpiler' });
  system.get('@lively-env').loadedModules = lively.FreezerRuntime.registry;
  system.trace = false;
}

/**
 * Generates the html file that will serve as the index.html for loading the
 * frozen morph. Note that this convenience method only works when we freeze
 * instantiated morphs, it does not yet work when we bundle a library that
 * auto executes.
 * @param { Morph } part - The morph that is supposed to be frozen.
 * @returns { string } The html code of the index.html.
 */
export async function generateLoadHtmlForEntry (htmlConfig, importMap, resolver, modules, isResurrectionBuild, entryFileName) {
  const templateUrl = resolver.ensureFileFormat(resolver.decanonicalizeFileName('lively.freezer/src/util/load-template.html'));
  const entryPoint = entryFileName || modules.find(snippet => snippet.isEntry).fileName;
  const loadCode = `
    window.frozenPart = {
      renderFrozenPart: (domNode, baseURL) => {
        if (baseURL) System.config( { baseURL });
        if (!baseURL) baseURL = './';
        if (window.livelyNative) {
          System.set('@lively-native-files', System.newModule({
            fetch: load => livelyNative.fileExtension().then(({ resourceClass }) => new resourceClass(load.address).read())
          }));
          System.config({ meta: {
            [new URL('./', document.location.href).href + '*.js']: { loader: false, scriptLoad: true },
            [new URL('livelyClassesRuntime.js', document.location.href).href]: { loader: '@lively-native-files', scriptLoad: false }
          } });
        }

        System.config({
          meta: {
           ${
            modules.map(snippet =>
              `[baseURL + '${snippet.fileName}']: {format: "system", nonce: "lively" }`
            ).join(',\n') // makes sure that compressed modules are still recognized as such
            }
          }
        });
        ${isResurrectionBuild ? 'window.BootstrapSystem = System;' : ''}
        System.trace = ${isResurrectionBuild ? 'true' : 'false'};
        System.import("./${entryPoint}").then(m => { m.renderFrozenPart(domNode); });
      }
    }
  `;
  const title = htmlConfig.title || 'lively.next app';
  let head = htmlConfig.head || '';
  const load = htmlConfig.load || '';
  const crawler = htmlConfig.crawler || '';
  if (importMap) head += importMap;
  head += '<script>' + loadCode + '</script>';

  const templateStore = new TemplateStore(
    {
      __TITLE_TAG__: title,
      __HEAD_HTML__: head,
      __LOADING_HTML__: load,
      __CRAWLER_HTML__: crawler
    },
    { get: ref => resource(ref.url).read() },
    { tokenPattern: /(__TITLE_TAG__|__HEAD_HTML__|__LOADING_HTML__|__CRAWLER_HTML__)/g }
  );
  return templateStore.get(templateUrl);
}

export async function generateLoadHtml (htmlConfig, importMap, resolver, modules, isResurrectionBuild) {
  return generateLoadHtmlForEntry(htmlConfig, importMap, resolver, modules, isResurrectionBuild, null);
}

/**
 * Handles the writing of all the files of a finished frozen bundle.
 */
export async function writeFiles (frozen, li, { dir }) {
  let currentFile = '';
  dir.onProgress = (evt) => {
    const p = evt.loaded / evt.total;
    li.progress = p;
    li.status = 'Writing file ' + currentFile + ' ' + (100 * p).toFixed() + '%';
  };

  const sink = new ProgressFilter(
    new StoreWriteSink(dir, null, { ensureParents: true }),
    {
      total: frozen.output.length,
      onProgress: ({ entries, total }) => {
        if (total) li.progress = entries / total;
      }
    }
  );
  for (const file of frozen.output) {
    currentFile = file.fileName;
    const handle = dir.join(file.fileName);
    if (await handle.exists()) await handle.remove();
    await sink.writeEntry(file.fileName, file.code || file.source);
  }
  await sink.close();

  li.remove();
  const { StatusMessageConfirm } = await System.import('lively.halos/components/messages.cp.js');
  $world.setStatusMessage(['Published. Click ', null, 'here', {
    textDecoration: 'underline',
    fontWeight: 'bold',
    doit: { code: `window.open("${dir.join('index.html').url}")` }
  }, ' to view.'], StatusMessageConfirm, false);
}
