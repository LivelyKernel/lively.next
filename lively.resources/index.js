/* global System,babel */
export { default as Resource } from './src/resource.js';
export { Reference } from './src/reference.js';
export { AbstractStore, PassThroughStore, MountStore, rootMountStore, mount, unmount, storeFor } from './src/store.js';
export { MemoryStore, VirtualStore, BrowserStorageStore, OptionalLocalStorageStore, IndexedDBStore } from './src/stores.js';
export {
  PathMappingStore, PrefixStore, ShardStore, ChrootGuardStore, AliasStore, HierarchicalStore,
  CachingStore, InFlightCoalescingStore, SerializedQueueStore, ConcurrencyLimitStore,
  FallbackStore, OverlayStore, ReadOnlyStore, DefaultValueStore, EmptyOnMissingStore,
  RetryStore, ProxyStore, HeaderStore, AutoMkdirStore, AtomicStagingStore,
  TemplateStore, PatchingStore, CodecStore, JsonStore, NotifyingStore, RPCActionStore
} from './src/combinators.js';
export {
  WRITE_ON_STREAM, WriteStream, FilterStream, StringSink, BufferSink, ObjectCollectorSink,
  NodeWritableSink, ResourceByteSink, StoreWriteSink, JsonWriteStream, ProgressFilter,
  encodeUTF8, decodeUTF8, sha1Hex, streamTo
} from './src/streams.js';
export { HttpWebDAVStore, defaultHttpStore } from './src/http-resource.js';
export { FileStore, defaultFileStore } from './src/fs-resource.js';

import { unregisterExtension, registerExtension, parseQuery, stringifyQuery, extensions, createFiles, resource } from './src/helpers.js';
import { resourceExtension as httpResourceExtension } from './src/http-resource.js';
import { resourceExtension as fileResourceExtension } from './src/fs-resource.js';
import { resourceExtension as localResourceExtension } from './src/local-resource.js';
import { resourceExtension as esmResourceExtension } from './src/esm-resource.js';
import { ObjectCollectorSink, streamTo } from './src/streams.js';
import { waitFor } from 'lively.lang/promise.js';

registerExtension(localResourceExtension);
registerExtension(httpResourceExtension);
registerExtension(fileResourceExtension);
registerExtension(esmResourceExtension);

export async function createFileSpec (baseDir, depth = 'infinity', opts) {
  const dir = resource(baseDir).asDirectory();
  if (depth === 'infinity' || depth === Infinity) return (await streamTo(dir, new ObjectCollectorSink())) || {};
  const spec = {};
  for (const file of await dir.dirList(depth, opts)) {
    const parts = file.asFile().relativePathFrom(dir).split('/');
    let parentDir = spec;
    for (const part of parts.slice(0, -1)) parentDir = (parentDir[part] ||= {});
    parentDir[parts[parts.length - 1]] = file.isDirectory() ? {} : await file.read();
  }
  return spec;
}

export async function importModuleViaNative (url) {
  const { newUUID } = await System.import('lively.lang/string.js');
  const parentNode = document.head;
  const evalId = newUUID();
  const script = document.createElementNS(parentNode.namespaceURI, 'script');
  script.setAttribute('type', 'module');
  parentNode.appendChild(script);
  script.innerText = `import * as m from '${url}'; window['${evalId}'] = m;`;
  script.setAttributeNS(null, 'async', true);
  const mod = await waitFor(30 * 1000, () => window[evalId]);
  delete window[evalId];
  script.remove();
  return mod;
}

export function loadViaScript (url) {
  const parentNode = document.head;
  const xmlNamespace = parentNode.namespaceURI;
  const SVGNamespace = 'http://www.w3.org/2000/svg';
  const XLINKNamespace = 'http://www.w3.org/1999/xlink';
  return new Promise((resolve, reject) => {
    const script = document.createElementNS(xmlNamespace, 'script');
    script.setAttribute('type', 'text/ecmascript');
    parentNode.appendChild(script);
    script.setAttributeNS(null, 'id', url);
    script.namespaceURI === SVGNamespace
      ? script.setAttributeNS(XLINKNamespace, 'href', url)
      : script.setAttribute('src', url);
    script.onload = resolve;
    script.onerror = reject;
    script.setAttributeNS(null, 'async', true);
  });
}

export async function ensureFetch () {
  return Promise.resolve();
}

export { registerExtension, unregisterExtension, parseQuery, stringifyQuery, extensions, createFiles, resource };
