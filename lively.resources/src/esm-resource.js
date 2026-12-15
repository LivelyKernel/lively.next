/* global System, process, lively */
import { normalizeEsmCachePath } from './esm-cache-path.js';
import Resource from './resource.js';
import Reference from './reference.js';
import { AbstractStore, rootMountStore } from './store.js';
import {
  AutoMkdirStore,
  CachingStore,
  FallbackStore,
  InFlightCoalescingStore,
  PatchingStore,
  PathMappingStore,
  ReadOnlyStore
} from './combinators.js';
import { string } from 'lively.lang';

export function adaptEsmShExportsForJspmInterop (source, url) {
  if (!url.startsWith('esm://esm.sh/')) return source;

  source = source.replace(
    /(\b[$A-Z_a-z][$\w]*)=([$A-Z_a-z][$\w]*)=>Object\.assign\(\{__esModule:true\},\2\)/g,
    '$1=$2=>Object.create($2,{__esModule:{value:true}})'
  );

  return source.replace(
    /export\s*\*\s*from\s*["']([^"']+)["'];?\s*export\s*\{\s*default\s*\}\s*from\s*["']\1["'];?/,
    `import * as __livelyEsmShModule from "$1";
export * from "$1";
const __livelyEsmShDefault = __livelyEsmShModule.default;
if (__livelyEsmShModule.__esModule && __livelyEsmShDefault &&
    (typeof __livelyEsmShDefault === "object" || typeof __livelyEsmShDefault === "function")) {
  for (const __livelyEsmShKey of Object.keys(__livelyEsmShModule)) {
    if (!(__livelyEsmShKey in __livelyEsmShDefault)) {
      Object.defineProperty(__livelyEsmShDefault, __livelyEsmShKey, {
        enumerable: true,
        get: () => __livelyEsmShModule[__livelyEsmShKey]
      });
    }
  }
  if (!("default" in __livelyEsmShDefault)) {
    Object.defineProperty(__livelyEsmShDefault, "default", {
      enumerable: true,
      value: __livelyEsmShDefault
    });
  }
}
export { __livelyEsmShDefault as default };`
  );
}

class MemoryEsmStore extends AbstractStore {
  _shortName (ref) {
    return 'esm_cache/' + normalizeEsmCachePath(Reference.from(ref).url).join('/');
  }

  async exists (ref) {
    return typeof lively !== 'undefined' && Boolean(lively.memory_esm?.has(this._shortName(ref)));
  }

  async get (ref) {
    const hit = typeof lively !== 'undefined' ? lively.memory_esm?.get(this._shortName(ref)) : null;
    if (!hit) return undefined;
    return typeof hit === 'string' ? hit : await hit.blob.text();
  }
}

export function createEsmStore ({ getBaseURL, backingStore = rootMountStore } = {}) {
  const memoryStore = new MemoryEsmStore();

  const cachePathFor = ref => {
    const base = getBaseURL();
    const rel = 'esm_cache/' + normalizeEsmCachePath(ref.url).join('/');
    return base ? Reference.from(string.joinPath(base, '/' + rel)) : null;
  };

  const cdnOriginStore = new PathMappingStore(
    ref => {
      const match = ref.url.match(/^esm:\/\/([^\/]*)\/(.*)$/);
      return match ? `https://${match[1]}/${match[2]}` : ref.url;
    },
    backingStore
  );

  const diskCacheStore = new PathMappingStore(
    ref => cachePathFor(ref) || ref,
    new InFlightCoalescingStore(new AutoMkdirStore(backingStore))
  );

  const cachedOrigin = new CachingStore(diskCacheStore, cdnOriginStore, {
    writeThrough: false
  });

  // Override CachingStore.exists to check cache first without hitting CDN unless needed
  const layered = new FallbackStore([memoryStore, cachedOrigin]);
  return new ReadOnlyStore(
    new PatchingStore(
      (source, ref) => adaptEsmShExportsForJspmInterop(source, ref.url),
      new InFlightCoalescingStore(layered)
    )
  );
}

const defaultEsmBaseURL = () => {
  if (typeof System !== 'undefined' && System?.baseURL) return System.baseURL;
  if (typeof window === 'undefined' && typeof process !== 'undefined' && process?.env.lv_next_dir) {
    return 'file://' + process.env.lv_next_dir;
  }
  return null;
};

const sharedEsmStore = createEsmStore({ getBaseURL: defaultEsmBaseURL });

export class ESMResource extends Resource {
  static normalize (esmUrl) { return normalizeEsmCachePath(esmUrl); }

  constructor (url, opts = {}) {
    super(url, opts);
    this._customBaseURL = null;
  }

  get isESMResource () { return true; }

  getEsmURL () {
    const domain = this.url.match(/esm:\/\/([^\/]*)\//)?.[1];
    return `https://${domain}/`;
  }

  getBaseURL () {
    return this._customBaseURL || defaultEsmBaseURL();
  }

  _activeStore () {
    if (this.getBaseURL === ESMResource.prototype.getBaseURL && !this._customBaseURL) return sharedEsmStore;
    return createEsmStore({ getBaseURL: () => this.getBaseURL() });
  }

  async write () { console.error('Not supported by resource type.'); }
  async mkdir () { console.error('Not supported by resource type.'); }
  async remove () { console.error('Not supported by resource type.'); }
}

export const resourceExtension = {
  name: 'ecma-script-module-resource',
  matches: (url) => url.startsWith('esm://'),
  resourceClass: ESMResource
};
