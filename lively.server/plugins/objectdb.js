import { ObjectDBInterface, createObjectDBActionStore, serializeObjectDBError } from 'lively.storage';
import { readBody } from '../util.js';

export default class ObjectDBPlugin {
  constructor () {
    this.path = '/objectdb';
    this.actionStore = createObjectDBActionStore(ObjectDBInterface, { baseURL: '/objectdb/' });
  }

  setOptions (opts) {}

  toString () { return `<${this.pluginId}>`; }

  get pluginId () { return 'objectdb'; }
  get after () { return ['cors']; }
  get before () { return ['jsdav']; }

  setup (livelyServer) {}
  async close () {}

  async handleRequest (req, res, next) {
    if (!req.url.startsWith(this.path)) return next();

    const method = req.method.toUpperCase();
    const action = (req.url.split('/')[2] || '').split('?')[0];

    try {
      const incoming = method === 'GET' ? null : await readBody(req);
      let result = await this.actionStore.dispatch(method, req.url, incoming);
      if (action !== 'explainInterface' && action !== 'describe' && typeof result !== 'object') {
        result = { status: String(result) };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      if (err.statusCode === 404) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      console.error(err);
      const errPayload = serializeObjectDBError(err);
      try {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify(errPayload));
      } catch (err2) {
        res.end(String(err.stack || err));
      }
    }
  }
}
