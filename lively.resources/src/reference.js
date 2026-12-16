import { ensureFolder } from 'lively.lang/string.js';

export const WRITE_ON_STREAM = Symbol.for('lively.resources.writeOnStream');
export const windowsURLPrefixRe = /^file:\/\/\/[a-z]:\//i;
export const windowsPathPrefixRe = /^[a-z]:\//i;
export const windowsRootPathRe = /^[a-z]:\/$/i;

const slashEndRe = /\/+$/;
const slashStartRe = /^\/+/;
const protocolRe = /^[a-z0-9-_\.]+:/;
const slashslashRe = /^\/\/[^\/]*/;
const urlRe = /^([^:\/]+):\/\/([^\/]*)(.*)/;
const pathDotRe = /\/\.\//g;
const pathDoubleDotRe = /\/[^\/]+\/\.\./;
const pathDoubleSlashRe = /(^|[^:])[\/]+/g;

function stripTrailingSlashes (url) {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd !== -1) {
    let end = url.length;
    while (end > schemeEnd + 3 && url[end - 1] === '/') end--;
    return url.slice(0, end);
  }
  return url.replace(slashEndRe, '');
}

export function ensurePlatformIndependentCharacters (text) {
  return typeof text === 'string' ? text.replaceAll(/\r\n/g, '\n') : text;
}

export function applyExclude (exclude, resources) {
  if (Array.isArray(exclude)) return exclude.reduce((acc, ex) => applyExclude(ex, acc), resources);
  if (typeof exclude === 'string') return resources.filter(ea => ea.path() !== exclude && ea.name() !== exclude);
  if (exclude instanceof RegExp) return resources.filter(ea => !exclude.test(ea.path()) && !exclude.test(ea.name()));
  if (typeof exclude === 'function') return resources.filter(ea => !exclude(ea));
  return resources;
}

export function parseQuery (url) {
  const [, search] = String(url).split('?');
  const query = {};
  if (!search) return query;
  for (const arg of search.split('&')) {
    const [key, ...rest] = arg.split('=');
    let val = true;
    if (rest.length) {
      val = decodeURIComponent(rest.join('='));
      if (val === 'undefined') val = undefined;
      else if (/^(true|false|null|[0-9"[{].*)$/.test(val)) {
        try { val = JSON.parse(val); } catch (_) {
          if (val[0] === '[') val = val.slice(1, -1).split(',');
        }
      }
    }
    query[key] = val;
  }
  return query;
}

export function stringifyQuery (query) {
  return Object.keys(query).map(k => `${k}=${encodeURIComponent(String(query[k]))}`).join('&');
}

export function withRelativePartsResolved (inputPath) {
  let path = inputPath;
  let result = path.replace(pathDoubleSlashRe, '$1/').replace(pathDotRe, '/');
  do { path = result; result = path.replace(pathDoubleDotRe, ''); } while (result !== path);
  return result;
}

export function relativePathBetween (pathA, pathB) {
  const mA = pathA.match(urlRe);
  const mB = pathB.match(urlRe);
  if (Boolean(mA) !== Boolean(mB) || (mA && (mA[1] !== mB[1] || mA[2] !== mB[2]))) {
    throw new Error(`[relativePathBetween] incompatible paths: ${pathA} vs. ${pathB}`);
  }
  if (mA) { pathA = mA[3]; pathB = mB[3]; }
  pathA = withRelativePartsResolved(pathA);
  pathB = withRelativePartsResolved(pathB);
  if (pathA === pathB) return '';
  const p1 = pathB.replace(/^\/+/, '').split('/');
  const p2 = pathA.replace(/^\/+/, '').split('/');
  let i = 0;
  while (i < p2.length && p1[i] && p1[i] === p2[i]) i++;
  const relPath = '../'.repeat(Math.max(0, p2.length - i - 1)) + p1.slice(i).join('/');
  if (!relPath) throw new Error('pathname differs in relativePathFrom ' + pathA + ' vs ' + pathB);
  return relPath;
}

export function join (pathA, pathB) {
  return withRelativePartsResolved(stripTrailingSlashes(pathA) + '/' + pathB.replace(slashStartRe, ''));
}

export function parent (path) {
  return path.startsWith('/') ? path.replace(slashEndRe, '').split('/').slice(0, -1).join('/') + '/' : '';
}

export function parents (path) {
  const result = [];
  for (let p = parent(path); p; p = parent(p)) {
    result.unshift(p);
    if (p === '/') break;
  }
  return result;
}

export class Reference {
  static from (urlOrRef) {
    if (urlOrRef && urlOrRef.isReference && !urlOrRef.isResource) return urlOrRef;
    if (urlOrRef && (urlOrRef.isResource || urlOrRef.isReference)) return new Reference(urlOrRef.url);
    return new Reference(urlOrRef);
  }

  constructor (url) {
    if (!url) throw new Error('Cannot create reference without url');
    this.url = String(url);
  }

  get isReference () { return true; }
  withURL (url) { return new Reference(url); }
  toString () { return `${this.constructor.name}("${this.url}")`; }

  equals (other) {
    if (!other) return false;
    let a = this.url;
    let b = typeof other === 'string' ? other : other.url;
    if (!b) return false;
    if (a.endsWith('/')) a = a.slice(0, -1);
    if (b.endsWith('/')) b = b.slice(0, -1);
    return a === b;
  }

  path () {
    const p = this.url.replace(protocolRe, '').replace(slashslashRe, '');
    return p === '' ? '/' : p;
  }

  pathWithoutQuery () { return this.path().split('?')[0]; }

  name () {
    let p = this.pathWithoutQuery();
    if (p.endsWith('/')) p = p.slice(0, -1);
    return decodeURIComponent(p.slice(p.lastIndexOf('/') + 1));
  }

  ext () {
    if (this.url.endsWith('/')) return '';
    return (this.url.match(/\.([^\/\.]+)$/)?.[1] || '').toLowerCase();
  }

  nameWithoutExt () {
    const n = this.name();
    const idx = n.lastIndexOf('.');
    return idx > 0 ? n.slice(0, idx) : n;
  }

  scheme () { return this.url.split(':')[0]; }

  host () {
    const idx = this.url.indexOf('://');
    if (idx === -1) return null;
    const rest = this.url.slice(idx + 3);
    const slash = rest.indexOf('/');
    return slash > -1 ? rest.slice(0, slash) : rest;
  }

  schemeAndHost () {
    return this.isRoot() ? this.asFile().url : this.url.slice(0, this.url.length - this.path().length);
  }

  parent () {
    return this.isRoot()
      ? null
      : this.withURL(stripTrailingSlashes(this.url.split('?')[0]).split('/').slice(0, -1).join('/') + '/');
  }

  parents () {
    const res = [];
    for (let p = this.parent(); p; p = p.parent()) res.unshift(p);
    return res;
  }

  isParentOf (otherRef) {
    const other = Reference.from(otherRef);
    return other.schemeAndHost() === this.schemeAndHost() && other.parents().some(p => p.equals(this));
  }

  query () { return parseQuery(this.url); }

  withQuery (queryObj) {
    const [base] = this.url.split('?');
    return this.withURL(`${base}?${stringifyQuery({ ...this.query(), ...queryObj })}`);
  }

  commonDirectory (otherRef) {
    const other = Reference.from(otherRef);
    if (other.schemeAndHost() !== this.schemeAndHost()) return null;
    if (this.isDirectory() && other.equals(this)) return this;
    if (this.isRoot()) return this.asDirectory();
    if (other.isRoot()) return this.withURL(other.asDirectory().url);
    const mine = this.parents();
    const theirs = other.parents();
    let common = this.root();
    for (let i = 0; i < mine.length; i++) {
      if (!theirs[i] || !theirs[i].equals(mine[i])) return common;
      common = mine[i];
    }
    return common;
  }

  withRelativePartsResolved () {
    const p = this.path();
    let resolved = withRelativePartsResolved(p);
    if (resolved === p) return this;
    if (resolved.startsWith('/')) resolved = resolved.slice(1);
    const rootUrl = this.root().url;
    if (windowsURLPrefixRe.test(rootUrl) && resolved[1] === ':' && windowsPathPrefixRe.test(resolved)) {
      resolved = resolved.slice(3);
    }
    return this.withURL(rootUrl + resolved);
  }

  relativePathFrom (fromRef) { return relativePathBetween(Reference.from(fromRef).url, this.url); }
  withPath (p) { return (this.isRoot() ? this : this.root()).join(p); }
  join (p) { return this.withURL(stripTrailingSlashes(this.url) + '/' + String(p).replace(slashStartRe, '')); }
  isRoot () { return this.path() === '/' || /^file:\/\/\/[a-z]:\/$/i.test(this.url); }
  isFile () { return !this.isRoot() && !slashEndRe.test(this.url); }
  isDirectory () { return !this.isFile(); }
  asDirectory () { return this.url.endsWith('/') ? this : this.withURL(ensureFolder(this.url)); }
  asFile () { return this.url.endsWith('/') ? this.withURL(stripTrailingSlashes(this.url)) : this; }
  root () {
    if (this.isRoot()) return this;
    const winMatch = this.url.match(windowsURLPrefixRe);
    if (winMatch) return this.withURL(winMatch[0]);
    return this.withURL(this.url.slice(0, -this.path().length) + '/');
  }
}

export default Reference;
