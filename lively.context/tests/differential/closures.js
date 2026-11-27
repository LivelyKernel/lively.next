// Closures and values that a stopped computation holds across its stops and that its result holds after it completes;
// the computations that create closures; the computed values of calls in expressions with several stops.
export const scenarios = {
  closureBeforeStopUsedAfter: log => { let n = 1; const inc = () => ++n; debugger; inc(); return [n, inc()]; },
  closureBeforeStopReturned: log => { const cb = () => 'cb'; debugger; return { label: 'x', cb }; },
  closureAfterStopReturned: log => { debugger; const cb = () => 'cb2'; return { label: 'y', cb }; },
  rowsBeforeStop: log => { const rows = [1, 2].map(i => ({ i, onSelect: () => 'sel' + i })); debugger; return rows; },
  closuresFromArrayFrom: log => { const fs = Array.from({ length: 2 }, (_, i) => () => i * 10); debugger; return fs.map(f => f()); },
  closuresFromFlatMap: log => { const fs = [1, 2].flatMap(i => [() => i, () => -i]); debugger; return fs.map(f => f()); },
  closuresFromReplace: log => { const fs = []; 'ab'.replace(/./g, c => { fs.push(() => c + c); return c; }); debugger; return fs.map(f => f()); },
  closureFromPromiseExecutor: log => { let later; const p = new Promise(resolve => { later = () => 'exec'; resolve(1); }); debugger; return later(); },
  closureFromSortedComparator: log => { const fs = []; [3, 1, 2].sort((a, b) => { fs.push(() => a); return a - b; }); debugger; return fs.length + fs[0](); },
  closureFromMapForEach: log => { const fs = []; new Map([[1, 'a']]).forEach((v, k) => fs.push(() => v + k)); debugger; return fs[0](); },
  closureFromGetter: log => { const o = { get f () { return () => 'g'; } }; const f = o.f; debugger; return f(); },
  closureFromNestedCall: log => { const make = k => () => k * 3; const f = make(2); debugger; return f(); },
  asyncClosureAfterAwait: async log => { const a = await Promise.resolve(4); const cb = () => a + 1; debugger; return cb(); },
  asyncClosureReturned: async log => { const a = await Promise.resolve(5); debugger; return { cb: () => a }; },
  timerClosureAfterStop: log => { debugger; return new Promise(resolve => setTimeout(() => { const cb = () => 't'; resolve({ cb, v: cb() }); }, 0)); },
  closureInLoopAfterStop: log => { const fs = []; for (let i = 0; i < 3; i++) { if (i === 1) debugger; fs.push(() => i); } return [fs.map(f => f()), { fs }]; },
  closureStateAcrossTwoStops: log => { let n = 0; const inc = () => ++n; debugger; inc(); debugger; inc(); return n; },
  recursiveClosure: log => { const walk = (n, acc) => { if (n === 0) { debugger; return acc; } return walk(n - 1, () => acc() + n); }; return walk(3, () => 0)(); },
  stopInCallbackInLoopInTry: log => {
    const out = [];
    try {
      for (const row of [[1, 2], [3]]) row.forEach(x => { if (x === 2) debugger; out.push(() => x); });
    } catch (e) { out.push(() => 'c'); } finally { log.push('fin'); }
    return out.map(f => f());
  },
  generatorHeldAcrossStop: log => { function * g () { yield 1; yield 2; } const it = g(); it.next(); debugger; return it.next().value; },
  objectWithMethodsAcrossStop: log => { const o = { n: 1, inc () { return ++this.n; }, get dbl () { return this.n * 2; } }; o.inc(); debugger; o.inc(); return [o.n, o.dbl]; },
  classInstanceAcrossStop: log => { const C = class { constructor () { this.v = 1; } m () { return this.v + 1; } }; const c = new C(); debugger; return c.m(); },
  mapSetAcrossStop: log => { const m = new Map([['a', 1]]); const s = new Set([1, 2]); debugger; m.set('b', 2); s.add(3); return [[...m], [...s]]; },
  errorAcrossStop: log => { const e = new RangeError('r'); e.extra = 1; debugger; return [e instanceof RangeError, e.message, e.extra]; },
  symbolValueAcrossStop: log => { const s = Symbol.for('k'); const t = Symbol.iterator; debugger; return [s === Symbol.for('k'), t === Symbol.iterator]; },
  sharedObjectIdentity: log => { const shared = { v: 1 }; const a = { shared }, b = { shared }; debugger; a.shared.v = 2; return [b.shared.v, a.shared === b.shared]; },
  arrayIdentityAcrossStop: log => { const arr = [1]; const holder = { arr }; debugger; arr.push(2); return holder.arr.length; },
  computedValuesAcrossStop: log => { const f = () => { debugger; return 2; }; return [1, f(), 3].map(x => x * 10).concat([f() + f()]); },
  nestedCallArgs: log => { const g = (a, b, c) => a + b + c; const h = () => { debugger; return 5; }; return g(1, h(), g(2, h(), 3)); },
  conditionalCallChain: log => { const s = { v: 1, f () { debugger; return this; }, g () { return this.v + 1; } }; return s.v > 0 ? s.f().f().g() : 0; },
  forLoopInitCall: log => { let calls = 0; const init = () => (calls++, 0); for (let i = init(); i < 2; i++) { debugger; } return calls; },
  forInRightCall: log => { let calls = 0; const obj = () => (calls++, { a: 1, b: 2 }); const ks = []; for (const k in obj()) { debugger; ks.push(k); } return [calls, ks]; },
  whileTestCall: log => { let n = 0, calls = 0; const more = () => (calls++, n < 2); while (more()) { debugger; n++; } return [n, calls]; },
  templateWithStops: log => { const f = v => { debugger; return v; }; const x = 7; return `${x}-${f(1)}-${x * 2}-${f(2)}`; },
  logicalWithStops: log => { const f = v => { debugger; return v; }; return [f(0) || f(2), f(1) && f(3), f(null) ?? f(4)]; },
  objectLiteralWithStops: log => { const f = v => { debugger; return v; }; const k = 'key'; return { a: 1, [k + f(1)]: f(2), ...{ s: f(3) }, b: 4 }; },
  newWithStops: log => { function P (a, b) { this.s = a + b; } const f = v => { debugger; return v; }; return new P(f(1), f(2)).s; },
  sequenceAndComma: log => { const f = v => { debugger; return v; }; let x = 0; x = (x++, f(x), x + 10); return x; }
};
