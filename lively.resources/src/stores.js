/* global localStorage, sessionStorage, indexedDB */
import Reference from './reference.js';
import { AbstractStore, checkAborted } from './store.js';

export class MemoryStore extends AbstractStore {
  constructor (initial = {}) {
    super();
    this._entries = initial instanceof Map ? new Map(initial) : new Map(Object.entries(initial || {}));
  }

  _key (ref) {
    return typeof ref === 'string' && !ref.includes('://') ? ref : Reference.from(ref).pathWithoutQuery();
  }

  keys () { return Array.from(this._entries.keys()); }
  get entries () { return this._entries; }
  clear () { this._entries.clear(); }

  async get (ref, opts) { checkAborted(opts); return this._entries.get(this._key(ref)); }
  async put (ref, value, opts) { checkAborted(opts); this._entries.set(this._key(ref), value); return value; }
  async merge (ref, patch, opts) {
    checkAborted(opts);
    const k = this._key(ref);
    const prev = this._entries.get(k);
    const next = prev && typeof prev === 'object' && patch && typeof patch === 'object' ? { ...prev, ...patch } : patch;
    this._entries.set(k, next);
    return next;
  }
  async delete (ref, opts) { checkAborted(opts); return this._entries.delete(this._key(ref)); }
  async exists (ref, opts) { checkAborted(opts); return this._entries.has(this._key(ref)); }
  async stat (ref, opts) {
    checkAborted(opts);
    const val = this._entries.get(this._key(ref));
    return val === undefined ? null : { size: typeof val === 'string' ? val.length : val?.byteLength ?? 0, isDirectory: false };
  }
  async children () { return []; }
}

export class VirtualStore extends AbstractStore {
  constructor (entries = {}) {
    super();
    this._map = entries instanceof Map ? new Map(entries) : new Map(Object.entries(entries));
  }

  _lookup (ref) {
    const r = Reference.from(ref);
    const urlNoQuery = r.url.split('?')[0];
    const p = r.pathWithoutQuery();
    for (const k of [r.url, urlNoQuery, p, p.replace(/^\/+/, '')]) {
      if (this._map.has(k)) return { found: true, val: this._map.get(k) };
    }
    return { found: false, val: undefined };
  }

  async get (ref, opts) {
    checkAborted(opts);
    const { found, val } = this._lookup(ref);
    if (!found) throw new Error(`VirtualStore: not found ${Reference.from(ref).url}`);
    return typeof val === 'function' ? await val(Reference.from(ref), opts) : val;
  }

  async exists (ref, opts) { checkAborted(opts); return this._lookup(ref).found; }
  async stat (ref, opts) { checkAborted(opts); return this._lookup(ref).found ? { isDirectory: false } : null; }
  async children (ref) { const r = Reference.from(ref); return Array.from(this._map.keys()).map(k => r.join(k)); }
}

function resolveWebStorage (kind) {
  try {
    const s = kind === 'session'
      ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
      : (typeof localStorage !== 'undefined' ? localStorage : null);
    if (s && typeof s.getItem === 'function' && typeof s.setItem === 'function' && typeof s.removeItem === 'function') return s;
  } catch (_) {}
  return null;
}

export class BrowserStorageStore extends AbstractStore {
  constructor ({ kind = 'local', storage = null, fallbackToMemory = true } = {}) {
    super();
    this.kind = kind;
    this._explicitStorage = storage;
    this._fallback = fallbackToMemory ? new Map() : null;
  }

  get _backend () { return this._explicitStorage || resolveWebStorage(this.kind); }

  _key (ref) {
    const raw = typeof ref === 'string' && !ref.includes('://') ? ref : Reference.from(ref).pathWithoutQuery();
    return raw.replace(/^\/+/, '');
  }

  getSync (ref) {
    const key = this._key(ref);
    const s = this._backend;
    if (s) { const val = s.getItem(key); return val === null ? undefined : val; }
    return this._fallback ? this._fallback.get(key) : undefined;
  }

  putSync (ref, value) {
    const key = this._key(ref);
    const str = value === undefined || value === null ? '' : String(value);
    const s = this._backend;
    if (s) s.setItem(key, str);
    else if (this._fallback) this._fallback.set(key, str);
    return str;
  }

  deleteSync (ref) {
    const key = this._key(ref);
    const s = this._backend;
    if (s) s.removeItem(key);
    else if (this._fallback) this._fallback.delete(key);
  }

  async get (ref) { return this.getSync(ref); }
  async put (ref, value) { return this.putSync(ref, value); }
  async delete (ref) { return this.deleteSync(ref); }
  async exists (ref) { return this.getSync(ref) !== undefined; }
  clear () { const s = this._backend; if (s) s.clear(); else if (this._fallback) this._fallback.clear(); }
}

export class OptionalLocalStorageStore extends BrowserStorageStore {
  constructor (opts = {}) { super({ kind: 'local', fallbackToMemory: true, ...opts }); }
}

export class IndexedDBStore extends AbstractStore {
  constructor (dbName, storeName = 'store', { version = 1, keyPath = null, idb = null } = {}) {
    super();
    this.dbName = dbName;
    this.storeName = storeName;
    this.version = version;
    this.keyPath = keyPath;
    this._idb = idb;
    this._dbPromise = null;
  }

  get _factory () { return this._idb || (typeof indexedDB !== 'undefined' ? indexedDB : globalThis.indexedDB); }

  open () {
    if (this._dbPromise) return this._dbPromise;
    const factory = this._factory;
    if (!factory) return Promise.reject(new Error('IndexedDB is not available'));
    return this._dbPromise = new Promise((resolve, reject) => {
      const req = factory.open(this.dbName, this.version);
      req.onsuccess = () => resolve(req.result);
      req.onerror = evt => reject(evt.target?.error || evt.target);
      req.onupgradeneeded = evt => {
        const db = evt.currentTarget.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, this.keyPath ? { keyPath: this.keyPath } : undefined);
        }
      };
    });
  }

  async _tx (mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName], mode);
      const req = fn(tx.objectStore(this.storeName));
      tx.onerror = evt => reject(evt.target?.error || evt.target);
      if (mode === 'readwrite') tx.oncomplete = () => resolve(req?.result);
      else { req.onsuccess = () => resolve(req.result); req.onerror = evt => reject(evt.target?.error || evt.target); }
    });
  }

  _key (ref) { return typeof ref === 'string' ? ref : Reference.from(ref).url; }
  get (ref) { return this._tx('readonly', s => s.get(this._key(ref))); }
  put (ref, value) { return this._tx('readwrite', s => this.keyPath ? s.put(value) : s.put(value, this._key(ref))); }
  delete (ref) { return this._tx('readwrite', s => s.delete(this._key(ref))); }
  async exists (ref) { return (await this.get(ref)) !== undefined; }

  async close () {
    if (!this._dbPromise) return;
    const db = await this._dbPromise;
    this._dbPromise = null;
    db.close();
  }

  deleteDatabase () {
    this._dbPromise = null;
    return new Promise((resolve, reject) => {
      const req = this._factory.deleteDatabase(this.dbName);
      req.onsuccess = resolve;
      req.onerror = evt => reject(evt.target?.error || evt.target);
    });
  }
}
