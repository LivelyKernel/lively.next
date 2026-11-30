// Indexed for loops whose head awaits or calls a method that stops: pagination with awaited pages and counts in async
// functions without a debugger statement of their own, which run interpreted after their first await, and walks over
// linked lists whose first(), next() or size() stops, with let, const and var bindings, block declarations in the
// body, several declarators and patterns, closures per iteration, labels and a missing test or update; a do…while loop
// whose test stops.
const tick = v => new Promise(resolve => setTimeout(() => resolve(v), 0));
class Page {
  constructor (n) { this.n = n; this.items = ['i' + n + 'a', 'i' + n + 'b']; }
  async next () { await tick(); return this.n < 3 ? new Page(this.n + 1) : null; }
}
async function firstPage () { await tick(); return new Page(1); }
async function count () { await tick(); return 3; }

async function paginate () {
  const out = [];
  for (let page = await firstPage(); page; page = await page.next()) out.push(...page.items);
  return out;
}
async function paginateVar () {
  const out = [];
  for (var page = await firstPage(); page; page = await page.next()) out.push(...page.items);
  return out;
}
async function awaitInTest () {
  const out = [];
  for (let i = 0; i < await count(); i++) out.push(i);
  return out;
}
async function awaitInUpdate () {
  const out = [];
  for (let i = 0; i < 3; i += await tick(1)) out.push(i);
  return out;
}
async function awaitInInit () {
  const out = [];
  for (let i = await tick(1); i < 3; i++) out.push(i);
  return out;
}
async function awaitInBodyWithClosures () {
  const fns = [];
  for (let i = 0; i < 3; i++) { await tick(); fns.push(() => i); }
  return fns.map(f => f());
}

class Node {
  constructor (log, name, next, stops) { this.log = log; this.name = name; this.nextNode = next; this.stops = stops; }
  next () { this.log.push('next ' + this.name); if (this.stops) debugger; return this.nextNode; }
}
class List {
  constructor (log, stopAt) {
    this.log = log; this.stopAt = stopAt;
    this.head = ['c', 'b', 'a'].reduce((next, name) => new Node(log, name, next, name === stopAt), null);
  }
  first () { this.log.push('first'); if (this.stopAt === 'first') debugger; return this.head; }
  size () { this.log.push('size'); if (this.stopAt === 'size') debugger; return 3; }
  has (n) { this.log.push('has ' + (n && n.name)); if (n && n.stops) debugger; return !!n; }
}
function names (log, list) {
  const out = [];
  for (let n = list.first(); n; n = n.next()) out.push(n.name);
  return out;
}
function namesVar (log, list) {
  const out = [];
  for (var n = list.first(); n; n = n.next()) out.push(n.name);
  return out;
}
function namesVarBlock (log, list) {
  const out = [];
  for (var n = list.first(); n; n = n.next()) { const name = n.name; out.push(name); }
  return out;
}
function namesBlock (log, list) {
  const out = [];
  for (let n = list.first(); n; n = n.next()) { const name = n.name; out.push(name); }
  return out;
}
function indices (log, list) {
  const out = [];
  for (let i = 0; i < list.size(); i++) out.push(i);
  return out;
}
function namesWithClosures (log, list) {
  const fns = [];
  for (let n = list.first(); n; n = n.next()) fns.push(() => n.name);
  return fns.map(f => f());
}
function namesWithPattern (log, list) {
  const out = [];
  for (let { head: n } = list, i = list.size(); n; n = n.next(), i--) out.push(n.name + i);
  return out;
}
function labelledNames (log, list) {
  const out = [];
  outer: for (let n = list.first(); ; n = n.next()) {
    if (!n) break;
    for (let k = 0; k < 2; k++) { if (k === 1) continue outer; out.push(n.name + k); }
  }
  return out;
}
function constHead (log, list) {
  const out = [];
  for (const n = list.first(); out.length < 2;) out.push(n.name + out.length);
  return out;
}
function doWhileNames (log, list) {
  const out = [];
  let n = list.head;
  do { const name = n.name; out.push(name); n = n.nextNode; } while (list.has(n));
  return out;
}

export const scenarios = {
  paginate: log => paginate(),
  paginateVar: log => paginateVar(),
  awaitInTest: log => awaitInTest(),
  awaitInUpdate: log => awaitInUpdate(),
  awaitInInit: log => awaitInInit(),
  awaitInBodyWithClosures: log => awaitInBodyWithClosures(),
  stopInUpdate: log => names(log, new List(log, 'b')),
  stopInInit: log => names(log, new List(log, 'first')),
  stopInUpdateVar: log => namesVar(log, new List(log, 'b')),
  stopInUpdateVarBlock: log => namesVarBlock(log, new List(log, 'b')),
  stopInUpdateBlock: log => namesBlock(log, new List(log, 'b')),
  stopInTest: log => indices(log, new List(log, 'size')),
  stopInUpdateClosures: log => namesWithClosures(log, new List(log, 'a')),
  stopInUpdatePattern: log => namesWithPattern(log, new List(log, 'a')),
  stopInUpdateLabelled: log => labelledNames(log, new List(log, 'b')),
  stopInConstInit: log => constHead(log, new List(log, 'first')),
  stopInDoWhileTest: log => doWhileNames(log, new List(log, 'b'))
};
