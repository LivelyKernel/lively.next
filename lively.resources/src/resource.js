import { resource } from './helpers.js';
import Reference, { WRITE_ON_STREAM } from './reference.js';
import { bindResourceClass, rootMountStore } from './store.js';
import { ResourceByteSink } from './streams.js';
import { parallel } from 'lively.lang/promise.js';
import { notYetImplemented } from 'lively.lang/function.js';

const nyi = (obj, name) => notYetImplemented(`${name} for ${obj.constructor.name} not yet implemented`);

export default class Resource extends Reference {
  static fromProps (props = {}) { return new this(props.url).assignProperties(props); }

  constructor (url, opts = {}) {
    if (!url) throw new Error('Cannot create resource without url');
    super(Reference.from(url).url);
    this.store = opts?.store || null;
    this.binary = Boolean(opts?.binary);
    this.signal = opts?.signal;
    this.timeout = opts?.timeout;
  }

  get isResource () { return true; }
  get canDealWithJSON () { return false; }
  get ref () { return Reference.from(this.url); }
  withURL (url) { return this.newResource(url); }

  equals (other) {
    return Boolean(other && this.constructor === other.constructor && super.equals(other));
  }

  newResource (url) {
    if (this.store && this.constructor === Resource) {
      return this.store.at(url, { binary: this.binary, signal: this.signal, timeout: this.timeout });
    }
    return resource(url, this);
  }

  via (...combinators) {
    const baseStore = this._activeStore() || rootMountStore.resolve(this.url);
    return baseStore.via(...combinators).at(this.ref, { binary: this.binary, signal: this.signal, timeout: this.timeout });
  }

  assignProperties (props) {
    if (!props) return this;
    for (const name in props) {
      if (name === 'url') continue;
      this[name === 'isLink' || name === 'isDirectory' ? '_' + name : name] = props[name];
    }
    return this;
  }

  async ensureExistance (optionalContent) {
    if (await this.exists()) return this;
    const p = this.parent();
    if (p) await p.ensureExistance();
    if (this.isFile()) await this.write(optionalContent || '');
    else await this.mkdir();
    return this;
  }

  async copyTo (otherResource, ensureParent = true) {
    if (this.isFile()) {
      const toFile = otherResource.isFile() ? otherResource : otherResource.join(this.name());
      if (ensureParent) await toFile.parent().ensureExistance();
      const ws = toFile.writeStream();
      await this.streamTo(ws);
      await ws.close();
    } else {
      if (!otherResource.isDirectory()) throw new Error('Cannot copy a directory to a file!');
      const fromResources = await this.dirList('infinity');
      const toResources = fromResources.map(ea => otherResource.join(ea.relativePathFrom(this)));
      await otherResource.ensureExistance();
      for (let i = 0; i < fromResources.length; i++) {
        if (fromResources[i].isDirectory()) await toResources[i].ensureExistance();
      }
      await parallel(
        fromResources.map((ea, i) => () => ea.isFile() ? ea.copyTo(toResources[i], false) : Promise.resolve()),
        4
      );
    }
    return this;
  }

  async rename (otherResource) {
    await this.copyTo(otherResource);
    await this.remove();
    return otherResource;
  }

  beBinary (bool = true) { return this.setBinary(bool === undefined ? true : bool); }
  setBinary (bool) { this.binary = bool; return this; }
  _activeStore () { return this.store; }
  _storeOpts (extra = {}) { return { binary: this.binary, signal: this.signal, timeout: this.timeout, ...extra }; }

  writeStream (opts = {}) {
    const s = this._activeStore();
    return s ? s.writeStreamAt(this.ref, this._storeOpts(opts)) : new ResourceByteSink(this, this.ref, this._storeOpts(opts));
  }

  async streamTo (writeStream, opts = {}) {
    const s = this._activeStore();
    if (s) return s.streamTo(this.ref, writeStream, this._storeOpts(opts));
    if (this.isFile()) return writeStream.writeObject(await this.read());
    const entries = await this.dirList('infinity', opts);
    await writeStream.beginMap();
    for (const entry of entries) {
      const rel = entry.asFile().relativePathFrom(this);
      await writeStream.writeEntry(entry.isDirectory() ? rel + '/' : rel, entry.isDirectory() ? {} : await entry.read());
    }
    await writeStream.endMap();
  }

  writeOnStream (stream) { return this.streamTo(stream); }

  async read (opts) {
    const s = this._activeStore();
    return s ? s.get(this.ref, this._storeOpts(opts)) : nyi(this, 'read');
  }

  async write (content, opts) {
    const s = this._activeStore();
    if (!s) return nyi(this, 'write');
    await s.put(this.ref, content, this._storeOpts(opts));
    return this;
  }

  async post (body, opts) {
    const s = this._activeStore();
    return s ? s.merge(this.ref, body, this._storeOpts(opts)) : nyi(this, 'post');
  }

  async mkdir (opts) {
    const s = this._activeStore();
    if (!s) return nyi(this, 'mkdir');
    await s.mkdir(this.ref, this._storeOpts(opts));
    return this;
  }

  async exists (opts) {
    const s = this._activeStore();
    return s ? s.exists(this.ref, this._storeOpts(opts)) : nyi(this, 'exists');
  }

  async remove (opts) {
    const s = this._activeStore();
    if (!s) return nyi(this, 'remove');
    await s.delete(this.ref, this._storeOpts(opts));
    return this;
  }

  async dirList (depth = 1, opts = {}) {
    const s = this._activeStore();
    if (!s) return nyi(this, 'dirList');
    const list = await s.dirList(this.ref, depth, this._storeOpts(opts));
    return list.map(item => item.isResource ? item : this.newResource(item.url));
  }

  async readProperties (opts) {
    const s = this._activeStore();
    if (!s) return nyi(this, 'readProperties');
    return this.assignProperties(await s.stat(this.ref, this._storeOpts(opts)));
  }

  writeJson (obj, pretty = false) { return this.write(pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj)); }
  async readJson () { return JSON.parse(await this.read()); }

  __serialize__ () {
    return { __expr__: `var r = null; try { r = resource("${this.url}");} catch (err) {}; r`, bindings: { 'lively.resources': ['resource'] } };
  }
}

Resource.prototype[WRITE_ON_STREAM] = Resource.prototype.writeOnStream;
bindResourceClass(Resource);
