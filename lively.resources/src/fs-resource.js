/* global process */
import { promises as fsp, createWriteStream, createReadStream } from 'fs';
import Resource from './resource.js';
import Reference from './reference.js';
import { AbstractStore, checkAborted } from './store.js';
import { NodeWritableSink, decodeUTF8 } from './streams.js';
import { windowsURLPrefixRe, windowsRootPathRe, ensurePlatformIndependentCharacters, withRelativePartsResolved } from './helpers.js';
import { parallel } from 'lively.lang/promise.js';

export function fileURLToPathname (url) {
  const parsed = new URL(url);
  const pathname = parsed.pathname
    .replace(/%2f/ig, match => `%25${match.slice(1)}`)
    .replace(/%5c/ig, match => `%25${match.slice(1)}`);
  let decodedPath = decodeURIComponent(pathname);
  if (parsed.host) decodedPath = `//${parsed.host}${decodedPath}`;
  return decodedPath.replace(/^\/([a-z]:\/)/i, '$1').replace(/\\/g, '/');
}

const statToProps = st => ({
  lastModified: st.mtime, created: st.ctime, size: st.size,
  type: st.isDirectory() ? 'directory' : 'file',
  isDirectory: st.isDirectory(), isLink: st.isSymbolicLink()
});

export class FileStore extends AbstractStore {
  _pathname (ref) { return fileURLToPathname(Reference.from(ref).url); }
  async stat (ref, opts) { checkAborted(opts); return statToProps(await fsp.lstat(this._pathname(ref))); }
  async rawStat (ref, opts) { checkAborted(opts); return fsp.lstat(this._pathname(ref)); }

  async get (ref, opts = {}) {
    checkAborted(opts);
    const data = await fsp.readFile(this._pathname(ref));
    return opts.binary ? data : String(data);
  }

  async put (ref, content, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref);
    if (r.isDirectory()) throw new Error(`Cannot write into a directory: ${this._pathname(r)}`);
    const payload = ensurePlatformIndependentCharacters(content);
    await fsp.writeFile(this._pathname(r), payload);
    return payload;
  }

  async mkdir (ref, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref);
    if (r.isFile()) throw new Error(`Cannot mkdir on a file: ${this._pathname(r)}`);
    await fsp.mkdir(this._pathname(r));
    return r;
  }

  async exists (ref, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref);
    return r.isRoot() ? true : fsp.access(this._pathname(r)).then(() => true, () => false);
  }

  async delete (ref, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref);
    if (!(await this.exists(r, opts))) return;
    if (r.isDirectory()) {
      for (const child of await this.children(r, opts)) await this.delete(child, opts);
      await fsp.rmdir(this._pathname(r));
    } else {
      await fsp.unlink(this._pathname(r));
    }
  }

  async children (ref, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref).asDirectory();
    const names = await fsp.readdir(this._pathname(r));
    const statFn = opts.statRef || (child => fsp.lstat(this._pathname(child)));
    return parallel(names.map(name => async () => {
      let child = r.join(name);
      const st = await statFn(child);
      if (st.isDirectory()) child = child.asDirectory();
      child._statProps = statToProps(st);
      return child;
    }), 16);
  }

  async rename (fromRef, targetStore, toRef, opts = {}) {
    checkAborted(opts);
    if (targetStore !== this) return super.rename(fromRef, targetStore, toRef, opts);
    const src = Reference.from(fromRef);
    const dst = Reference.from(toRef);
    if (src.isFile()) {
      const target = dst.asFile();
      await fsp.rename(this._pathname(src), this._pathname(target));
      return target;
    }
    const targetDir = dst.asDirectory();
    await this.ensureExistance(targetDir, undefined, opts);
    const all = await this.dirList(src, 'infinity', opts);
    for (const entry of all) {
      if (entry.isDirectory()) await this.ensureExistance(targetDir.join(entry.relativePathFrom(src)), undefined, opts);
    }
    for (const entry of all) {
      if (entry.isFile()) await this.rename(entry, this, targetDir.join(entry.relativePathFrom(src)), opts);
    }
    await this.delete(src, opts);
    return targetDir;
  }

  writeStreamAt (ref) { return new NodeWritableSink(createWriteStream(this._pathname(ref))); }

  async streamTo (ref, writeStream, opts = {}) {
    checkAborted(opts);
    const r = Reference.from(ref);
    if (!r.isFile()) return super.streamTo(r, writeStream, opts);
    for await (const chunk of createReadStream(this._pathname(r))) {
      checkAborted(opts);
      if (opts.binary) await writeStream.writeBytes(chunk);
      else await writeStream.writeString(decodeUTF8(chunk));
    }
  }
}

export const defaultFileStore = new FileStore();

export class NodeJSFileResource extends Resource {
  constructor (url, opts = {}) { super(url, { ...opts, store: opts?.store || defaultFileStore }); }
  get isNodeJSFileResource () { return true; }
  path () { return fileURLToPathname(this.url); }

  root () {
    if (this.isRoot()) return this;
    const parsed = new URL(this.url);
    return this.newResource(`file://${parsed.host}/`);
  }

  schemeAndHost () {
    const parsed = new URL(this.url);
    return `file://${parsed.host}`;
  }

  withRelativePartsResolved () {
    const parsed = new URL(this.url);
    const resolvedPathname = withRelativePartsResolved(parsed.pathname);
    const resolvedURL = `file://${parsed.host}${resolvedPathname}${parsed.search}${parsed.hash}`;
    if (resolvedURL === this.url) return this;
    return this.newResource(resolvedURL);
  }

  stat () { return this.store.rawStat(this.ref, this._storeOpts()); }
  async isEmptyDirectory () { return (await this.dirList()).length === 0; }

  async dirList (depth = 1, opts = {}) {
    const storeOpts = { ...this._storeOpts(opts), statRef: childRef => this.newResource(childRef.url).stat() };
    const refs = await this.store.dirList(this.ref, depth, storeOpts);
    return refs.map(r => this.newResource(r.url).assignProperties(r._statProps));
  }

  async rename (toResource) {
    if (!(toResource instanceof this.constructor)) return super.rename(toResource);
    const dst = await this.store.rename(this.ref, this.store, toResource.ref, this._storeOpts());
    return this.newResource(dst.url);
  }

  makeProxied () { return this; }
  _assignPropsFromStat (stat) { return this.assignProperties(statToProps(stat)); }
  _createWriteStream () { return createWriteStream(this.path()); }
  _createReadStream () { return createReadStream(this.path()); }
}

export class NodeJSWindowsFileResource extends NodeJSFileResource {
  constructor (url, opts) {
    if (url.slice(0, 8) !== 'file:///' && url.slice(0, 7) === 'file://') url = 'file:///' + url.slice(7);
    if (url.includes('\\')) url = url.replace(/\\/g, '/');
    super(url, opts);
  }

  isRoot () { return !!this.path().match(windowsRootPathRe); }

  root () {
    if (this.isRoot()) return this;
    const m = this.url.match(windowsURLPrefixRe);
    if (m) return this.newResource(m[0]);
    throw new Error('Could not determine root path of windows file resource for url ' + this.url);
  }
}

export const resourceExtension = {
  name: 'nodejs-file-resource',
  matches: url => url.startsWith('file:'),
  resourceClass: typeof process !== 'undefined' && process.platform === 'win32' ? NodeJSWindowsFileResource : NodeJSFileResource
};
