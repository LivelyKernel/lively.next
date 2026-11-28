// Exceptions at an expression that earlier iterations of a loop completed: native calls (JSON.parse, a Map lookup),
// property reads of a missing element and a manual next() of a debugged generator that throws, in indexed for, while
// and do…while loops of rewritten functions. With the module toggle, such an exception stops: Retry evaluates the
// expression again, and without a debugger window the exception leaves the computation as natively.
function * rows (log) { if (log.never) debugger; yield 'r1'; yield 'r2'; throw new Error('rows failed'); }
function parseAll (log, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i++) { log.push('parse ' + i); out.push(JSON.parse(texts[i]).v); }
  return out;
}
function readAll (log, items) {
  const out = [];
  let i = 0;
  while (i < 3) { out.push(items[i].name); i++; }
  return out;
}
function nextAll (log) {
  const it = rows(log), out = [];
  let step;
  do { step = it.next(); if (!step.done) out.push(step.value); } while (!step.done);
  return out;
}
function lookupAll (log, keys, map) {
  const out = [];
  for (let i = 0; i < keys.length; i++) out.push(map.get(keys[i]).toUpperCase());
  return out;
}
function sumAll (log, items) {
  let total = 0;
  for (let i = 0; i < items.length; i++) total += items[i].price.amount;
  return total;
}
function countAll (log, items) {
  let count = 0;
  for (let i = 0; i < items.length; i++) { log.push('count ' + i); count += check(log, items[i]); }
  return count;
}
function check (log, item) { log.push('check ' + item); if (item < 0) throw new RangeError('negative ' + item); return item; }

export const scenarios = {
  parseAll: log => parseAll(log, ['{"v":1}', '{"v":2}', '{bad']),
  readAll: log => readAll(log, [{ name: 'a' }, { name: 'b' }]),
  nextAll: log => nextAll(log),
  lookupAll: log => lookupAll(log, ['a', 'b', 'c'], new Map([['a', 'x'], ['b', 'y']])),
  sumAll: log => sumAll(log, [{ price: { amount: 1 } }, { price: { amount: 2 } }, {}]),
  countAll: log => countAll(log, [1, 2, -3]),
  selfSum: log => { const items = [{ amount: 1 }, { amount: 2 }, null]; let total = 0; for (let i = 0; i < items.length; i++) total += items[i].amount; return total; },
  selfStopThenSum: log => { const items = [{ amount: 1 }, { amount: 2 }, null]; let total = 0; for (let i = 0; i < items.length; i++) { if (i === 1) debugger; total += items[i].amount; } return total; }
};
