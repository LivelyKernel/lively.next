import { rootMountStore } from './store.js';
import { StoreWriteSink } from './streams.js';
export {
  ensurePlatformIndependentCharacters,
  applyExclude,
  parseQuery,
  stringifyQuery,
  withRelativePartsResolved,
  relativePathBetween,
  join,
  parent,
  parents,
  windowsURLPrefixRe,
  windowsPathPrefixRe,
  windowsRootPathRe
} from './reference.js';

export var extensions = extensions || [];

export function resource (url, opts) {
  if (!url) throw new Error('lively.resource resource constructor: expects url but got ' + url);
  if (url.isResource) return url;
  url = String(url);
  if (opts?.store && !opts.isResource) {
    return opts.store.at(url, opts);
  }
  const entry = rootMountStore?.resolveEntry(url);
  if (entry) {
    if (entry.resourceClass) return new entry.resourceClass(url, opts);
    if (entry.store) return entry.store.at(url, opts);
  }
  for (let i = 0; i < extensions.length; i++) {
    if (extensions[i].matches(url)) { return new extensions[i].resourceClass(url, opts); }
  }
  throw new Error(`Cannot find resource type for url ${url}`);
}

export async function createFiles (baseDir, fileSpec, opts) {
  // Materializes a nested fileSpec POJO into any Resource or Store via PWS StoreWriteSink.
  const base = resource(baseDir, opts).asDirectory();
  const sink = new StoreWriteSink(base, null, { ensureParents: false });
  await sink.writeTree(fileSpec);
  await sink.close();
  return base;
}

export function registerExtension (extension) {
  const { name, matches, resourceClass, store, priority = 0, prefix } = extension;
  extensions = extensions.filter(ea => ea.name !== name).concat(extension);
  rootMountStore?.mount(prefix || matches, store || null, { name, priority, resourceClass });
}

export function unregisterExtension (extension) {
  const name = typeof extension === 'string' ? extension : extension.name;
  extensions = extensions.filter(ea => ea.name !== name);
  rootMountStore?.unmount(name);
}
