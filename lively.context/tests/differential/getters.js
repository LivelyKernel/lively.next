// Getters of debugged code that throw through finally blocks, read by object destructuring, object rest and object
// spread in frames that the debugger interprets (after a stop, and async functions after their first await), inside
// try statements of those frames.
class Order {
  constructor (log, items = []) { this.log = log; this.items = items; }
  get total () {
    try { if (!this.items.length) throw new Error('empty order'); return this.items.reduce((a, b) => a + b, 0); } finally { this.log.push('total fin'); }
  }
  get summary () { return 'total ' + this.total; }
}
function liveTotals (log) {
  return { get total () { try { throw new Error('no totals'); } finally { log.push('literal fin'); } }, count: 1 };
}

function destructureAfterStop (log) {
  const order = new Order(log);
  debugger;
  try { const { total } = order; return total; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
async function destructureAfterAwait (log) {
  const order = new Order(log);
  await null;
  try { const { total } = order; return total; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
async function destructureAssignmentAfterAwait (log) {
  const order = new Order(log);
  let total;
  await null;
  try { ({ total } = order); return total; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
async function nestedGetterAfterAwait (log) {
  const order = new Order(log);
  await null;
  try { const { summary } = order; return summary; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
async function forOfDestructureAfterAwait (log) {
  const orders = [new Order(log, [1]), new Order(log)];
  await null;
  const out = [];
  for (const order of orders) { try { const { total } = order; out.push(total); } catch (e) { out.push('caught ' + e.message); } }
  return [out, log.length];
}
async function restAfterAwait (log) {
  const totals = liveTotals(log);
  await null;
  try { const { count, ...rest } = totals; return [count, rest]; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
async function spreadAfterAwait (log) {
  const totals = liveTotals(log);
  await null;
  try { return { ...totals }; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
function spreadAfterStop (log) {
  const totals = liveTotals(log);
  debugger;
  try { return { ...totals }; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}
async function memberReadAfterAwait (log) {
  const order = new Order(log);
  await null;
  try { return order.total; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
}

export const scenarios = {
  destructureAfterStop: log => destructureAfterStop(log),
  destructureAfterAwait: log => destructureAfterAwait(log),
  destructureAssignmentAfterAwait: log => destructureAssignmentAfterAwait(log),
  nestedGetterAfterAwait: log => nestedGetterAfterAwait(log),
  forOfDestructureAfterAwait: log => forOfDestructureAfterAwait(log),
  restAfterAwait: log => restAfterAwait(log),
  spreadAfterAwait: log => spreadAfterAwait(log),
  spreadAfterStop: log => spreadAfterStop(log),
  memberReadAfterAwait: log => memberReadAfterAwait(log)
};
