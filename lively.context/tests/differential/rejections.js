// Rejections and exceptions that a try statement inside the body of a for…of loop handles, in functions that the
// debugger interprets for their own (unreachable) debugger statement: saving the submorphs of a morph and collecting the
// errors, busy flags that finally blocks reset, nested loops, async and sync generators that fail, retries and
// fallbacks. A part that stops does so after its first await, before it saves or fails.
const tick = v => new Promise(resolve => setTimeout(() => resolve(v), 0));

class Part {
  constructor (log, name, fails, stops) { this.log = log; this.name = name; this.fails = fails; this.stops = stops; this.busy = false; }
  async save () {
    await tick();
    if (this.stops) debugger;
    if (this.fails) throw new Error('cannot save ' + this.name);
    this.log.push('saved ' + this.name);
    return this.name;
  }
}
class Container {
  constructor (log, stopAt = null) {
    this.log = log;
    this.submorphs = ['a', 'b', 'c'].map(name => new Part(log, name, name === 'b', name === stopAt));
  }
  async saveAll () {
    if (this.log.never) debugger;
    const errors = [];
    for (const m of this.submorphs) {
      try { await m.save(); } catch (e) { errors.push(e.message); }
    }
    return errors;
  }
  async saveAllBusy () {
    if (this.log.never) debugger;
    try {
      for (const m of this.submorphs) {
        m.busy = true;
        try { await m.save(); } finally { m.busy = false; }
      }
    } catch (e) { this.log.push('failed ' + e.message); }
    return this.submorphs.map(m => m.busy);
  }
  async saveGroups (groups) {
    if (this.log.never) debugger;
    const out = [];
    for (const group of groups) {
      for (const m of group) {
        try { out.push(await m.save()); } catch (e) { out.push('error ' + e.message); }
      }
    }
    return out;
  }
}
async function * stream (log, name, failAt) {
  for (let i = 1; i <= 3; i++) { await tick(); if (i === failAt) throw new Error(name + ' broke at ' + i); yield name + i; }
}
async function readStreams (log) {
  if (log.never) debugger;
  const out = [];
  for (const [name, failAt] of [['s', 2], ['t', 0]]) {
    try { for await (const chunk of stream(log, name, failAt)) out.push(chunk); } catch (e) { out.push(e.message); }
  }
  return out;
}
function * rows (log, name, stopAndFail) {
  if (log.never) debugger;
  yield name + 1;
  if (stopAndFail) { debugger; throw new Error(name + ' failed'); }
  yield name + 2;
}
function readRows (log) {
  if (log.never) debugger;
  const out = [];
  for (const [name, fail] of [['r', true], ['q', false]]) {
    try { for (const row of rows(log, name, fail)) out.push(row); } catch (e) { out.push(e.message); }
  }
  return out;
}
async function fetchEach (log, urls) {
  if (log.never) debugger;
  const results = [];
  for (const url of urls) {
    try {
      await tick();
      if (url === 'bad') throw new Error('404 ' + url);
      results.push(url);
    } catch (e) { results.push('fallback ' + url); }
  }
  return results;
}
async function fetchEachAwaitedRejection (log, urls) {
  if (log.never) debugger;
  const results = [];
  for (const url of urls) {
    try { results.push(await (url === 'bad' ? Promise.reject(new Error('404')) : tick(url))); } catch (e) { results.push('fallback ' + url); }
  }
  return results;
}
async function load (url, attempt) { await tick(); if (attempt === 1 && url !== 'b') throw new Error('timeout ' + url); return url + '@' + attempt; }
async function retryInForOf (log) {
  if (log.never) debugger;
  const r = [];
  for (const url of ['a', 'b']) { try { r.push(await load(url, 1)); } catch (e) { r.push('caught ' + e.message); } }
  return r;
}
async function retryIndexed (log) {
  if (log.never) debugger;
  const r = [];
  for (let attempt = 1; attempt <= 3; attempt++) { try { r.push(await load('a', attempt)); break; } catch (e) { log.push('retry ' + e.message); } }
  return r;
}
async function retryInWhile (log) {
  if (log.never) debugger;
  const r = []; let attempt = 0;
  while (attempt < 2) { attempt++; try { r.push(await load('a', attempt)); } catch (e) { r.push('caught ' + e.message); } }
  return r;
}

export const scenarios = {
  saveAll: log => new Container(log).saveAll(),
  saveAllStopInC: log => new Container(log, 'c').saveAll(),
  saveAllStopInA: log => new Container(log, 'a').saveAll(),
  saveAllBusy: log => new Container(log).saveAllBusy(),
  saveGroups: log => { const c = new Container(log); return c.saveGroups([c.submorphs.slice(0, 2), c.submorphs.slice(2)]); },
  readStreams: log => readStreams(log),
  readRowsStopThenThrow: log => readRows(log),
  fetchEach: log => fetchEach(log, ['a', 'bad', 'c']),
  fetchEachAwaitedRejection: log => fetchEachAwaitedRejection(log, ['a', 'bad', 'c']),
  retryInForOf: log => retryInForOf(log),
  retryIndexed: log => retryIndexed(log),
  retryInWhile: log => retryInWhile(log)
};
