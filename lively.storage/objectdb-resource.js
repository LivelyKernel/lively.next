import { Resource, RPCActionStore, registerExtension } from 'lively.resources';
import { ObjectDBInterface, objectDBActionSchema } from './objectdb.js';

export const nativeObjectDBURL = 'lively.objectdb://local/';
export { objectDBActionSchema };

export function serializeObjectDBError (err) {
  return err?.isVersionMismatchError
    ? {
        error: String(err),
        isVersionMismatchError: true,
        ref: err.ref,
        ancestorCommit: err.ancestorCommit,
        expectedVersion: err.expectedVersion
      }
    : { error: err?.stack || String(err) };
}

export function createObjectDBActionStore (target = ObjectDBInterface, { baseURL = nativeObjectDBURL } = {}) {
  const liveTarget = new Proxy(target, {
    get (obj, prop) {
      if (prop === 'describe') return ({ method }) => obj.describe(method);
      return obj[prop];
    }
  });
  return new RPCActionStore(objectDBActionSchema, liveTarget, {
    baseURL,
    aliases: { explainInterface: 'describe' }
  });
}

const nativeActionStore = createObjectDBActionStore();

// Strings cross the context boundary in both directions, just as JSON does over
// HTTP. Mutating an argument or result cannot mutate the other context's objects.
export async function handleObjectDBRequest (method, url, body) {
  if (!url.startsWith(nativeObjectDBURL)) {
    throw new Error(`method/action not supported ${method}/${url}`);
  }
  const incoming = method === 'GET' ? null : JSON.parse(body);
  if (method !== 'GET' && (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))) {
    throw new Error('ObjectDB arguments must be an object');
  }
  try {
    const result = await nativeActionStore.dispatch(method, url, incoming);
    return JSON.stringify(typeof result === 'object' ? result : { status: String(result) });
  } catch (err) {
    if (err.statusCode === 404 || err.message === 'RPC arguments must be an object') throw err;
    return JSON.stringify(serializeObjectDBError(err));
  }
}

export function registerObjectDBResource (request) {
  class ObjectDBResource extends Resource {
    get canDealWithJSON () { return true; }
    read () { return request('GET', this.url); }
    async readJson () { return JSON.parse(await this.read()); }
    async post (args) { return JSON.parse(await request('POST', this.url, JSON.stringify(args))); }
  }
  registerExtension({
    name: 'lively.objectdb',
    matches: url => url.startsWith(nativeObjectDBURL),
    resourceClass: ObjectDBResource
  });
}
