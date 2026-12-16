import { Resource, Reference, AbstractStore, HierarchicalStore, registerExtension } from 'lively.resources';
import Database from './database.js';

const PROP_NAMES = ['created', 'lastModified', 'mode', 'group', 'user', 'contentType', 'type', 'etag', 'size'];

export class StorageDatabase extends Database {
  static ensureDB (name, options) { return super.ensureDB('lively.storage-' + name, options); }
}

export class PouchDBStore extends AbstractStore {
  constructor (db) { super(); this.db = db; }
  _key (ref) { return typeof ref === 'string' && !ref.includes('://') ? ref : Reference.from(ref).pathWithoutQuery(); }
  get (ref) { return this.db.get(this._key(ref)); }
  async put (ref, value) { await this.db.set(this._key(ref), value); return value; }
  async exists (ref) { return Boolean(await this.db.get(this._key(ref))); }

  async delete (ref) {
    const prefix = this._key(ref);
    const matching = await this.db.docList({ startkey: prefix, endkey: prefix + '\uffff' });
    if (matching.length) await this.db.setDocuments(matching.map(({ id: _id, rev: _rev }) => ({ _id, _rev, _deleted: true })));
  }

  async keys (prefix = '') {
    return (await this.db.docList(prefix ? { startkey: prefix, endkey: prefix + '\uffff' } : {})).map(ea => ea.id);
  }

  docsByPrefix (prefix) { return this.db.getAll({ startkey: prefix, endkey: prefix + '\uffff' }); }
}

export default class LivelyStorageResource extends Resource {
  get canDealWithJSON () { return true; }
  get db () { return this._db || (this._db = StorageDatabase.ensureDB(this.host())); }

  _activeStore () {
    if (!this.__storageStore) {
      this._pouchStore = new PouchDBStore(this.db);
      this.__storageStore = new HierarchicalStore(this._pouchStore);
    }
    return this.__storageStore;
  }

  async read () {
    const content = await this._activeStore().get(this.ref);
    return !content ? '' : (typeof content === 'string' ? content : JSON.stringify(content));
  }

  async readJson () {
    const content = await this._activeStore().get(this.ref);
    return typeof content === 'string' ? JSON.parse(content) : content;
  }

  async write (content) { await this._activeStore().put(this.ref, content || ''); return this; }
  writeJson (obj) { return this.write(obj); }
  async remove () { this._activeStore(); await this._pouchStore.delete(this.ref); return this; }
  readProperties () { return this.db.get(this.pathWithoutQuery()); }

  async dirList (depth = 1, opts = {}) {
    const dir = this.asDirectory();
    const refs = await this._activeStore().dirList(dir.ref, depth, opts);
    const docsByPath = new Map((await this._pouchStore.docsByPrefix(dir.pathWithoutQuery())).map(d => [d._id, d]));
    return refs.map(ref => {
      const child = this.newResource(Reference.from(ref).url);
      const doc = docsByPath.get(child.pathWithoutQuery());
      if (doc) {
        for (const prop of PROP_NAMES) {
          const val = doc[prop];
          child[prop] = (prop === 'lastModified' || prop === 'created') && typeof val === 'string' ? new Date(val) : val;
        }
      }
      return child;
    });
  }
}

export const resourceExtension = {
  name: 'lively.storage',
  matches: (url) => url.startsWith('lively.storage:'),
  resourceClass: LivelyStorageResource
};

registerExtension(resourceExtension);
