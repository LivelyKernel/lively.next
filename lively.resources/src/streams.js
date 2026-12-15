/* global TextEncoder, TextDecoder */
import Reference, { WRITE_ON_STREAM } from './reference.js';
export { WRITE_ON_STREAM };

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

export function encodeUTF8 (str) {
  if (str instanceof Uint8Array) return str;
  if (ArrayBuffer.isView(str)) return new Uint8Array(str.buffer, str.byteOffset, str.byteLength);
  if (str instanceof ArrayBuffer) return new Uint8Array(str);
  if (textEncoder) return textEncoder.encode(String(str));
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(str), 'utf8'));
  const s = String(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function decodeUTF8 (bytes) {
  if (typeof bytes === 'string') return bytes;
  const u8 = encodeUTF8(bytes);
  if (textDecoder) return textDecoder.decode(u8);
  if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('utf8');
  let out = '';
  for (let i = 0; i < u8.length; i++) out += String.fromCharCode(u8[i]);
  return out;
}

export function sha1Hex (input) {
  const bytes = encodeUTF8(input);
  let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
  const w = new Uint32Array(80);
  let idx = 0, shift = 24, totalBits = 0;
  const step = () => {
    for (let i = 16; i < 80; i++) { const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (v << 1) | (v >>> 31); }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5A827999]
        : i < 40 ? [b ^ c ^ d, 0x6ED9EBA1]
          : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8F1BBCDC]
            : [b ^ c ^ d, 0xCA62C1D6];
      const t = (((a << 5) | (a >>> 27)) + f + e + k + (w[i] | 0)) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    w.fill(0, 0, 16); idx = 0; shift = 24;
  };
  const push = byte => { w[idx] |= (byte & 0xff) << shift; if (shift) shift -= 8; else { idx++; shift = 24; } if (idx === 16) step(); };
  for (let i = 0; i < bytes.length; i++) { totalBits += 8; push(bytes[i]); }
  push(0x80);
  if (idx > 14 || (idx === 14 && shift < 24)) step();
  idx = 14; shift = 24;
  const hi = Math.floor(totalBits / 0x100000000);
  const lo = totalBits >>> 0;
  for (let s = 24; s >= 0; s -= 8) push((hi >>> s) & 0xff);
  for (let s = 24; s >= 0; s -= 8) push((lo >>> s) & 0xff);
  return [h0, h1, h2, h3, h4].map(n => (n >>> 0).toString(16).padStart(8, '0')).join('');
}

export class WriteStream {
  constructor (target = null) { this.target = target; this.closed = false; }

  writeObject (obj) {
    if (obj === null || obj === undefined) return this.writeNull();
    if (typeof obj === 'object' || typeof obj === 'function') {
      if (typeof obj[WRITE_ON_STREAM] === 'function') return obj[WRITE_ON_STREAM](this);
      if (typeof obj.writeOnStream === 'function') return obj.writeOnStream(this);
      if (obj instanceof Uint8Array || ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) return this.writeBytes(encodeUTF8(obj));
      if (Array.isArray(obj)) return this.writeArray(obj);
      if (obj instanceof Map) return this.writeMapEntries(obj.entries());
      if (obj instanceof Set) return this.writeArray(Array.from(obj));
      if (obj instanceof Date) return this.writeString(obj.toISOString());
      if (typeof obj.toJSON === 'function') return this.writeObject(obj.toJSON());
      return this.writeMap(obj);
    }
    if (typeof obj === 'string') return this.writeString(obj);
    if (typeof obj === 'number') return this.writeNumber(obj);
    if (typeof obj === 'boolean') return this.writeBoolean(obj);
    return this.writeNull();
  }

  writeArray (arr) {
    let p = this.beginArray(arr.length);
    if (p?.then) return p.then(() => this._writeArrayFrom(arr, 0));
    for (let i = 0; i < arr.length; i++) {
      p = this.writeObject(arr[i]);
      if (p?.then) return p.then(() => this._writeArrayFrom(arr, i + 1));
    }
    return this.endArray();
  }
  async _writeArrayFrom (arr, start) {
    for (let i = start; i < arr.length; i++) await this.writeObject(arr[i]);
    return this.endArray();
  }
  writeMap (obj) { return this.writeMapEntries(Object.entries(obj)); }
  writeMapEntries (entries) {
    const list = Array.isArray(entries) ? entries : Array.from(entries);
    let p = this.beginMap();
    if (p?.then) return p.then(() => this._writeEntriesFrom(list, 0));
    for (let i = 0; i < list.length; i++) {
      const [k, v] = list[i];
      if (v === undefined) continue;
      p = this.writeKey(String(k));
      if (p?.then) return p.then(() => this.writeObject(v)).then(() => this._writeEntriesFrom(list, i + 1));
      p = this.writeObject(v);
      if (p?.then) return p.then(() => this._writeEntriesFrom(list, i + 1));
    }
    return this.endMap();
  }
  async _writeEntriesFrom (list, start) {
    for (let i = start; i < list.length; i++) {
      const [k, v] = list[i];
      if (v === undefined) continue;
      await this.writeKey(String(k));
      await this.writeObject(v);
    }
    return this.endMap();
  }
  async writeEntry (relPath, val) { await this.writeKey(String(relPath)); await this.writeObject(val); }

  writeNull () { return this.target?.writeNull(); }
  writeBoolean (v) { return this.target?.writeBoolean(v); }
  writeNumber (v) { return this.target?.writeNumber(v); }
  writeString (s) { return this.target?.writeString(s); }
  writeBytes (u8) { return this.target?.writeBytes(u8); }
  beginArray (n) { return this.target?.beginArray(n); }
  endArray () { return this.target?.endArray(); }
  beginMap () { return this.target?.beginMap(); }
  writeKey (k) { return this.target?.writeKey(k); }
  endMap () { return this.target?.endMap(); }
  async flush () { await this.target?.flush?.(); }
  async close () { if (!this.closed) { this.closed = true; await this.flush(); await this.target?.close?.(); } }
}

export class FilterStream extends WriteStream {
  result () { return this.target?.result?.(); }
}

export class StringSink extends WriteStream {
  constructor () { super(null); this.chunks = []; }
  writeString (s) { this.chunks.push(String(s)); }
  writeBytes (u8) { this.chunks.push(decodeUTF8(u8)); }
  writeNumber (v) { this.chunks.push(String(v)); }
  writeBoolean (v) { this.chunks.push(String(v)); }
  writeNull () { this.chunks.push('null'); }
  result () { return this.chunks.join(''); }
}

export class BufferSink extends WriteStream {
  constructor () { super(null); this.chunks = []; this.byteLength = 0; }
  writeBytes (u8) { const b = encodeUTF8(u8); this.chunks.push(b); this.byteLength += b.byteLength; }
  writeString (s) { return this.writeBytes(encodeUTF8(s)); }
  result () {
    const out = new Uint8Array(this.byteLength);
    let off = 0;
    for (const c of this.chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  }
}

export class ObjectCollectorSink extends WriteStream {
  constructor () { super(null); this._stack = []; this._root = undefined; }
  _emit (val) {
    if (!this._stack.length) { this._root = val; return; }
    const top = this._stack[this._stack.length - 1];
    if (top.type === 'array') top.value.push(val);
    else { top.value[top.key] = val; top.key = null; }
  }
  writeNull () { this._emit(null); }
  writeBoolean (v) { this._emit(Boolean(v)); }
  writeNumber (v) { this._emit(Number(v)); }
  writeString (s) { this._emit(String(s)); }
  writeBytes (u8) { this._emit(encodeUTF8(u8)); }
  beginArray () { const value = []; this._emit(value); this._stack.push({ type: 'array', value }); }
  endArray () { this._stack.pop(); }
  beginMap () { const value = {}; this._emit(value); this._stack.push({ type: 'map', value, key: null }); }
  writeKey (k) { this._stack[this._stack.length - 1].key = String(k); }
  endMap () { this._stack.pop(); }
  async writeEntry (relPath, val) {
    const isDir = String(relPath).endsWith('/');
    const parts = String(relPath).replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = this._stack.length ? this._stack[this._stack.length - 1].value : (this._root ||= {});
    for (const p of parts.slice(0, -1)) cur = (cur[p] && typeof cur[p] === 'object') ? cur[p] : (cur[p] = {});
    const leaf = parts[parts.length - 1];
    if (isDir) { if (!cur[leaf] || typeof cur[leaf] !== 'object') cur[leaf] = {}; return; }
    const col = new ObjectCollectorSink();
    await col.writeObject(val);
    cur[leaf] = col.result();
  }
  result () { return this._root; }
}

export class NodeWritableSink extends WriteStream {
  constructor (writable, { endOnClose = true, bufferSize = 65536 } = {}) {
    super(null);
    this.writable = writable;
    this.endOnClose = endOnClose;
    this.bufferSize = bufferSize;
    this._chunks = [];
    this._buffered = 0;
  }
  _writeChunk (chunk) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onDrain = () => { if (!settled) { settled = true; resolve(); } };
      const ok = this.writable.write(chunk, err => {
        if (settled) return;
        if (err) { settled = true; this.writable.off?.('drain', onDrain); reject(err); }
        else if (ok) { settled = true; resolve(); }
      });
      if (!ok) this.writable.once('drain', onDrain);
    });
  }
  flush () {
    if (!this._chunks.length) return;
    const payload = this._chunks.length === 1 ? this._chunks[0] : this._chunks.join('');
    this._chunks.length = 0;
    this._buffered = 0;
    return this._writeChunk(payload);
  }
  async writeBytes (u8) {
    if (this._chunks.length) await this.flush();
    return this._writeChunk(encodeUTF8(u8));
  }
  writeString (s) {
    const str = String(s);
    this._chunks.push(str);
    this._buffered += str.length;
    if (this._buffered >= this.bufferSize) return this.flush();
  }
  async close () {
    if (this.closed) return;
    this.closed = true;
    await this.flush();
    if (this.endOnClose) await new Promise((resolve, reject) => this.writable.end(err => (err ? reject(err) : resolve())));
  }
}

export class ResourceByteSink extends WriteStream {
  constructor (storeOrResource, ref = null, opts = {}) {
    super(null);
    this.targetStore = storeOrResource?.isStore ? storeOrResource : null;
    this.targetResource = storeOrResource?.isResource ? storeOrResource : null;
    this.ref = ref ? Reference.from(ref) : (this.targetResource ? Reference.from(this.targetResource.url) : null);
    this.opts = opts;
    this._binary = Boolean(opts.binary);
    this._str = new StringSink();
    this._buf = new BufferSink();
  }
  async writeString (s) { if (this._binary) await this._buf.writeString(s); else await this._str.writeString(s); }
  async writeBytes (u8) { this._binary = true; await this._buf.writeBytes(u8); }
  async close () {
    if (this.closed) return;
    this.closed = true;
    const payload = this._binary ? this._buf.result() : this._str.result();
    if (this.targetStore) await this.targetStore.put(this.ref, payload, { ...this.opts, binary: this._binary });
    else if (this.targetResource) await this.targetResource.write(payload);
  }
}

export class StoreWriteSink extends WriteStream {
  constructor (storeOrResource, baseRef = null, { ensureParents = true } = {}) {
    super(null);
    this.store = storeOrResource?.isStore ? storeOrResource : null;
    this.baseResource = storeOrResource?.isResource ? storeOrResource.asDirectory() : null;
    this.baseRef = baseRef ? Reference.from(baseRef).asDirectory() : (this.baseResource ? Reference.from(this.baseResource.url) : Reference.from('store:///'));
    this.ensureParents = ensureParents;
    this._pathStack = [];
  }

  async _ensureDir (rel) {
    const clean = String(rel).replace(/^\/+/, '');
    if (this.store) await this.store.ensureExistance(clean ? this.baseRef.join(clean).asDirectory() : this.baseRef);
    else if (this.baseResource) await (clean ? this.baseResource.join(clean).asDirectory() : this.baseResource).ensureExistance();
  }

  async _writeLeaf (rel, val) {
    const clean = String(rel).replace(/^\/+/, '');
    const content = val?.isResource ? (val.isDirectory() ? null : await val.read()) : val;
    if (this.store) {
      const target = this.baseRef.join(clean);
      if (this.ensureParents && target.parent()) await this.store.ensureExistance(target.parent());
      if (content === null) await this.store.ensureExistance(target.asDirectory());
      else await this.store.put(target, content);
    } else if (this.baseResource) {
      const target = this.baseResource.join(clean);
      if (this.ensureParents && target.parent()) await target.parent().ensureExistance();
      if (content === null) await target.asDirectory().ensureExistance();
      else await target.write(content);
    }
  }

  async writeEntry (rel, val) { return String(rel).endsWith('/') ? this._ensureDir(rel) : this._writeLeaf(rel, val); }

  async writeMap (spec) {
    await this._ensureDir(this._pathStack.join('/'));
    for (const [key, val] of Object.entries(spec)) {
      const nextRel = [...this._pathStack, key].join('/');
      if (val && typeof val === 'object' && !(val instanceof Uint8Array) && !ArrayBuffer.isView(val) && !(val instanceof ArrayBuffer) && !val.isResource) {
        this._pathStack.push(key);
        await this.writeMap(val);
        this._pathStack.pop();
      } else await this._writeLeaf(nextRel, val);
    }
  }

  writeTree (spec) { return this.writeMap(spec); }
}

export class JsonWriteStream extends FilterStream {
  constructor (target, { pretty = false, indent = 2, transformString = null, transformKey = null, bufferSize = 65536 } = {}) {
    super(target);
    this.pretty = pretty;
    this.indent = typeof indent === 'number' ? ' '.repeat(indent) : String(indent);
    this.transformString = transformString;
    this.transformKey = transformKey;
    this.bufferSize = bufferSize;
    this._stack = [];
    this._buf = [];
    this._bufLen = 0;
  }

  _emit (str) {
    this._buf.push(str);
    this._bufLen += str.length;
    if (this._bufLen >= this.bufferSize) return this._flushBuf();
  }

  _flushBuf () {
    if (!this._buf.length) return;
    const chunk = this._buf.length === 1 ? this._buf[0] : this._buf.join('');
    this._buf.length = 0;
    this._bufLen = 0;
    return this.target.writeString(chunk);
  }

  async flush () {
    await this._flushBuf();
    await super.flush();
  }

  _beforeVal () {
    const top = this._stack[this._stack.length - 1];
    if (top?.type === 'array') {
      if (top.count > 0) { this._buf.push(','); this._bufLen++; }
      if (this.pretty) {
        const nl = '\n' + this.indent.repeat(this._stack.length);
        this._buf.push(nl);
        this._bufLen += nl.length;
      }
      top.count++;
    }
  }

  writeNull () { this._beforeVal(); return this._emit('null'); }
  writeBoolean (v) { this._beforeVal(); return this._emit(v ? 'true' : 'false'); }
  writeNumber (v) { this._beforeVal(); return this._emit(Number.isFinite(v) ? String(v) : 'null'); }
  writeString (s) {
    this._beforeVal();
    const out = this.transformString ? this.transformString(String(s)) : String(s);
    return this._emit(JSON.stringify(out));
  }
  writeBytes (u8) {
    const p = this._flushBuf();
    return p?.then ? p.then(() => this.target.writeBytes(u8)) : this.target.writeBytes(u8);
  }
  beginArray () { this._beforeVal(); this._stack.push({ type: 'array', count: 0 }); return this._emit('['); }
  endArray () {
    const top = this._stack.pop();
    const prefix = this.pretty && top.count > 0 ? '\n' + this.indent.repeat(this._stack.length) : '';
    return this._emit(prefix + ']');
  }
  beginMap () { this._beforeVal(); this._stack.push({ type: 'map', count: 0 }); return this._emit('{'); }
  writeKey (k) {
    const top = this._stack[this._stack.length - 1];
    let out = top.count > 0 ? ',' : '';
    if (this.pretty) out += '\n' + this.indent.repeat(this._stack.length);
    top.count++;
    const key = this.transformKey ? this.transformKey(String(k)) : String(k);
    return this._emit(out + JSON.stringify(key) + (this.pretty ? ': ' : ':'));
  }
  endMap () {
    const top = this._stack.pop();
    const prefix = this.pretty && top.count > 0 ? '\n' + this.indent.repeat(this._stack.length) : '';
    return this._emit(prefix + '}');
  }
}

export class ProgressFilter extends FilterStream {
  constructor (target, { total = null, onProgress = null } = {}) {
    super(target);
    this.total = total;
    this.onProgress = onProgress;
    this.bytes = 0;
    this.entries = 0;
  }
  _bump (b = 0, e = 0) { this.bytes += b; this.entries += e; this.onProgress?.({ bytes: this.bytes, entries: this.entries, total: this.total }); }
  writeBytes (u8) { const b = encodeUTF8(u8); this._bump(b.byteLength); return this.target.writeBytes(b); }
  writeString (s) { this._bump(String(s).length); return this.target.writeString(s); }
  writeEntry (rel, v) { this._bump(0, 1); return this.target.writeEntry(rel, v); }
}

export async function streamTo (source, targetStream) {
  await targetStream.writeObject(source);
  await targetStream.close();
  return typeof targetStream.result === 'function' ? targetStream.result() : targetStream;
}
