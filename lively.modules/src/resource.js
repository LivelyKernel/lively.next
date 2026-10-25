/* global System, $world, document */
import {
  resource,
  Resource,
  Reference,
  AbstractStore,
  FallbackStore,
  registerExtension
} from 'lively.resources';
import { ESMResource } from 'lively.resources/src/esm-resource.js';
import {
  install as installHook,
  remove as removeHook,
  isInstalled as isHookInstalled
} from './hooks.js';
import _fetch from 'node-fetch';

let fetch;
function isNodeRuntime (System) {
  try {
    const env = System?.get?.('@system-env');
    if (env) return !!env.node && !env.browser && !env.nw;
  } catch (_) {}
  return typeof window === 'undefined' &&
    typeof process !== 'undefined' &&
    !!process.versions?.node;
}

if (typeof System !== 'undefined' && isNodeRuntime(System)) {
  fetch = (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null) ||
    (typeof _fetch === 'function' ? _fetch : null) ||
    System._nodeRequire?.('node-fetch')?.default ||
    System._nodeRequire?.('node-fetch');
}

export async function fetchResource (proceed, load) {
  const System = this;
  // Pass through raw URL strings (SystemJS 6 native fetch signature)
  if (typeof load === 'string') return proceed(load);
  const isCjs = !!(load.metadata?.isCjs || System.getMeta?.(load.name)?.isCjs || System.METADATA?.[load.name]?.isCjs);
  const largeModuleSize = 250 * 1000;
  const url = load.name + (isCjs ? '!cjs' : '');
  let res = System.resource(url);
  const useNodeFetch = isNodeRuntime(System) && (res?.isHTTPResource || /^https?:\/\//i.test(url));

  if (useNodeFetch) res = await fetch(url);
  if (!res) return proceed(load);

  // Check source hash map + translation cache in browser
  let jsFileHashMap = System._livelyModulesSourceHashes;
  if (!jsFileHashMap && !isNodeRuntime(System)) {
    const hashUrl = System.resource(System.baseURL).join('__JS_FILE_HASHES__');
    jsFileHashMap = await hashUrl.exists() ? await hashUrl.readJson() : {};
    System._livelyModulesSourceHashes = jsFileHashMap;
  }

  const useCache = System.useModuleTranslationCache;
  const indexdb = System.global.indexedDB;
  const cache = System._livelyModulesTranslationCache;
  if (!isNodeRuntime(System) && useCache && indexdb && cache) {
    const stored = await cache.fetchStoredModuleSource(load.name);
    let normalizedName = load.name.replace(System.baseURL, '/');
    if (normalizedName.startsWith('esm://')) {
      normalizedName = '/esm_cache/' + ESMResource.normalize(normalizedName).join('/');
    }
    if (stored && (jsFileHashMap?.[normalizedName] === Number.parseInt(stored.hash))) {
      load.metadata.instrument = false; // skip instrumentation
      load.metadata.format = 'register';
      if (stored.sourceMap) load.metadata.sourceMap = JSON.parse(stored.sourceMap);
      return stored.source;
    }
  }

  if (res.isResource && res.ext() && res.ext().startsWith('css')) {
    return ''; // ignore css modules
  }

  let result;
  if (res.isResource) {
    const canProxy = System.get('@system-env').browser &&
      typeof res.url === 'string' &&
      res.url.startsWith('http') &&
      typeof document !== 'undefined' &&
      !res.url.startsWith(document.location.origin);
    const reader = canProxy
      ? new FallbackStore([
          { get: () => res.read() },
          { get: () => res.makeProxied(System.baseURL).read() }
        ])
      : { get: () => res.read() };
    result = await reader.get(res.ref || res.url);
  } else {
    result = useNodeFetch ? await res.text() : res;
  }

  if (result.length > largeModuleSize && typeof $world !== 'undefined' && !System._loadingIndicator) {
    System._loadingIndicator = $world.execCommand('open loading indicator', {
      label: 'loading module',
      status: load.name.replace(System.baseURL, '')
    });
    if (System._loadingIndicator) $world.env.forceUpdate();
  }

  return result;
}

const livelyURLRe = /^lively:\/\/([^\/]+)\/(.*)$/;

/** Resolve the Workspace's module suffix while preserving exact morph ids. */
function morphForLivelyId (id) {
  if (typeof $world === 'undefined') return false;
  const morph = $world.getMorphWithId(id);
  if (morph) return morph;
  const morphId = id.replace(/\.cp\.js$/, '');
  return morphId === id ? morph : $world.getMorphWithId(morphId);
}

export class MorphStore extends AbstractStore {
  _morphId (ref) {
    const match = Reference.from(ref).url.match(livelyURLRe);
    return match ? match[2] : '';
  }

  async get (ref) {
    const id = this._morphId(ref);
    const m = morphForLivelyId(id);
    return m ? m.textString : `/*Could not locate ${id}*/`;
  }

  async put (ref, source) {
    const id = this._morphId(ref);
    const m = morphForLivelyId(id);
    if (!m) throw `Could not save morph ${id}`;
    const write = () => { m.textString = source; };
    if (m.withMetaDo) {
      m.withMetaDo({ componentSourceUpdate: true }, () => m.dontRecordChangesWhile(write));
    } else write();
    return source;
  }

  async exists (ref) {
    return morphForLivelyId(this._morphId(ref));
  }

  async delete (ref) {
    if (typeof $world !== 'undefined') morphForLivelyId(this._morphId(ref))?.remove();
    return true;
  }
}

export const defaultMorphStore = new MorphStore();

class LivelyResource extends Resource {
  constructor (url, opts = {}) {
    super(url, { ...opts, store: defaultMorphStore });
  }

  get canDealWithJSON () { return false; }

  get morphId () {
    return defaultMorphStore._morphId(this.ref);
  }

  async remove () {
    return defaultMorphStore.delete(this.ref);
  }
}

function livelyProtocol (proceed, url) {
  if (!livelyURLRe.test(url)) return proceed(url);
  return new LivelyResource(url);
}

export function wrapResource (System) {
  System.resource = resource;
  if (isHookInstalled(System, 'fetch', fetchResource)) { removeHook(System, 'fetch', 'fetchResource'); }
  installHook(System, 'fetch', fetchResource);
  if (isHookInstalled(System, 'resource', 'livelyProtocol')) { removeHook(System, 'resource', 'livelyProtocol'); }
  installHook(System, 'resource', livelyProtocol);
}

export function unwrapResource (System) {
  removeHook(System, 'fetch', 'fetchResource');
  removeHook(System, 'resource', 'livelyProtocol');
  delete System.resource;
}

export const resourceExtension = {
  name: 'lively.modules',
  matches: (url) => url.match(livelyURLRe),
  resourceClass: LivelyResource,
  store: defaultMorphStore
};

registerExtension(resourceExtension);
