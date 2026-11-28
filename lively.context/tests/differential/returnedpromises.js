// Functions without `async` that stop and then return a promise, which rejects or fulfills, called by native callers
// (a natively running for…of method, a then callback, the harness, a natively running async generator) and by debugged
// callers: the caller receives the promise as it settles.
const fail = msg => new Promise((resolve, reject) => setTimeout(() => reject(new Error(msg)), 0));
const later = v => new Promise(resolve => setTimeout(() => resolve(v), 0));
class Store {
  constructor (log) { this.log = log; }
  put (item) { this.log.push('put ' + item.name); return item.name.startsWith('bad') ? fail('cannot put ' + item.name) : later('stored ' + item.name); }
}
class Part {
  constructor (log, name, store, stops) { this.log = log; this.name = name; this.store = store; this.stops = stops; }
  save () { if (this.stops) debugger; this.log.push('saving ' + this.name); return this.store.put(this); }
  saveChained () { if (this.stops) debugger; return this.store.put(this).then(r => r + '!'); }
}
class Container {
  constructor (log, names, stopAt) { const store = new Store(log); this.log = log; this.submorphs = names.map(n => new Part(log, n, store, n === stopAt)); }
  async saveAll () {
    const errors = [];
    for (const m of this.submorphs) { try { await m.save(); } catch (e) { errors.push(e.message); } }
    return errors;
  }
  async saveAllDebugged () {
    if (this.log.never) debugger;
    const errors = [];
    for (const m of this.submorphs) { try { await m.save(); } catch (e) { errors.push(e.message); } }
    return errors;
  }
  async saveAllIndexed () {
    const errors = [];
    for (let i = 0; i < this.submorphs.length; i++) { try { await this.submorphs[i].saveChained(); } catch (e) { errors.push(e.message); } }
    return errors;
  }
  saveAllThen () {
    return Promise.all(this.submorphs.map(m => Promise.resolve().then(() => m.save()).catch(e => 'caught ' + e.message)));
  }
}
const attempt = (name, stop) => { if (stop === name) debugger; return name.startsWith('bad') ? fail('failed ' + name) : later('ok ' + name); };
async function * pages (log, stop) {
  try {
    for (const p of ['p1', 'p2', 'bad-p3', 'p4']) yield await attempt(p, stop);
  } finally { log.push('pages closed'); }
}
async function readAllPages (log, stop) {
  if (log.never) debugger;
  const out = [];
  try { for await (const p of pages(log, stop)) out.push(p); } catch (e) { out.push('pages ' + e.message); }
  return out;
}

export const scenarios = {
  nativeLoopRejects: log => new Container(log, ['a', 'bad-b', 'c'], 'bad-b').saveAll(),
  nativeLoopFulfills: log => new Container(log, ['a', 'b', 'c'], 'b').saveAll(),
  debuggedLoopRejects: log => new Container(log, ['a', 'bad-b', 'c'], 'bad-b').saveAllDebugged(),
  indexedLoopRejects: log => new Container(log, ['a', 'bad-b', 'c'], 'bad-b').saveAllIndexed(),
  thenCallbackRejects: log => new Container(log, ['a', 'bad-b'], 'bad-b').saveAllThen(),
  directRejects: log => new Part(log, 'bad-x', new Store(log), true).save(),
  directFulfills: log => new Part(log, 'x', new Store(log), true).save(),
  asyncGeneratorCalleeRejects: log => readAllPages(log, 'bad-p3')
};
