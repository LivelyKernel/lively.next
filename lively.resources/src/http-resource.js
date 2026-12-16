/* global fetch, DOMParser, XPathEvaluator, XPathResult, System, global, process, XMLHttpRequest, AbortSignal, DOMException */
import Resource from './resource.js';
import Reference from './reference.js';
import { AbstractStore } from './store.js';
import { ProxyStore, NotifyingStore } from './combinators.js';
import { decodeUTF8, encodeUTF8 } from './streams.js';
import { ensurePlatformIndependentCharacters } from './helpers.js';
import { promise, num } from 'lively.lang';

const propertyNodeMap = {
  getlastmodified: 'lastModified',
  creationDate: 'created',
  getetag: 'etag',
  getcontentlength: 'size',
  resourcetype: 'type',
  getcontenttype: 'contentType'
};

function readXMLPropfindResult (xmlString) {
  const doc = new DOMParser().parseFromString(xmlString, 'text/xml');
  const ns = xmlString.match(/\/([a-z]+?):multistatus/i)?.[1] || 'd';
  const xpe = new XPathEvaluator();
  const root = doc.documentElement;
  const nsResolver = xpe.createNSResolver(root);
  const evalXPath = (expr, node) => xpe.evaluate(expr, node, nsResolver, XPathResult.ANY_TYPE, null);
  const nodes = [];
  const iter = evalXPath(`/${ns}:multistatus/${ns}:response`, root);
  for (let n = iter.iterateNext(); n; n = iter.iterateNext()) nodes.push(n);
  return nodes.map(node => {
    const props = {};
    const propsNode = evalXPath(`${ns}:propstat/${ns}:prop`, node).iterateNext();
    for (const child of Array.from(propsNode.childNodes)) {
      const key = propertyNodeMap[child.tagName.replace(/[^:]+:/, '')];
      let val = child.textContent;
      if (key === 'lastModified' || key === 'created') val = new Date(val);
      else if (key === 'size') val = Number(val);
      props[key] = val;
    }
    const urlNode = evalXPath(`${ns}:href`, node).iterateNext();
    props.url = urlNode.textContent || urlNode.text;
    return props;
  });
}

// MIT License Copyright (c) Sindre Sorhus <sindresorhus@gmail.com>
export const binaryExtensions = ['3ds', '3g2', '3gp', '7z', 'a', 'aac', 'adp', 'ai', 'aif', 'aiff', 'alz', 'ape', 'apk', 'ar', 'arj', 'asf', 'au', 'avi', 'bak', 'bh', 'bin', 'bk', 'bmp', 'btif', 'bz2', 'bzip2', 'cab', 'caf', 'cgm', 'class', 'cmx', 'cpio', 'cr2', 'csv', 'cur', 'dat', 'deb', 'dex', 'djvu', 'dll', 'dmg', 'dng', 'doc', 'docm', 'docx', 'dot', 'dotm', 'dra', 'DS_Store', 'dsk', 'dts', 'dtshd', 'dvb', 'dwg', 'dxf', 'ecelp4800', 'ecelp7470', 'ecelp9600', 'egg', 'eol', 'eot', 'epub', 'exe', 'f4v', 'fbs', 'fh', 'fla', 'flac', 'fli', 'flv', 'fpx', 'fst', 'fvt', 'g3', 'gif', 'graffle', 'gz', 'gzip', 'h261', 'h263', 'h264', 'icns', 'ico', 'ief', 'img', 'ipa', 'iso', 'jar', 'jpeg', 'jpg', 'jpgv', 'jpm', 'jxr', 'key', 'ktx', 'lha', 'lvp', 'lz', 'lzh', 'lzma', 'lzo', 'm3u', 'm4a', 'm4v', 'mar', 'mdi', 'mht', 'mid', 'midi', 'mj2', 'mka', 'mkv', 'mmr', 'mng', 'mobi', 'mov', 'movie', 'mp3', 'mp4', 'mp4a', 'mpeg', 'mpg', 'mpga', 'mxu', 'nef', 'npx', 'numbers', 'o', 'oga', 'ogg', 'ogv', 'otf', 'pages', 'pbm', 'pcx', 'pdf', 'pea', 'pgm', 'pic', 'png', 'pnm', 'pot', 'potm', 'potx', 'ppa', 'ppam', 'ppm', 'pps', 'ppsm', 'ppsx', 'ppt', 'pptm', 'pptx', 'psd', 'pya', 'pyc', 'pyo', 'pyv', 'qt', 'rar', 'ras', 'raw', 'rgb', 'rip', 'rlc', 'rmf', 'rmvb', 'rtf', 'rz', 's3m', 's7z', 'scpt', 'sgi', 'shar', 'sil', 'sketch', 'slk', 'smv', 'so', 'sub', 'swf', 'tar', 'tbz', 'tbz2', 'tga', 'tgz', 'thmx', 'tif', 'tiff', 'tlz', 'ttc', 'ttf', 'txz', 'udf', 'uvh', 'uvi', 'uvm', 'uvp', 'uvs', 'uvu', 'viv', 'vob', 'war', 'wav', 'wax', 'wbmp', 'wdp', 'weba', 'webm', 'webp', 'whl', 'wim', 'wm', 'wma', 'wmv', 'wmx', 'woff', 'woff2', 'wvx', 'xbm', 'xif', 'xla', 'xlam', 'xls', 'xlsb', 'xlsm', 'xlsx', 'xlt', 'xltm', 'xltx', 'xm', 'xmind', 'xpi', 'xpm', 'xwd', 'xz', 'z', 'zip', 'zipx'];

function isNodeRuntime () {
  try {
    const env = typeof System !== 'undefined' && System.get('@system-env');
    if (env) return !!env.node && !env.browser && !env.nw;
  } catch (_) {}
  return typeof window === 'undefined' && typeof global !== 'undefined' && typeof process !== 'undefined' && !!process.versions?.node;
}

const isNode = isNodeRuntime();
const defaultOrigin = () => (typeof System !== 'undefined' && System.baseURL) || document.location.origin;

function requestError (targetUrl, opts, method, cause, requestURL = opts?.useProxy ? opts.proxyDomain || defaultOrigin() : targetUrl) {
  const proxy = requestURL === targetUrl ? '' : ` via proxy ${requestURL}`;
  const hint = !isNode && cause?.name === 'TypeError'
    ? ' Check network connectivity and the server\'s CORS policy; browsers do not expose the exact CORS failure to JavaScript.'
    : '';
  const message = String(cause?.message || cause);
  const error = new Error(`Cannot ${method} ${targetUrl}${proxy}: ${message}${/[.!?]$/.test(message) ? '' : '.'}${hint}`);
  error.name = cause?.name || 'Error';
  error.cause = cause;
  return error;
}

function requestSignal ({ signal, timeout } = {}) {
  if (timeout == null) return signal;
  if (!Number.isSafeInteger(timeout) || timeout < 0) {
    throw new RangeError('Request timeout must be a non-negative safe integer in milliseconds');
  }
  const timed = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, timed]) : timed;
}

async function readResponseBody (targetUrl, opts, method, response, type = 'text') {
  try { return await response[type](); } catch (err) { throw requestError(targetUrl, opts, method, err); }
}

function resolveProxyRequest (targetUrl, opts = {}, extraHeaders = {}) {
  const headers = { ...extraHeaders, ...(opts.headers || {}) };
  let url = targetUrl;
  if (opts.useProxy) {
    Object.assign(headers, { 'cache-control': 'no-cache', 'x-lively-proxy-request': targetUrl });
    url = opts.proxyDomain || defaultOrigin();
  }
  return { url, headers };
}

async function makeRequest (targetUrl, opts = {}, method = 'GET', body, extraHeaders = {}) {
  const useCors = opts.useCors !== undefined ? opts.useCors : true;
  const { url, headers } = resolveProxyRequest(targetUrl, opts, extraHeaders);
  const fetchOpts = { method, redirect: 'follow', headers };
  if (useCors) fetchOpts.mode = 'cors';
  if (body !== undefined && body !== null) fetchOpts.body = body;
  try {
    const signal = requestSignal(opts);
    if (signal) fetchOpts.signal = signal;
    return await fetch(url, fetchOpts);
  } catch (err) {
    throw requestError(targetUrl, opts, method, err, url);
  }
}

export function upload (resourceOrOpts, body) {
  const targetUrl = resourceOrOpts.url;
  const { useProxy = true, useCors = true, onLoad = () => {}, onProgress = () => {} } = resourceOrOpts;
  const { url, headers } = resolveProxyRequest(targetUrl, { ...resourceOrOpts, useProxy }, useProxy ? { pragma: 'no-cache' } : {});
  let signal;
  try { signal = requestSignal(resourceOrOpts); } catch (err) {
    return Promise.reject(requestError(targetUrl, resourceOrOpts, 'PUT', err, url));
  }
  if (typeof XMLHttpRequest === 'undefined') {
    const fetchOpts = { method: 'PUT', body, headers, redirect: 'follow', ...(signal ? { signal } : {}) };
    return fetch(url, fetchOpts).then(
      async res => {
        let payload = null;
        try { payload = await res.clone().json(); } catch (_) {}
        onLoad(payload);
        return res;
      },
      err => { throw requestError(targetUrl, resourceOrOpts, 'PUT', err, url); }
    );
  }
  const xhr = new XMLHttpRequest();
  const res = promise.deferred();
  xhr.open('PUT', url);
  const cleanup = () => signal?.removeEventListener('abort', abort);
  const fail = cause => { cleanup(); res.reject(requestError(targetUrl, resourceOrOpts, 'PUT', cause, url)); };
  const abort = () => xhr.abort();
  xhr.onerror = () => fail(new TypeError('Network request failed'));
  xhr.onabort = () => fail(signal?.reason || new DOMException('Request aborted', 'AbortError'));
  xhr.ontimeout = () => fail(new DOMException('Request timed out', 'TimeoutError'));
  for (const header in headers) xhr.setRequestHeader(header, headers[header]);
  xhr.upload.addEventListener('progress', onProgress);
  xhr.responseType = 'json';
  xhr.onload = () => { cleanup(); onLoad(xhr.response); res.resolve(xhr); };
  if (useCors) xhr.withCredentials = true;
  if (signal?.aborted) { fail(signal.reason); return res.promise; }
  signal?.addEventListener('abort', abort, { once: true });
  try { xhr.send(body); } catch (err) { fail(err); }
  return res.promise;
}

export class HttpWebDAVStore extends AbstractStore {
  constructor (defaultOpts = {}) { super(); this.defaultOpts = defaultOpts; }

  _opts (opts = {}) {
    return {
      errorOnHTTPStatusCodes: true, useCors: false, useProxy: false,
      ...this.defaultOpts, ...opts,
      headers: { ...(this.defaultOpts.headers || {}), ...(opts.headers || {}) }
    };
  }

  async get (ref, opts = {}) {
    const r = Reference.from(ref);
    const merged = this._opts(opts);
    const res = await makeRequest(r.url, merged, 'GET');
    opts.onResponse?.(res);
    if (!res.ok && merged.errorOnHTTPStatusCodes) throw new Error(`Cannot read ${r.url}: ${res.statusText} ${res.status}`);
    const binary = merged.binary !== undefined ? merged.binary : (r.isFile() && binaryExtensions.includes(r.ext()));
    if (!binary) return readResponseBody(r.url, merged, 'GET', res, 'text');
    if (binary === 'blob') return readResponseBody(r.url, merged, 'GET', res, 'blob');
    if (typeof res.arrayBuffer === 'function') return readResponseBody(r.url, merged, 'GET', res, 'arrayBuffer');
    if (typeof res.buffer === 'function') return readResponseBody(r.url, merged, 'GET', res, 'buffer');
    throw new Error(`Don't know how to read binary resource ${r.url}`);
  }

  async put (ref, content, opts = {}) {
    const r = Reference.from(ref);
    if (!r.isFile()) throw new Error(`Cannot write a non-file: ${r.url}`);
    const merged = this._opts(opts);
    const payload = ensurePlatformIndependentCharacters(content);
    const res = await upload({ ...merged, url: r.url }, payload);
    if (!num.between(res.status, 200, 300) && merged.errorOnHTTPStatusCodes) {
      throw new Error(`Cannot write ${r.url}: ${res.statusText} ${res.status}`);
    }
    return payload;
  }

  async merge (ref, body = null, opts = {}) {
    const r = Reference.from(ref);
    const merged = this._opts(opts);
    const payload = body !== null && typeof body !== 'string' ? JSON.stringify(body) : body;
    const res = await makeRequest(r.url, merged, 'POST', payload);
    opts.onResponse?.(res);
    const text = await readResponseBody(r.url, merged, 'POST', res, 'text');
    let json, parsed = false;
    if (text && res.headers?.get?.('content-type') === 'application/json') {
      try { json = JSON.parse(text); parsed = true; } catch (_) {}
    }
    if (!res.ok && merged.errorOnHTTPStatusCodes) throw new Error(`Error in POST ${r.url}: ${text || res.statusText}`);
    return parsed ? json : text;
  }

  async mkdir (ref, opts = {}) {
    const r = Reference.from(ref);
    if (r.isFile()) throw new Error(`Cannot mkdir on a file: ${r.url}`);
    const merged = this._opts(opts);
    const res = await makeRequest(r.url, merged, 'MKCOL');
    if (!res.ok && merged.errorOnHTTPStatusCodes) throw new Error(`Cannot create directory ${r.url}: ${res.statusText} ${res.status}`);
    return r;
  }

  async exists (ref, opts = {}) {
    const r = Reference.from(ref);
    return r.isRoot() || !!(await makeRequest(r.url, this._opts(opts), 'HEAD')).ok;
  }

  async delete (ref, opts = {}) { await makeRequest(Reference.from(ref).url, this._opts(opts), 'DELETE'); }

  async _propfind (ref, opts = {}) {
    const r = Reference.from(ref);
    const merged = this._opts(opts);
    const res = await makeRequest(r.url, merged, 'PROPFIND', null, { 'Content-Type': 'text/xml' });
    if (!res.ok && merged.errorOnHTTPStatusCodes) throw new Error(`Error in dirList for ${r.url}: ${res.statusText}`);
    const xmlString = await readResponseBody(r.url, merged, 'PROPFIND', res, 'text');
    const root = r.root();
    return readXMLPropfindResult(xmlString).map(props => Object.assign(root.join(props.url), { _davProps: props }));
  }

  async children (ref, opts = {}) { const entries = await this._propfind(ref, opts); entries.shift(); return entries; }
  async stat (ref, opts = {}) { return (await this._propfind(ref, opts))[0]?._davProps || {}; }

  async streamTo (ref, writeStream, opts = {}) {
    const r = Reference.from(ref);
    if (!r.isFile()) return super.streamTo(r, writeStream, opts);
    const merged = this._opts(opts);
    const res = await makeRequest(r.url, merged, 'GET');
    if (!res.ok && merged.errorOnHTTPStatusCodes) throw new Error(`Cannot read ${r.url}: ${res.statusText} ${res.status}`);
    const binary = merged.binary !== undefined ? merged.binary : binaryExtensions.includes(r.ext());
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        if (binary) await writeStream.writeBytes(encodeUTF8(chunk));
        else await writeStream.writeString(decodeUTF8(chunk));
      }
      return;
    }
    await writeStream.writeObject(binary ? new Uint8Array(await res.arrayBuffer()) : await res.text());
  }
}

export const defaultHttpStore = new HttpWebDAVStore();

export default class WebDAVResource extends Resource {
  constructor (url, opts = {}) {
    super(url, { ...opts, store: opts?.store || defaultHttpStore });
    this.onLoad = opts.onLoad || (() => {});
    this.onProgress = opts.onProgress || (() => {});
    this.useProxy = Object.prototype.hasOwnProperty.call(opts, 'useProxy') ? opts.useProxy : false;
    this.proxyDomain = opts.proxyDomain || undefined;
    this.useCors = Object.prototype.hasOwnProperty.call(opts, 'useCors') ? opts.useCors : false;
    this.headers = opts.headers || {};
    this.binary = this.isFile() ? binaryExtensions.includes(this.ext()) : false;
    this.errorOnHTTPStatusCodes = Object.prototype.hasOwnProperty.call(opts, 'errorOnHTTPStatusCodes') ? opts.errorOnHTTPStatusCodes : true;
  }

  get isHTTPResource () { return true; }

  _httpProps () {
    return {
      headers: this.headers, useCors: this.useCors, useProxy: this.useProxy,
      proxyDomain: this.proxyDomain, signal: this.signal, timeout: this.timeout,
      onLoad: this.onLoad, onProgress: this.onProgress,
      errorOnHTTPStatusCodes: this.errorOnHTTPStatusCodes
    };
  }

  _storeOpts (extra = {}) {
    return { ...this._httpProps(), binary: this.binary, resource: this, onResponse: res => { this.lastResponse = res; }, ...extra };
  }

  _activeStore () {
    let s = this.store || defaultHttpStore;
    if (this.useProxy) s = new ProxyStore(this.proxyDomain, s);
    return new NotifyingStore(s, { deleteTopic: null, mkdirTopic: null });
  }

  join (path) { return Object.assign(super.join(path), this._httpProps()); }

  makeProxied (proxyDomain) {
    if (proxyDomain !== undefined) this.proxyDomain = proxyDomain;
    return this.useProxy ? this : new this.constructor(this.url, { ...this._httpProps(), useProxy: true });
  }

  noErrorOnHTTPStatusCodes () { this.errorOnHTTPStatusCodes = false; return this; }

  async dirList (depth = 1, opts = {}) {
    const refs = await this._activeStore().dirList(this.ref, depth, this._storeOpts(opts));
    return refs.map(r => this.newResource(r.url).assignProperties(r._davProps));
  }
}

export var resourceExtension = {
  name: 'http-webdav-resource',
  matches: (url) => url.startsWith('http:') || url.startsWith('https:'),
  resourceClass: WebDAVResource
};
