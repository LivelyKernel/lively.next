// Functions that debugged code binds, called without and with stops.
export function dormant () { debugger; }
class K { constructor (a, b) { this.s = (a || 0) + (b || 0); } m (x) { return this.s * x; } }
const target = new EventTarget();
let fired = 0;
function onFire () { fired++; }
function f (a, b) { return [this && this.v, a, b, arguments.length]; }
const arrow = (a) => [typeof this, a];
function stopping (a) { debugger; return this.v + a; }
export const scenarios = {
  boundBasics: log => { const o = { v: 1 }; const b = f.bind(o, 'A'); return [b('B'), b.name, b.length, b.call({ v: 9 }, 'C'), b.apply(null, ['D']), Reflect.apply(b, null, ['E'])]; },
  boundTwice: log => { const b = f.bind({ v: 2 }, 1).bind({ v: 3 }, 2); return [b(3), b.name, b.length]; },
  boundArrow: log => { const b = arrow.bind({ v: 1 }, 5); return b(); },
  boundConstructor: log => { const B = K.bind(null, 2); const k = new B(3); return [k.s, k instanceof K, k instanceof B, k.constructor === K, typeof B.prototype]; },
  boundMethodListener: log => { fired = 0; const b = onFire.bind(null); target.addEventListener('x', b); target.dispatchEvent(new Event('x')); target.removeEventListener('x', b); target.dispatchEvent(new Event('x')); return fired; },
  boundIdentity: log => { const b = f.bind(null); const set = new Set([b]); return [set.has(b), b === b, [b].indexOf(b)]; },
  boundMethodOfInstance: log => { const k = new K(2, 2); const m = k.m.bind(k); return [m(3), [1, 2].map(m)]; },
  boundInArrayCallbacks: log => { const add = (a, b) => a + b; return [[1, 2].map(add.bind(null, 10)), [1, 2, 3].filter(f.bind({ v: 1 })).length]; },
  boundStopping: log => { const b = stopping.bind({ v: 10 }); return [b(1), b.call({ v: 99 }, 2)]; },
  boundStoppingAfterStop: log => { const b = stopping.bind({ v: 20 }, 1); debugger; return [b(), new (K.bind(null, 1))(1).s]; },
  boundStoppingInMap: log => { const b = stopping.bind({ v: 5 }); debugger; return [1, 2].map(b); }
};
