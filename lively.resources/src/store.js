import { parallel } from 'lively.lang/promise.js';
import { notYetImplemented } from 'lively.lang/function.js';
import Reference, { applyExclude, WRITE_ON_STREAM } from './reference.js';
import { ResourceByteSink } from './streams.js';

const nyi = (obj, name) => notYetImplemented(`${name} for ${obj.constructor.name} not yet implemented`);
let _ResourceClass = null;

export function bindResourceClass (ResourceClass) { _ResourceClass = ResourceClass; }

export function checkAborted (opts) {
  const signal = opts?.signal;
  if (!signal?.aborted) return;
  const reason = signal.reason || new DOMException('Request aborted', 'AbortError');
  const err = new Error(String(reason?.message || reason));
  err.name = reason?.name || 'AbortError';
  err.cause = reason;
  throw err;
}

export class AbstractStore {
  get isStore () { return true; }

  at (refOrUrl, opts = {}) {
    if (!_ResourceClass) throw new Error('Resource class not bound to AbstractStore');
    return new _ResourceClass(Reference.from(refOrUrl).url, { ...opts, store: this });
  }

  via (...combinators) { return combinators.reduce((acc, fn) => fn(acc), this); }
  pipe (...combinators) { return this.via(...combinators); }

  async get () { nyi(this, 'get'); }
  async put () { nyi(this, 'put'); }
  async merge () { nyi(this, 'merge'); }
  async delete () { nyi(this, 'delete'); }
  async exists () { nyi(this, 'exists'); }
  async stat () { nyi(this, 'stat'); }
  async mkdir () { nyi(this, 'mkdir'); }
  async children () { nyi(this, 'children'); }

  async dirList (ref, depth = 1, opts = {}) {
    const r = Reference.from(ref);
    if (typeof depth !== 'number' && depth !== 'infinity' && depth !== Infinity) {
      throw new Error(`dirList – invalid depth argument: ${depth}`);
    }
    const { exclude, concurrency = 8 } = opts;
    if (depth <= 0) depth = 1;
    let direct = await this.children(r.asDirectory(), opts);
    if (exclude) direct = applyExclude(exclude, direct);
    if (depth === 1) return direct;
    const nextDepth = depth === 'infinity' || depth === Infinity ? 'infinity' : depth - 1;
    const subDirs = direct.filter(ea => ea.isDirectory());
    if (!subDirs.length) return direct;
    const nested = await parallel(subDirs.map(col => () => this.dirList(col, nextDepth, opts)), concurrency);
    return nested.reduce((all, ea) => all.concat(ea), direct);
  }

  async ensureExistance (ref, optionalContent, opts = {}) {
    const r = Reference.from(ref);
    if (await this.exists(r, opts)) return r;
    const p = r.parent();
    if (p) await this.ensureExistance(p, undefined, opts);
    if (r.isFile()) await this.put(r, optionalContent || '', opts);
    else await this.mkdir(r, opts);
    return r;
  }

  writeStreamAt (ref, opts = {}) { return new ResourceByteSink(this, Reference.from(ref), opts); }

  async streamTo (ref, writeStream, opts = {}) {
    const r = Reference.from(ref);
    if (r.isFile()) return writeStream.writeObject(await this.get(r, opts));
    const entries = await this.dirList(r, 'infinity', opts);
    await writeStream.beginMap();
    for (const entry of entries) {
      const er = Reference.from(entry);
      const rel = er.relativePathFrom(r);
      await writeStream.writeEntry(er.isDirectory() ? (rel.endsWith('/') ? rel : rel + '/') : rel, er.isDirectory() ? {} : await this.get(er, opts));
    }
    await writeStream.endMap();
  }

  async copyTo (fromRef, targetStore, toRef, { ensureParent = true, concurrency = 4, ...opts } = {}) {
    const src = Reference.from(fromRef);
    const dst = Reference.from(toRef);
    const dstStore = targetStore || this;
    if (src.isFile()) {
      const toFile = dst.isFile() ? dst : dst.join(src.name());
      if (ensureParent && toFile.parent()) await dstStore.ensureExistance(toFile.parent(), undefined, opts);
      const ws = dstStore.writeStreamAt(toFile, opts);
      await this.streamTo(src, ws, opts);
      await ws.close();
      return src;
    }
    if (!dst.isDirectory()) throw new Error('Cannot copy a directory to a file!');
    const entries = await this.dirList(src, 'infinity', opts);
    await dstStore.ensureExistance(dst, undefined, opts);
    for (const dir of entries.filter(ea => ea.isDirectory())) {
      await dstStore.ensureExistance(dst.join(Reference.from(dir).relativePathFrom(src)).asDirectory(), undefined, opts);
    }
    await parallel(
      entries.filter(ea => ea.isFile()).map(file => () => {
        const fr = Reference.from(file);
        return this.copyTo(fr, dstStore, dst.join(fr.relativePathFrom(src)), { ...opts, ensureParent: false });
      }),
      concurrency
    );
    return src;
  }

  async rename (fromRef, targetStore, toRef, opts = {}) {
    const src = Reference.from(fromRef);
    const dst = Reference.from(toRef);
    await this.copyTo(src, targetStore || this, dst, opts);
    await this.delete(src, opts);
    return dst;
  }

  writeOnStream (stream) { return this.streamTo(Reference.from('store:///'), stream); }
}

AbstractStore.prototype[WRITE_ON_STREAM] = AbstractStore.prototype.writeOnStream;

export class PassThroughStore extends AbstractStore {
  constructor (source) { super(); this.source = source; }
  get (ref, opts) { return this.source.get(Reference.from(ref), opts); }
  put (ref, value, opts) { return this.source.put(Reference.from(ref), value, opts); }
  merge (ref, patch, opts) { return this.source.merge(Reference.from(ref), patch, opts); }
  delete (ref, opts) { return this.source.delete(Reference.from(ref), opts); }
  exists (ref, opts) { return this.source.exists(Reference.from(ref), opts); }
  stat (ref, opts) { return this.source.stat(Reference.from(ref), opts); }
  mkdir (ref, opts) { return this.source.mkdir(Reference.from(ref), opts); }
  children (ref, opts) { return this.source.children(Reference.from(ref), opts); }
  getSync (ref, opts) { return this.source.getSync(Reference.from(ref), opts); }
  putSync (ref, value, opts) { return this.source.putSync(Reference.from(ref), value, opts); }
  deleteSync (ref, opts) { return this.source.deleteSync(Reference.from(ref), opts); }
}

export class MountStore extends AbstractStore {
  constructor () { super(); this._mounts = []; }

  mount (prefixOrMatcher, store, { name = null, priority = 0, resourceClass = null } = {}) {
    const isPrefix = typeof prefixOrMatcher === 'string';
    const id = name || (isPrefix ? prefixOrMatcher : `mount-${this._mounts.length}`);
    const matcher = isPrefix ? url => url.startsWith(prefixOrMatcher) : prefixOrMatcher;
    this.unmount(id);
    this._mounts.push({ name: id, prefix: isPrefix ? prefixOrMatcher : null, specificity: isPrefix ? prefixOrMatcher.length : 0, priority, matcher, store, resourceClass });
    this._mounts.sort((a, b) => (b.priority - a.priority) || (b.specificity - a.specificity));
    return this;
  }

  unmount (nameOrPrefix) {
    this._mounts = this._mounts.filter(m => m.name !== nameOrPrefix && m.prefix !== nameOrPrefix);
    return this;
  }

  resolveEntry (refOrUrl) {
    const url = typeof refOrUrl === 'string' ? refOrUrl : Reference.from(refOrUrl).url;
    return this._mounts.find(m => m.matcher(url)) || null;
  }

  resolve (refOrUrl) {
    const entry = this.resolveEntry(refOrUrl);
    if (!entry) throw new Error(`No store mounted for ${typeof refOrUrl === 'string' ? refOrUrl : refOrUrl.url}`);
    if (entry.store) return entry.store;
    if (entry.resourceClass) {
      const res = new entry.resourceClass(typeof refOrUrl === 'string' ? refOrUrl : refOrUrl.url);
      if (res.store) return res.store;
      return {
        get: (r, o) => new entry.resourceClass(r.url, o).read(),
        put: (r, v, o) => new entry.resourceClass(r.url, o).write(v),
        merge: (r, p, o) => new entry.resourceClass(r.url, o).post(p),
        delete: (r, o) => new entry.resourceClass(r.url, o).remove(),
        exists: (r, o) => new entry.resourceClass(r.url, o).exists(),
        stat: (r, o) => new entry.resourceClass(r.url, o).readProperties(),
        mkdir: (r, o) => new entry.resourceClass(r.url, o).mkdir(),
        children: (r, o) => new entry.resourceClass(r.url, o).dirList(1, o)
      };
    }
    throw new Error(`Mount entry "${entry.name}" has neither store nor resourceClass`);
  }

  get (ref, opts) { return this.resolve(ref).get(Reference.from(ref), opts); }
  put (ref, val, opts) { return this.resolve(ref).put(Reference.from(ref), val, opts); }
  merge (ref, patch, opts) { return this.resolve(ref).merge(Reference.from(ref), patch, opts); }
  delete (ref, opts) { return this.resolve(ref).delete(Reference.from(ref), opts); }
  exists (ref, opts) { return this.resolve(ref).exists(Reference.from(ref), opts); }
  stat (ref, opts) { return this.resolve(ref).stat(Reference.from(ref), opts); }
  mkdir (ref, opts) { return this.resolve(ref).mkdir(Reference.from(ref), opts); }
  children (ref, opts) { return this.resolve(ref).children(Reference.from(ref), opts); }
}

export var rootMountStore = rootMountStore || new MountStore();
export function mount (prefixOrMatcher, store, opts) { return rootMountStore.mount(prefixOrMatcher, store, opts); }
export function unmount (nameOrPrefix) { return rootMountStore.unmount(nameOrPrefix); }
export function storeFor (refOrUrl) { return rootMountStore.resolve(refOrUrl); }
