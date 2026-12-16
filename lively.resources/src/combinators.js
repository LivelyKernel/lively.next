import { emit } from 'lively.notifications/index.js';
import Reference from './reference.js';
import { AbstractStore, PassThroughStore, checkAborted } from './store.js';

const slashRe = /\//g;

function applyExcludePredicate (ref, exclude) {
  if (!exclude) return true;
  if (Array.isArray(exclude)) return exclude.every(ex => applyExcludePredicate(ref, ex));
  if (typeof exclude === 'string') return ref.path() !== exclude && ref.name() !== exclude && !ref.url.includes(exclude);
  if (exclude instanceof RegExp) return !exclude.test(ref.path()) && !exclude.test(ref.name()) && !exclude.test(ref.url);
  if (typeof exclude === 'function') return !exclude(ref);
  return true;
}

export class PathMappingStore extends PassThroughStore {
  constructor (mapRef, source, reverseRef = null) { super(source); this.mapRef = mapRef; this.reverseRef = reverseRef; }
  _map (ref) { return Reference.from(this.mapRef(Reference.from(ref))); }
  get (ref, opts) { return this.source.get(this._map(ref), opts); }
  put (ref, val, opts) { return this.source.put(this._map(ref), val, opts); }
  merge (ref, patch, opts) { return this.source.merge(this._map(ref), patch, opts); }
  delete (ref, opts) { return this.source.delete(this._map(ref), opts); }
  exists (ref, opts) { return this.source.exists(this._map(ref), opts); }
  stat (ref, opts) { return this.source.stat(this._map(ref), opts); }
  mkdir (ref, opts) { return this.source.mkdir(this._map(ref), opts); }
  getSync (ref, opts) { return this.source.getSync(this._map(ref), opts); }
  putSync (ref, val, opts) { return this.source.putSync(this._map(ref), val, opts); }
  deleteSync (ref, opts) { return this.source.deleteSync(this._map(ref), opts); }
  writeStreamAt (ref, opts) { return this.source.writeStreamAt(this._map(ref), opts); }
  streamTo (ref, ws, opts) { return this.source.streamTo(this._map(ref), ws, opts); }
  async children (ref, opts) {
    const r = Reference.from(ref);
    const mapped = this._map(r);
    const list = await this.source.children(mapped, opts);
    return this.reverseRef ? list.map(c => Reference.from(this.reverseRef(Reference.from(c), r, mapped))) : list;
  }
}

export class PrefixStore extends PathMappingStore {
  constructor (prefix, source) {
    const isUrl = prefix.includes('://');
    const norm = isUrl ? prefix.replace(/\/+$/, '') : prefix;
    super(
      ref => {
        if (isUrl) {
          const rel = ref.path().replace(/^\/+/, '');
          const base = Reference.from(norm + '/');
          return rel ? base.join(rel) : base;
        }
        const raw = ref.pathWithoutQuery().replace(/^\/+/, '');
        return ref.withPath('/' + (raw.startsWith(norm) ? raw : norm + raw));
      },
      source,
      (child, orig, mapped) => {
        if (isUrl) return orig.asDirectory().join(child.relativePathFrom(mapped));
        const p = child.pathWithoutQuery().replace(/^\/+/, '');
        return orig.withPath('/' + (p.startsWith(norm) ? p.slice(norm.length) : p));
      }
    );
    this.prefix = prefix;
  }
}

export class ShardStore extends PathMappingStore {
  constructor (source, { prefixLength = 2, ext = '.json' } = {}) {
    super(ref => {
      const k = ref.nameWithoutExt();
      const shard = `${k.slice(0, prefixLength)}/${k.slice(prefixLength)}${ext}`;
      return ref.parent() ? ref.parent().join(shard) : ref.withPath('/' + shard);
    }, source);
  }
}

export class ChrootGuardStore extends PathMappingStore {
  constructor (rootRefOrPrefix, source) {
    super(ref => this._guard(ref), source);
    this.rootPrefix = typeof rootRefOrPrefix === 'string' ? rootRefOrPrefix : rootRefOrPrefix.url;
  }

  _guard (ref) {
    const r = Reference.from(ref);
    if (r.url.includes('\0')) throw new Error(`ChrootGuardStore: invalid null byte in ${r.url}`);
    const resolved = r.withRelativePartsResolved();
    const base = this.rootPrefix.endsWith('/') ? this.rootPrefix : this.rootPrefix + '/';
    if (!resolved.url.startsWith(base) && resolved.url !== this.rootPrefix.replace(/\/+$/, '')) {
      throw Object.assign(new Error(`ChrootGuardStore: path escapes root (${r.url})`), { statusCode: 403 });
    }
    return resolved;
  }
}

export class AliasStore extends PathMappingStore {
  constructor (aliases, source) {
    const map = aliases instanceof Map ? aliases : new Map(Object.entries(aliases));
    super(ref => {
      const direct = map.get(ref.url) || map.get(ref.pathWithoutQuery());
      if (direct) return Reference.from(direct);
      for (const [from, to] of map.entries()) {
        if (ref.url.startsWith(from)) return Reference.from(to + ref.url.slice(from.length));
      }
      return ref;
    }, source);
    this.aliases = map;
  }
  setAlias (from, to) { this.aliases.set(String(from), String(to)); return this; }
  deleteAlias (from) { this.aliases.delete(String(from)); return this; }
  resolve (ref) { return this._map(ref); }
}

export class HierarchicalStore extends PassThroughStore {
  constructor (kvStore, { metadataMode = 'envelope' } = {}) { super(kvStore); this.metadataMode = metadataMode; }
  _key (ref) { return Reference.from(ref).pathWithoutQuery(); }
  async _allKeys () {
    return typeof this.source.keys === 'function'
      ? await this.source.keys()
      : (await this.source.children(Reference.from('store:///'))).map(ea => Reference.from(ea).pathWithoutQuery());
  }

  async get (ref, opts) {
    checkAborted(opts);
    const entry = await this.source.get(Reference.from(ref), opts);
    if (entry === undefined || entry === null) return '';
    return this.metadataMode === 'envelope' && typeof entry === 'object' && 'content' in entry ? (entry.content ?? '') : entry;
  }

  async put (ref, value, opts) {
    checkAborted(opts);
    const r = Reference.from(ref);
    if (r.isDirectory()) throw new Error(`Cannot write into a directory! (${r.url})`);
    const existing = await this.source.get(r, opts);
    if (existing?.isDirectory) throw new Error(`${r.url} already exists and is a directory (cannot write into it!)`);
    const now = new Date();
    const stored = this.metadataMode === 'envelope'
      ? { created: existing?.created || now, lastModified: now, isDirectory: false, size: typeof value === 'string' ? value.length : (value?.byteLength ?? 0), content: value }
      : value;
    await this.source.put(r, stored, opts);
    return value;
  }

  async mkdir (ref, opts) {
    checkAborted(opts);
    const r = Reference.from(ref);
    if (!r.isDirectory()) throw new Error(`Cannot mkdir a file! (${r.url})`);
    const existing = await this.source.get(r, opts);
    if (existing?.isDirectory) return r;
    if (existing !== undefined && existing !== null) throw new Error(`${r.url} already exists and is a file (cannot mkdir it!)`);
    const now = new Date();
    await this.source.put(r, { created: now, lastModified: now, isDirectory: true }, opts);
    return r;
  }

  async exists (ref, opts) { checkAborted(opts); const r = Reference.from(ref); return r.isRoot() || this.source.exists(r, opts); }

  async stat (ref, opts) {
    checkAborted(opts);
    const entry = await this.source.get(Reference.from(ref), opts);
    if (!entry || typeof entry !== 'object') return null;
    const { content, ...meta } = entry;
    return { ...meta, size: meta.size ?? (typeof content === 'string' ? content.length : (content?.byteLength ?? 0)), type: meta.isDirectory ? 'directory' : 'file' };
  }

  async delete (ref, opts) {
    checkAborted(opts);
    const r = Reference.from(ref);
    const prefix = this._key(r);
    for (const k of await this._allKeys()) {
      if (k === prefix || (prefix.endsWith('/') && k.startsWith(prefix)) || k.startsWith(prefix + '/')) {
        await this.source.delete(r.withPath(k), opts);
      }
    }
  }

  children (ref, opts = {}) { return this.dirList(ref, 1, opts); }

  async dirList (ref, depth = 1, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref).asDirectory();
    const { exclude } = opts;
    const prefix = this._key(r);
    const numericDepth = depth === 'infinity' ? Infinity : depth;
    const results = [];
    for (const childPath of await this._allKeys()) {
      if (!childPath.startsWith(prefix) || childPath === prefix) continue;
      const trailing = childPath.slice(prefix.length);
      const childDepth = trailing.includes('/') ? trailing.match(slashRe).length + 1 : 1;
      if (childDepth > numericDepth) {
        const dirToChild = r.join(trailing.split('/').slice(0, numericDepth).join('/') + '/');
        if (!results.some(ea => ea.equals(dirToChild)) && (!exclude || applyExcludePredicate(dirToChild, exclude))) results.push(dirToChild);
        continue;
      }
      const child = r.join(trailing);
      if (!exclude || applyExcludePredicate(child, exclude)) results.push(child);
    }
    return results;
  }
}

export class CachingStore extends PassThroughStore {
  constructor (cacheStore, sourceStore, { ttlMs = null, validate = null, writeThrough = true, cacheKey = null } = {}) {
    super(sourceStore);
    this.cache = cacheStore;
    this.ttlMs = ttlMs;
    this.validate = validate;
    this.writeThrough = writeThrough;
    this.cacheKey = cacheKey;
    this._timestamps = new Map();
  }

  _cacheRef (ref) { const r = Reference.from(ref); return this.cacheKey ? Reference.from(this.cacheKey(r)) : r; }
  _isExpired (url) { const ts = this._timestamps.get(url); return Boolean(this.ttlMs && ts !== undefined && (Date.now() - ts) > this.ttlMs); }

  async get (ref, opts) {
    const r = Reference.from(ref);
    const cRef = this._cacheRef(r);
    if (!this._isExpired(cRef.url) && await this.cache.exists(cRef, opts)) {
      const cached = await this.cache.get(cRef, opts);
      if (!this.validate || await this.validate(r, cached, opts)) return cached;
    }
    const fresh = await this.source.get(r, opts);
    await this.cache.put(cRef, fresh, opts);
    if (this.ttlMs) this._timestamps.set(cRef.url, Date.now());
    return fresh;
  }

  async put (ref, value, opts) {
    const r = Reference.from(ref);
    const cRef = this._cacheRef(r);
    await this.cache.put(cRef, value, opts);
    if (this.ttlMs) this._timestamps.set(cRef.url, Date.now());
    return this.writeThrough ? this.source.put(r, value, opts) : value;
  }

  async delete (ref, opts) { const r = Reference.from(ref); await this.invalidate(r, opts); return this.source.delete(r, opts); }
  async exists (ref, opts) {
    const r = Reference.from(ref);
    const cRef = this._cacheRef(r);
    return (!this._isExpired(cRef.url) && await this.cache.exists(cRef, opts)) || this.source.exists(r, opts);
  }
  async invalidate (ref, opts) {
    const cRef = this._cacheRef(ref);
    this._timestamps.delete(cRef.url);
    try { await this.cache.delete(cRef, opts); } catch (_) {}
  }
  clear () { this._timestamps.clear(); this.cache.clear?.(); }
}

export class InFlightCoalescingStore extends PassThroughStore {
  constructor (source) { super(source); this._inflight = new Map(); }
  _run (key, fn) {
    if (this._inflight.has(key)) return this._inflight.get(key);
    const p = Promise.resolve().then(fn).finally(() => { if (this._inflight.get(key) === p) this._inflight.delete(key); });
    this._inflight.set(key, p);
    return p;
  }
  get (ref, opts) { const r = Reference.from(ref); return this._run(`get:${r.url}`, () => this.source.get(r, opts)); }
  mkdir (ref, opts) { const r = Reference.from(ref); return this._run(`mkdir:${r.url}`, () => this.source.mkdir(r, opts)); }
  exists (ref, opts) { const r = Reference.from(ref); return this._run(`exists:${r.url}`, () => this.source.exists(r, opts)); }
}

export class SerializedQueueStore extends PassThroughStore {
  constructor (source, { perKey = true } = {}) { super(source); this.perKey = perKey; this._tails = new Map(); }
  _enqueue (ref, fn) {
    const key = this.perKey ? Reference.from(ref).url : '__global__';
    const next = (this._tails.get(key) || Promise.resolve()).catch(() => {}).then(fn);
    this._tails.set(key, next);
    next.finally(() => { if (this._tails.get(key) === next) this._tails.delete(key); });
    return next;
  }
  get (ref, opts) { return this._enqueue(ref, () => this.source.get(Reference.from(ref), opts)); }
  put (ref, val, opts) { return this._enqueue(ref, () => this.source.put(Reference.from(ref), val, opts)); }
  merge (ref, patch, opts) { return this._enqueue(ref, () => this.source.merge(Reference.from(ref), patch, opts)); }
  delete (ref, opts) { return this._enqueue(ref, () => this.source.delete(Reference.from(ref), opts)); }
  mkdir (ref, opts) { return this._enqueue(ref, () => this.source.mkdir(Reference.from(ref), opts)); }
}

export class ConcurrencyLimitStore extends PassThroughStore {
  constructor (limit, source) { super(source); this.limit = Math.max(1, limit); this._active = 0; this._waiters = []; }
  async _withSlot (fn) {
    if (this._active >= this.limit) await new Promise(resolve => this._waiters.push(resolve));
    this._active++;
    try { return await fn(); } finally { this._active--; this._waiters.shift()?.(); }
  }
  get (ref, opts) { return this._withSlot(() => this.source.get(Reference.from(ref), opts)); }
  put (ref, val, opts) { return this._withSlot(() => this.source.put(Reference.from(ref), val, opts)); }
  delete (ref, opts) { return this._withSlot(() => this.source.delete(Reference.from(ref), opts)); }
}

export class FallbackStore extends AbstractStore {
  constructor (stores, { shouldFallback = () => true } = {}) { super(); this.stores = stores; this.shouldFallback = shouldFallback; }
  async get (ref, opts) {
    const r = Reference.from(ref);
    let lastErr;
    for (const store of this.stores) {
      try { const val = await store.get(r, opts); if (val !== undefined) return val; } catch (err) {
        lastErr = err;
        if (!this.shouldFallback(err, store, r)) throw err;
      }
    }
    if (lastErr) throw lastErr;
    return undefined;
  }
  async exists (ref, opts) {
    const r = Reference.from(ref);
    for (const store of this.stores) { try { if (await store.exists(r, opts)) return true; } catch (_) {} }
    return false;
  }
  async stat (ref, opts) {
    const r = Reference.from(ref);
    for (const store of this.stores) { try { const s = await store.stat(r, opts); if (s) return s; } catch (_) {} }
    return null;
  }
  put (ref, val, opts) { return this.stores[0].put(Reference.from(ref), val, opts); }
  merge (ref, patch, opts) { return this.stores[0].merge(Reference.from(ref), patch, opts); }
  delete (ref, opts) { return this.stores[0].delete(Reference.from(ref), opts); }
  mkdir (ref, opts) { return this.stores[0].mkdir(Reference.from(ref), opts); }
  children (ref, opts) { return this.stores[0].children(Reference.from(ref), opts); }
}

export class OverlayStore extends AbstractStore {
  constructor (upper, lower) { super(); this.upper = upper; this.lower = lower; this._tombstones = new Set(); }
  _isDeleted (ref) {
    const url = Reference.from(ref).url;
    if (this._tombstones.has(url)) return true;
    for (const dead of this._tombstones) if (dead.endsWith('/') && url.startsWith(dead)) return true;
    return false;
  }
  async get (ref, opts) {
    const r = Reference.from(ref);
    if (this._isDeleted(r)) throw new Error(`OverlayStore: ${r.url} was deleted`);
    return (await this.upper.exists(r, opts)) ? this.upper.get(r, opts) : this.lower.get(r, opts);
  }
  put (ref, val, opts) { const r = Reference.from(ref); this._tombstones.delete(r.url); return this.upper.put(r, val, opts); }
  merge (ref, patch, opts) { const r = Reference.from(ref); this._tombstones.delete(r.url); return this.upper.merge(r, patch, opts); }
  mkdir (ref, opts) { const r = Reference.from(ref); this._tombstones.delete(r.url); return this.upper.mkdir(r, opts); }
  async delete (ref, opts) { const r = Reference.from(ref); this._tombstones.add(r.url); try { await this.upper.delete(r, opts); } catch (_) {} }
  async exists (ref, opts) { const r = Reference.from(ref); return !this._isDeleted(r) && ((await this.upper.exists(r, opts)) || (await this.lower.exists(r, opts))); }
  async stat (ref, opts) { const r = Reference.from(ref); return this._isDeleted(r) ? null : ((await this.upper.exists(r, opts)) ? this.upper.stat(r, opts) : this.lower.stat(r, opts)); }
  async children (ref, opts) {
    const r = Reference.from(ref).asDirectory();
    const seen = new Map();
    for (const store of [this.lower, this.upper]) {
      for (const k of await store.children(r, opts).catch(() => [])) {
        const kr = Reference.from(k);
        if (!this._isDeleted(kr)) seen.set(kr.name(), kr);
      }
    }
    return Array.from(seen.values());
  }
}

export class ReadOnlyStore extends PassThroughStore {
  async put (ref) { throw new Error(`ReadOnlyStore: cannot write ${Reference.from(ref).url}`); }
  async merge (ref) { throw new Error(`ReadOnlyStore: cannot merge ${Reference.from(ref).url}`); }
  async delete (ref) { throw new Error(`ReadOnlyStore: cannot delete ${Reference.from(ref).url}`); }
  async mkdir (ref) { throw new Error(`ReadOnlyStore: cannot mkdir ${Reference.from(ref).url}`); }
}

export class DefaultValueStore extends PassThroughStore {
  constructor (defaultValueOrFn, source) { super(source); this.defaultValueOrFn = defaultValueOrFn; }
  _defaultFor (ref) { return typeof this.defaultValueOrFn === 'function' ? this.defaultValueOrFn(Reference.from(ref)) : this.defaultValueOrFn; }
  async get (ref, opts) { const r = Reference.from(ref); try { const v = await this.source.get(r, opts); return v === undefined ? this._defaultFor(r) : v; } catch (_) { return this._defaultFor(r); } }
  getSync (ref, opts) { const r = Reference.from(ref); try { const v = this.source.getSync(r, opts); return v === undefined ? this._defaultFor(r) : v; } catch (_) { return this._defaultFor(r); } }
}

export class EmptyOnMissingStore extends PassThroughStore {
  async get (ref, opts) { try { return await this.source.get(Reference.from(ref), opts); } catch (_) { return ''; } }
  async children (ref, opts) { try { return await this.source.children(Reference.from(ref), opts); } catch (_) { return []; } }
  async dirList (ref, depth, opts) { try { return await this.source.dirList(Reference.from(ref), depth, opts); } catch (_) { return []; } }
}

export class RetryStore extends PassThroughStore {
  constructor ({ maxAttempts = 3, delayMs = 0, shouldRetry = () => true, onRetry = null } = {}, source) {
    super(source);
    this.maxAttempts = maxAttempts;
    this.delayMs = delayMs;
    this.shouldRetry = shouldRetry;
    this.onRetry = onRetry;
  }
  async _retry (op, ref, fn) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try { return await fn(); } catch (err) {
        lastErr = err;
        if (attempt >= this.maxAttempts || !this.shouldRetry(err, attempt, ref)) throw err;
        this.onRetry?.(err, attempt, ref, op);
        if (this.delayMs > 0) await new Promise(r => setTimeout(r, this.delayMs * attempt));
      }
    }
    throw lastErr;
  }
  get (ref, opts) { const r = Reference.from(ref); return this._retry('get', r, () => this.source.get(r, opts)); }
  put (ref, val, opts) { const r = Reference.from(ref); return this._retry('put', r, () => this.source.put(r, val, opts)); }
  merge (ref, patch, opts) { const r = Reference.from(ref); return this._retry('merge', r, () => this.source.merge(r, patch, opts)); }
  delete (ref, opts) { const r = Reference.from(ref); return this._retry('delete', r, () => this.source.delete(r, opts)); }
}

class OptsStore extends PassThroughStore {
  _opts (ref, opts) { return opts; }
  get (ref, opts) { return this.source.get(Reference.from(ref), this._opts(ref, opts)); }
  put (ref, val, opts) { return this.source.put(Reference.from(ref), val, this._opts(ref, opts)); }
  merge (ref, patch, opts) { return this.source.merge(Reference.from(ref), patch, this._opts(ref, opts)); }
  delete (ref, opts) { return this.source.delete(Reference.from(ref), this._opts(ref, opts)); }
  exists (ref, opts) { return this.source.exists(Reference.from(ref), this._opts(ref, opts)); }
  stat (ref, opts) { return this.source.stat(Reference.from(ref), this._opts(ref, opts)); }
  mkdir (ref, opts) { return this.source.mkdir(Reference.from(ref), this._opts(ref, opts)); }
  children (ref, opts) { return this.source.children(Reference.from(ref), this._opts(ref, opts)); }
  streamTo (ref, ws, opts) { return this.source.streamTo(Reference.from(ref), ws, this._opts(ref, opts)); }
}

export class ProxyStore extends OptsStore {
  constructor (proxyDomain, source) { super(source); this.proxyDomain = proxyDomain; }
  _opts (ref, opts = {}) { return { ...opts, useProxy: true, proxyDomain: opts.proxyDomain || this.proxyDomain }; }
}

export class HeaderStore extends OptsStore {
  constructor (headersOrFn, source) { super(source); this.headersOrFn = headersOrFn; }
  _opts (ref, opts = {}) {
    const extra = typeof this.headersOrFn === 'function' ? this.headersOrFn(Reference.from(ref), opts) : this.headersOrFn;
    return { ...opts, headers: { ...extra, ...(opts.headers || {}) } };
  }
}

export class AutoMkdirStore extends PassThroughStore {
  async put (ref, value, opts) {
    const r = Reference.from(ref);
    if (r.parent()) await this.source.ensureExistance(r.parent(), undefined, opts);
    return this.source.put(r, value, opts);
  }
}

export class AtomicStagingStore extends PassThroughStore {
  constructor ({ suffix = '.inprogress' } = {}, source) { super(source); this.suffix = suffix; }
  async put (ref, value, opts) {
    const r = Reference.from(ref);
    const tmp = Reference.from(`${r.url}${this.suffix}`);
    try {
      await this.source.put(tmp, value, opts);
      await this.source.rename(tmp, this.source, r, opts);
      return value;
    } catch (err) {
      try { await this.source.delete(tmp, opts); } catch (_) {}
      throw err;
    }
  }
}

export class TemplateStore extends PassThroughStore {
  constructor (varsOrFn, source, { tokenPattern = /%([A-Z0-9_]+)%/g } = {}) {
    super(source);
    this.varsOrFn = varsOrFn;
    this.tokenPattern = tokenPattern;
  }
  async get (ref, opts) {
    const r = Reference.from(ref);
    const raw = await this.source.get(r, opts);
    if (typeof raw !== 'string') return raw;
    const vars = typeof this.varsOrFn === 'function' ? await this.varsOrFn(r, opts) : this.varsOrFn;
    return raw.replace(this.tokenPattern, (m, k) =>
      Object.prototype.hasOwnProperty.call(vars, m) ? String(vars[m])
        : (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
  }
}

export class PatchingStore extends PassThroughStore {
  constructor (patchFn, source) { super(source); this.patchFn = patchFn; }
  async get (ref, opts) { const r = Reference.from(ref); return this.patchFn(await this.source.get(r, opts), r, opts); }
}

export class CodecStore extends PassThroughStore {
  constructor ({ encode = v => v, decode = v => v }, source) { super(source); this.encode = encode; this.decode = decode; }
  async get (ref, opts) { const r = Reference.from(ref); const raw = await this.source.get(r, opts); return raw === undefined ? undefined : this.decode(raw, r, opts); }
  async put (ref, val, opts) { const r = Reference.from(ref); return this.source.put(r, await this.encode(val, r, opts), opts); }
  getSync (ref, opts) { const r = Reference.from(ref); const raw = this.source.getSync(r, opts); return raw === undefined ? undefined : this.decode(raw, r, opts); }
  putSync (ref, val, opts) { const r = Reference.from(ref); return this.source.putSync(r, this.encode(val, r, opts), opts); }
}

export class JsonStore extends CodecStore {
  constructor (source, { pretty = false, safe = false, defaultValue = undefined } = {}) {
    super({
      encode: v => typeof v === 'string' ? v : JSON.stringify(v, null, pretty ? 2 : 0),
      decode: raw => {
        if (raw === undefined || raw === null || raw === '') return defaultValue;
        if (typeof raw !== 'string') return raw;
        if (!safe) return JSON.parse(raw);
        try { return JSON.parse(raw); } catch (_) { return defaultValue; }
      }
    }, source);
  }
}

export class NotifyingStore extends PassThroughStore {
  constructor (source, { saveTopic = 'file/save', deleteTopic = 'file/delete', mkdirTopic = 'file/mkdir' } = {}) {
    super(source);
    this.saveTopic = saveTopic;
    this.deleteTopic = deleteTopic;
    this.mkdirTopic = mkdirTopic;
  }
  async put (ref, val, opts) { const r = Reference.from(ref); const res = await this.source.put(r, val, opts); if (this.saveTopic) emit(this.saveTopic, { name: r.name(), url: r.url, host: r.host(), ...(opts?.resource ? { resource: opts.resource } : {}) }); return res; }
  async delete (ref, opts) { const r = Reference.from(ref); const res = await this.source.delete(r, opts); if (this.deleteTopic) emit(this.deleteTopic, { name: r.name(), url: r.url, host: r.host() }); return res; }
  async mkdir (ref, opts) { const r = Reference.from(ref); const res = await this.source.mkdir(r, opts); if (this.mkdirTopic) emit(this.mkdirTopic, { name: r.name(), url: r.url, host: r.host() }); return res; }
}

export class RPCActionStore extends AbstractStore {
  constructor (schema, target, { baseURL = '', aliases = {} } = {}) {
    super();
    this.schema = schema;
    this.target = target;
    this.baseURL = baseURL;
    this.aliases = aliases;
  }

  _actionName (ref) {
    const r = Reference.from(ref);
    const p = this.baseURL && r.url.startsWith(this.baseURL) ? r.url.slice(this.baseURL.length).split('?')[0] : r.pathWithoutQuery();
    return p.replace(/^\/+/, '');
  }

  async dispatch (method, ref, incomingArgs = null) {
    const r = Reference.from(ref);
    const action = this._actionName(r);
    const methodActions = Object.prototype.hasOwnProperty.call(this.schema, method) ? this.schema[method] : null;
    if (!methodActions || !Object.prototype.hasOwnProperty.call(methodActions, action)) {
      throw Object.assign(new Error(`method/action not supported ${method}/${action}`), { statusCode: 404 });
    }
    const rawArgs = incomingArgs !== null ? incomingArgs : r.query();
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) throw new Error('RPC arguments must be an object');
    const selected = {};
    for (const k of methodActions[action].split(/\s+/).filter(Boolean)) selected[k] = rawArgs[k];
    const resolved = this.aliases[action] || action;
    return this.target[resolved](selected);
  }

  get (ref, opts) { return this.dispatch('GET', ref, opts?.args ?? null); }
  merge (ref, patch) { return this.dispatch('POST', ref, patch); }
}
