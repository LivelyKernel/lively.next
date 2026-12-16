import { Resource, Reference, AbstractStore } from 'lively.resources';
import { runCommand } from './client-command.js';
import { fileInfo, findFiles } from './client-fs-helper.js';
import { string, obj } from 'lively.lang';

export class ShellStore extends AbstractStore {
  constructor (options = {}) { super(); this.options = options; }
  _path (ref) { return typeof ref === 'string' ? ref : Reference.from(ref).url; }

  async _exec (cmdStr, extraOpts = {}, failMsg = null) {
    const cmd = runCommand(cmdStr, { ...this.options, ...extraOpts });
    await cmd.whenDone();
    if (failMsg && cmd.exitCode) throw new Error(`${failMsg}: ${cmd.stderr}`);
    return cmd;
  }

  async get (ref) { const p = this._path(ref); return (await this._exec(`cat "${p}"`, {}, `Read ${p} failed`)).output; }

  async put (ref, content) {
    const p = this._path(ref);
    await this._exec(content ? `touch "${p}" && tee "${p}"` : `echo -n > "${p}"`, content ? { stdin: String(content) } : {}, `Write ${p} failed`);
    return content;
  }

  async mkdir (ref) { const p = this._path(ref); await this._exec(`mkdir -p "${p}"`, {}, `${p} cannot create directory`); return Reference.from(p); }
  async isDirectory (ref) { return (await this._exec(`test -d "${this._path(ref)}"`)).exitCode === 0; }
  async isFile (ref) { return (await this._exec(`test -f "${this._path(ref)}"`)).exitCode === 0; }
  async exists (ref) { return (await this.isDirectory(ref)) || (await this.isFile(ref)); }
  async delete (ref) { const p = this._path(ref); await this._exec(`rm -rf "${p}"`, {}, `Remove of ${p} failed`); }
  async stat (ref) { return obj.dissoc(await fileInfo(this._path(ref), this.options), ['fileName', 'path', 'rootDirectory']); }

  async compressWrite (ref, content, algo = 'gzip') {
    const p = this._path(ref);
    const bin = algo === 'brotli' ? 'brotli' : 'gzip';
    await this._exec(`${bin} > "${p}"`, { stdin: String(content) }, `${bin} compression of ${p} failed`);
  }
}

export default class ShellClientResource extends Resource {
  static get defaultL2lClient () { return this._defaultL2lClient || _defaultL2LClient; } // eslint-disable-line no-use-before-define
  static set defaultL2lClient (l2lClient) { this._defaultL2lClient = _defaultL2LClient = l2lClient; } // eslint-disable-line no-use-before-define

  constructor (url, l2lClient, options = {}) {
    const opts = { ...options, l2lClient: l2lClient || ShellClientResource.defaultL2lClient };
    super(url, { store: new ShellStore(opts) });
    this.options = opts;
  }

  newResource (url) { return new this.constructor(url, this.options.l2lClient, this.options); }
  isDirectory () { return this.store.isDirectory(this.url); }
  isFile () { return this.store.isFile(this.url); }
  async gzip (content) { await this.store.compressWrite(this.url, content, 'gzip'); return this; }
  async brotli (content) { await this.store.compressWrite(this.url, content, 'brotli'); return this; }

  async dirList (depth = 1, opts = {}) {
    let { exclude } = opts;
    if (Array.isArray(exclude)) exclude = '-iname ' + exclude.map(string.print).join(' -o -iname ');
    const { url, options: { l2lClient } } = this;
    const fileInfos = await findFiles('*', { exclude, depth, rootDirectory: url, l2lClient });
    if (fileInfos[0].path.replace(/\/$/, '') === this.url.replace(/\/$/, '')) fileInfos.shift();
    return fileInfos.map(info => {
      const path = info.isDirectory ? info.path.replace(/\/?$/, '/') : info.path;
      return new this.constructor(path, l2lClient, this.options).assignProperties(obj.dissoc(info, ['fileName', 'path', 'rootDirectory']));
    });
  }
}

let _defaultL2LClient;

export const resourceExtension = {
  name: 'shell-client',
  matches: (url) => url.startsWith('/') || url.match(/[a-z]:\\/i),
  resourceClass: ShellClientResource
};
