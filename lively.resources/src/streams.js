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

  async writeObject (obj) {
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

  async writeArray (arr) { await this.beginArray(arr.length); for (const item of arr) await this.writeObject(item); await this.endArray(); }
  async writeMap (obj) { await this.writeMapEntries(Object.entries(obj).filter(([, v]) => v !== undefined)); }
  async writeMapEntries (entries) {
    await this.beginMap();
    for (const [k, v] of entries) { if (v !== undefined) { await this.writeKey(String(k)); await this.writeObject(v); } }
    await this.endMap();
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
  async writeString (s) { this.chunks.push(String(s)); }
  async writeBytes (u8) { this.chunks.push(decodeUTF8(u8)); }
  async writeNumber (v) { this.chunks.push(String(v)); }
  async writeBoolean (v) { this.chunks.push(String(v)); }
  async writeNull () { this.chunks.push('null'); }
  result () { return this.chunks.join(''); }
}

export class BufferSink extends WriteStream {
  constructor () { super(null); this.chunks = []; this.byteLength = 0; }
  async writeBytes (u8) { const b = encodeUTF8(u8); this.chunks.push(b); this.byteLength += b.byteLength; }
  async writeString (s) { return this.writeBytes(encodeUTF8(s)); }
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
  async writeNull () { this._emit(null); }
  async writeBoolean (v) { this._emit(Boolean(v)); }
  async writeNumber (v) { this._emit(Number(v)); }
  async writeString (s) { this._emit(String(s)); }
  async writeBytes (u8) { this._emit(encodeUTF8(u8)); }
  async beginArray () { const value = []; this._emit(value); this._stack.push({ type: 'array', value }); }
  async endArray () { this._stack.pop(); }
  async beginMap () { const value = {}; this._emit(value); this._stack.push({ type: 'map', value, key: null }); }
  async writeKey (k) { this._stack[this._stack.length - 1].key = String(k); }
  async endMap () { this._stack.pop(); }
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
  constructor (writable, { endOnClose = true } = {}) { super(null); this.writable = writable; this.endOnClose = endOnClose; }
  _write (chunk) {
    return new Promise((resolve, reject) => {
      const ok = this.writable.write(chunk, err => (err ? reject(err) : resolve()));
      if (ok === false) this.writable.once('drain', resolve);
    });
  }
  writeBytes (u8) { return this._write(encodeUTF8(u8)); }
  writeString (s) { return this._write(String(s)); }
  async close () {
    if (this.closed) return;
    this.closed = true;
    if (this.endOnClose) await new Promise(resolve => this.writable.end(resolve));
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
  constructor (target, { pretty = false, indent = 2, transformString = null, transformKey = null } = {}) {
    super(target);
    this.pretty = pretty;
    this.indent = typeof indent === 'number' ? ' '.repeat(indent) : String(indent);
    this.transformString = transformString;
    this.transformKey = transformKey;
    this._stack = [];
  }

  async _beforeVal () {
    const top = this._stack[this._stack.length - 1];
    if (top?.type === 'array') {
      if (top.count > 0) await this.target.writeString(',');
      if (this.pretty) await this.target.writeString('\n' + this.indent.repeat(this._stack.length));
      top.count++;
    }
  }

  async writeNull () { await this._beforeVal(); await this.target.writeString('null'); }
  async writeBoolean (v) { await this._beforeVal(); await this.target.writeString(v ? 'true' : 'false'); }
  async writeNumber (v) { await this._beforeVal(); await this.target.writeString(Number.isFinite(v) ? String(v) : 'null'); }
  async writeString (s) {
    await this._beforeVal();
    const out = this.transformString ? this.transformString(String(s)) : String(s);
    await this.target.writeString(JSON.stringify(out));
  }
  async beginArray () { await this._beforeVal(); await this.target.writeString('['); this._stack.push({ type: 'array', count: 0 }); }
  async endArray () {
    const top = this._stack.pop();
    if (this.pretty && top.count > 0) await this.target.writeString('\n' + this.indent.repeat(this._stack.length));
    await this.target.writeString(']');
  }
  async beginMap () { await this._beforeVal(); await this.target.writeString('{'); this._stack.push({ type: 'map', count: 0 }); }
  async writeKey (k) {
    const top = this._stack[this._stack.length - 1];
    if (top.count > 0) await this.target.writeString(',');
    if (this.pretty) await this.target.writeString('\n' + this.indent.repeat(this._stack.length));
    top.count++;
    const key = this.transformKey ? this.transformKey(String(k)) : String(k);
    await this.target.writeString(JSON.stringify(key) + (this.pretty ? ': ' : ':'));
  }
  async endMap () {
    const top = this._stack.pop();
    if (this.pretty && top.count > 0) await this.target.writeString('\n' + this.indent.repeat(this._stack.length));
    await this.target.writeString('}');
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
  async writeBytes (u8) { const b = encodeUTF8(u8); this._bump(b.byteLength); return this.target.writeBytes(b); }
  async writeString (s) { this._bump(String(s).length); return this.target.writeString(s); }
  async writeEntry (rel, v) { this._bump(0, 1); return this.target.writeEntry(rel, v); }
}

export async function streamTo (source, targetStream) {
  await targetStream.writeObject(source);
  await targetStream.close();
  return typeof targetStream.result === 'function' ? targetStream.result() : targetStream;
}
