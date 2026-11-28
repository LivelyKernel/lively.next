// for…of loops over Maps, Sets and typed arrays that stop in their body, also while the loop deletes and adds entries,
// in an async method after an await, through yield* and in a for await loop; a loop over a Map iterator object and
// over an iterable whose iterator is a native generator. A save and restore at the stop continues each loop after the
// entry that it visited last.
class Registry {
  constructor (log) { this.log = log; this.byName = new Map([['a', 1], ['b', 2], ['c', 3]]); this.tags = new Set(['t1', 't2', 't3']); }
  saveAll (stopAt) {
    const out = [];
    for (const [name, n] of this.byName) { this.log.push('save ' + name); if (name === stopAt) debugger; out.push(name + n); }
    return out;
  }
  tagAll (stopAt) {
    const out = [];
    for (const tag of this.tags) { this.log.push('tag ' + tag); if (tag === stopAt) debugger; out.push(tag); }
    return out;
  }
  async saveAllAsync (stopAt) {
    const out = [];
    for (const [name, n] of this.byName) { this.log.push('save ' + name); await null; if (name === stopAt) debugger; out.push(name + n); }
    return out;
  }
  drain (stopAt) {
    const out = [];
    for (const [name, n] of this.byName) { this.byName.delete(name); if (name === stopAt) debugger; out.push(name + n); }
    return [out, this.byName.size];
  }
  pruneFirst (stopAt) {
    const out = [];
    for (const [name] of this.byName) { if (name === 'a') this.byName.delete(name); if (name === stopAt) debugger; out.push(name); }
    return [out, [...this.byName.keys()]];
  }
  grow (stopAt) {
    const out = [];
    for (const tag of this.tags) { if (tag === 't1') this.tags.add('t4'); if (tag === stopAt) debugger; out.push(tag); }
    return out;
  }
  readd (stopAt) {
    const out = [];
    for (const tag of this.tags) { if (tag === 't2') { this.tags.delete('t1'); this.tags.add('t1'); } if (tag === stopAt) debugger; out.push(tag); }
    return out;
  }
  * names (stopAt) {
    if (this.log.never) debugger;
    yield * this.byName;
  }
  collectNames (stopAt) {
    const out = [];
    for (const [name] of this.names(stopAt)) { if (name === stopAt) debugger; out.push(name); }
    return out;
  }
  async tagAllAwait (stopAt) {
    const out = [];
    for await (const tag of this.tags) { if (tag === stopAt) debugger; out.push(tag); }
    return out;
  }
  entriesLoop (stopAt) {
    const out = [];
    for (const [name, n] of this.byName.entries()) { this.log.push('entry ' + name); if (name === stopAt) debugger; out.push(name + n); }
    return out;
  }
}
class Shelf {
  constructor (log) { this.log = log; this.items = ['x', 'y', 'z']; }
  * [Symbol.iterator] () { yield * this.items; }
}
function shelfLoop (log, stopAt) {
  const out = [];
  for (const item of new Shelf(log)) { log.push('item ' + item); if (item === stopAt) debugger; out.push(item); }
  return out;
}
function bytes (log, stopAt) {
  const out = [];
  for (const byte of new Uint8Array([1, 2, 3])) { log.push('byte ' + byte); if (byte === stopAt) debugger; out.push(byte * 2); }
  return out;
}

export const scenarios = {
  mapLoop: log => new Registry(log).saveAll('b'),
  setLoop: log => new Registry(log).tagAll('t2'),
  mapLoopAfterAwait: log => new Registry(log).saveAllAsync('b'),
  drainingMapLoop: log => new Registry(log).drain('b'),
  pruningMapLoop: log => new Registry(log).pruneFirst('b'),
  growingSetLoop: log => new Registry(log).grow('t2'),
  readdingSetLoop: log => new Registry(log).readd('t3'),
  delegatedMapLoop: log => new Registry(log).collectNames('b'),
  forAwaitSetLoop: log => new Registry(log).tagAllAwait('t2'),
  typedArrayLoop: log => bytes(log, 2),
  mapIteratorLoop: log => new Registry(log).entriesLoop('b'),
  nativeGeneratorLoop: log => shelfLoop(log, 'y')
};
