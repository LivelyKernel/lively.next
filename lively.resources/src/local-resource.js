import Resource from './resource.js';
import { createFiles, ensurePlatformIndependentCharacters } from './helpers.js';
import { MemoryStore } from './stores.js';
import { HierarchicalStore } from './combinators.js';

const slashRe = /\//g;
let _hosts;
_hosts = _hosts || {};

class PlainObjectKVStore extends MemoryStore {
  constructor (filespec = {}) { super(); this._filespec = filespec; }
  keys () { return Object.keys(this._filespec); }
  async get (ref) { return this._filespec[this._key(ref)]; }
  async put (ref, value) { this._filespec[this._key(ref)] = value; return value; }
  async delete (ref) { delete this._filespec[this._key(ref)]; }
  async exists (ref) { return this._key(ref) in this._filespec; }
  clear () { this._filespec = {}; }
}

export class LocalResourceInMemoryBackend {
  static get hosts () { return _hosts; }
  static removeHost (name) { delete this.hosts[name]; }
  static named (name) { if (!name) name = 'default'; return this.hosts[name] || (this.hosts[name] = new this(name)); }

  static ensure (filespec, options = {}) {
    const host = this.named(options.host);
    return Promise.resolve()
      .then(() => filespec ? createFiles(`local://${host.name}`, filespec) : null)
      .then(() => this);
  }

  constructor (name, filespec = {}) {
    if (!name || typeof name !== 'string') throw new Error('LocalResourceInMemoryBackend needs name!');
    this.name = name;
    this._kv = new PlainObjectKVStore(filespec);
    this.store = new HierarchicalStore(this._kv);
  }

  get filespec () { return this._kv._filespec; }
  set filespec (val) { this._kv._filespec = val; }
  get (path) { return this.filespec[path]; }
  set (path, spec) { this.filespec[path] = spec; }

  write (path, content) {
    const spec = this.filespec[path] || (this.filespec[path] = { created: new Date() });
    Object.assign(spec, { content, isDirectory: false, lastModified: new Date() });
  }

  read (path) { return this.filespec[path]?.content || ''; }

  mkdir (path) {
    const spec = this.filespec[path] || (this.filespec[path] = { created: new Date() });
    if (spec.isDirectory) return;
    delete spec.content;
    Object.assign(spec, { isDirectory: true, lastModified: new Date() });
  }

  partialFilespec (path = '/', depth = Infinity) {
    const result = {};
    for (const [childPath, val] of Object.entries(this.filespec)) {
      if (!childPath.startsWith(path) || path === childPath) continue;
      const trailing = childPath.slice(path.length);
      if ((trailing.includes('/') ? trailing.match(slashRe).length + 1 : 1) <= depth) result[childPath] = val;
    }
    return result;
  }
}

export default class LocalResource extends Resource {
  get localBackend () { return LocalResourceInMemoryBackend.named(this.host()); }
  _activeStore () { return this.localBackend.store; }

  write (content) {
    if (this.isDirectory()) throw new Error(`Cannot write into a directory! (${this.url})`);
    if (this.localBackend.get(this.path())?.isDirectory) {
      throw new Error(`${this.url} already exists and is a directory (cannot write into it!)`);
    }
    this.localBackend.write(this.path(), ensurePlatformIndependentCharacters(content));
    return Promise.resolve(this);
  }
}

export var resourceExtension = {
  name: 'local-resource',
  matches: (url) => url.startsWith('local:'),
  resourceClass: LocalResource
};
