// Exceptions in rewritten functions after effects that completed, at expressions that record no value of their own: an
// undeclared name (a missing import, a typo), in and instanceof of values that cannot take them, a member of undefined
// and a throw statement. The effects before them are an assignment through a setter, calls, a try statement with a
// catch clause or a finally block and an indexed loop. With the module toggle, such an exception stops: Retry evaluates
// the expression that threw again, without the effects before it, and without a debugger window the exception leaves
// the computation from that expression.
const never = log => log.never === true;
class Counter {
  constructor (log) { this.log = log; this.step = '1'; this.amount = 0; this.items = []; this.config = {}; }
  get visits () { return this._visits || 0; }
  set visits (value) { this.log.push('visits ' + value); this._visits = value; }
  missingImport () { this.visits = this.visits + 1; const amount = lvDiffConvert(this.step); this.amount += amount; return [this.visits, this.amount]; }
  missingImportAfterCall () { this.log.push('start'); const amount = lvDiffConvert(this.step); return amount; }
  typoAfterUpdate (items) { this.update(items.length); return itmes.length; }
  update (n) { this.amount += n; this.log.push('updated to ' + this.amount); }
  addUndeclared (item) { this.items.push(item); this.log.push('added ' + item); return lvDiffUndeclared + this.items.length; }
  argumentAfterCall () { return [this.next(), lvDiffUndeclared]; }
  next () { this.log.push('next'); return 1; }
  lookup (cache) { this.log.push('lookup'); return 'key' in cache; }
  instanceOf (kind) { this.log.push('kind'); return this instanceof kind; }
  memberOfUndefined () { this.log.push('layout'); return this.config.layout.spacing; }
  throwStatement (item) { this.log.push('check ' + item); throw new Error('rejected ' + item); }
  missingNames () { this.log.push('check'); return [typeof lvDiffUndeclared, typeof this.items, typeof undefined]; }
}
function guarded (log) {
  try { log.push('a'); } catch (e) { log.push('caught ' + e.name); return 'recovered'; }
  return lvDiffUndeclared;
}
function cleanedUp (log) {
  try { log.push('a'); } finally { log.push('cleanup'); }
  return lvDiffUndeclared;
}
function saved (log, store) {
  try { store.write('doc'); } catch (e) { log.push('write failed'); return false; }
  log.push('written');
  return savedd;
}
function indexedLoop (log, items) {
  if (never(log)) debugger;
  let n = 0;
  for (let i = 0; i < items.length; i++) { log.push(items[i]); n++; }
  return n + lvDiffUndeclared;
}
function loopUndeclared (log) {
  const out = [];
  for (let i = 0; i < 3; i++) { log.push('step ' + i); if (i === 2) out.push(lvDiffUndeclared); out.push(i); }
  return out;
}

export const scenarios = {
  missingImport: log => new Counter(log).missingImport(),
  missingImportAfterCall: log => new Counter(log).missingImportAfterCall(),
  typoAfterUpdate: log => new Counter(log).typoAfterUpdate([1, 2]),
  addUndeclared: log => new Counter(log).addUndeclared('b'),
  argumentAfterCall: log => new Counter(log).argumentAfterCall(),
  lookup: log => new Counter(log).lookup(undefined),
  instanceOf: log => new Counter(log).instanceOf(undefined),
  memberOfUndefined: log => new Counter(log).memberOfUndefined(),
  throwStatement: log => new Counter(log).throwStatement('x'),
  missingNames: log => new Counter(log).missingNames(),
  guarded: log => guarded(log),
  cleanedUp: log => cleanedUp(log),
  saved: log => saved(log, { docs: [], write (doc) { log.push('write ' + doc); } }),
  indexedLoop: log => indexedLoop(log, ['p', 'q']),
  loopUndeclared: log => loopUndeclared(log)
};
