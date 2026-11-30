// Expressions, patterns, parameters, strictness and closures. Each scenario is self-contained and also runs through run().
export const scenarios = {
  // destructuring and parameter defaults
  patternDefaults: log => { const f = ({ a = 1, b = a + 1 } = {}, [c = 3] = []) => { debugger; return a + b + c; }; return [f(), f({ a: 5 }, [1])]; },
  defaultClosureSharesParameter: log => { function f (a, g = () => a) { debugger; a = 2; return g(); } return f(1); },
  defaultClosureUpdatesParameter: log => { function f (a, inc = () => a++) { debugger; inc(); return a; } return f(1); },
  bodyVarNamedLikeParameter: log => { function f (a, g = () => a) { var a = 7; debugger; return [a, g()]; } return f(1); },
  defaultSeesOuterScope: log => { const x = 'outer'; function f (a = x) { const x = 'inner'; debugger; return [a, x]; } return f(); },
  defaultCallsStoppingHelper: log => {
    const helper = () => { debugger; return 'h'; };
    function f (p = helper()) { log.push('body ' + p); return p; }
    return f();
  },
  unmappedArguments: log => { function f (a = 1) { debugger; a = 7; return [arguments.length, arguments[0], a]; } return f(2); },
  restParameter: log => { function f (a = 1, ...r) { debugger; r.push(a); return r; } return f(undefined, 5); },
  arrayParameter: log => { function f ([a, b], c = 3) { debugger; return a + b + c; } return f([1, 2]); },
  nestedPatterns: log => { const { a: [x, y] } = { a: [1, 2] }; debugger; let p, q; ({ a: [p, q] } = { a: [3, 4] }); return [x, y, p, q]; },
  frozenPattern: log => { debugger; const { a: [x] } = Object.freeze({ a: [1] }); const { b: [y] = [2] } = Object.freeze({}); return [x, y]; },
  patternValue: log => { let a, b; debugger; const r = ([a, b] = [1, 2]); return [r, a, b]; },
  swap: log => { let a = 1, b = 2; debugger; [a, b] = [b, a]; return [a, b]; },
  objectRest: log => { const { a, ...rest } = { a: 1, b: 2, c: 3 }; debugger; return [a, rest]; },
  generatorPatterns: log => {
    function * g () { yield 1; yield 2; }
    let a, b;
    debugger;
    [a, b] = g();
    const { p: [c] } = { p: g() };
    return [a, b, c];
  },
  stopInPatternIteration: log => { function * g () { log.push('gen'); debugger; yield 1; yield 2; } const [a, b] = g(); return [a, b]; },
  iteratorCloseOnEarlyExit: log => {
    const items = { [Symbol.iterator] () { let i = 0; return { next: () => ({ value: ++i, done: false }), return: () => { log.push('ret'); return {}; } }; } };
    debugger; const [a, b] = items; return [a, b];
  },
  // evaluation order
  computedCompoundOnce: log => { const o = { a: 1 }; const k = () => { log.push('k'); return 'a'; }; debugger; o[k()] += 1; o[k()]++; return o.a; },
  assignmentOrder: log => {
    const t = () => (log.push('target'), {}), k = () => (log.push('key'), 'p'), v = () => (log.push('value'), 1);
    debugger;
    t()[k()] = v();
    return log.length;
  },
  compoundReadsFirst: log => { let x = 1; const f = () => { x = 10; return 2; }; debugger; x += f(); return x; },
  readBeforeCallInArray: log => { let n = 1; const bump = () => { debugger; return ++n; }; return [n, bump(), n]; },
  readBeforeCallAfterStop: log => { let n = 1; const bump = () => { debugger; return ++n; }; debugger; return [n, bump(), n]; },
  readBeforeCallInSum: log => { let n = 1; const bump = () => { debugger; return n += 10; }; debugger; return n + bump(); },
  readBeforeCallInArgs: log => { let n = 1; const bump = () => { debugger; return ++n; }; const pair = (a, b) => [a, b]; debugger; return pair(n, bump()); },
  readBeforeCallInTemplate: log => { let s = 'x'; const grow = () => { debugger; s += 'y'; return s; }; debugger; return `${s}|${grow()}`; },
  memberUpdates: log => { const o = { n: 5 }; debugger; const a = o.n--, b = --o.n, c = o.n++; return [a, b, c, o.n]; },
  logicalAssignments: log => { const o = { a: 0, b: 1, c: null }; let x = 2; debugger; o.a ||= 5; o.b &&= 7; o.c ??= 3; x **= 3; return [o, x]; },
  conditionals: log => { let x = 1; debugger; const y = x > 0 ? 'p' : 'n'; const z = x && (x = 5); return [y, z, x, (x++, x)]; },
  unaryOnFunctions: log => { debugger; return [typeof function () {}, void (() => 1), typeof (() => {}), !function () {}]; },
  deleteOptional: log => { const o = { a: { b: 1 } }; debugger; const r = [delete o?.a.b, delete o.x?.y]; return [r, o]; },
  argumentsBeforeStop: log => {
    const helper = () => { debugger; return 3; };
    const f = (a, b) => a * 10 + b;
    return [f(helper(), 1), f(1, helper())];
  },
  calleeFromStoppingCall: log => { const helper = () => { debugger; return x => x * 4; }; return helper()(3); },
  methodArgumentStops: log => {
    const helper = () => { debugger; return 6; };
    const o = { k: 1, f (x) { return x + this.k; } };
    return o.f(helper());
  },
  spreadArguments: log => { const f = (...xs) => { debugger; return xs.length; }; return f(...[1, 2], 3); },
  // strict mode and directives
  strictThis: log => { function g () { 'use strict'; debugger; return this === undefined; } return g(); },
  strictPrimitiveThis: log => { function g () { 'use strict'; debugger; return typeof this; } return g.call(5); },
  strictUndeclared: log => {
    function g () { 'use strict'; debugger; try { undeclaredDiffName = 1; return 'assigned'; } catch (e) { return e.name; } }
    return g();
  },
  strictFrozenWrite: log => {
    function g () { 'use strict'; debugger; const o = Object.freeze({ a: 1 }); try { o.a = 2; return 'silent'; } catch (e) { return e.name; } }
    return g();
  },
  strictArguments: log => { function g (a) { 'use strict'; debugger; arguments[0] = 9; return a; } return g(1); },
  strictNested: log => { function g () { 'use strict'; debugger; function h () { return this === undefined; } return h(); } return g(); },
  sloppyThis: log => { function g () { debugger; return [this === globalThis, typeof this]; } return [g(), g.call(5)]; },
  sloppyMappedArguments: log => { function g (a) { debugger; arguments[0] = 2; return a; } return g(1); },
  escapedDirective: log => { function g () { 'use\x20strict'; debugger; return this === undefined; } return g(); },
  arrowDirective: log => { const g = () => { 'use strict'; return 1; }; const h = x => { 'ngInject'; return x; }; debugger; return g() + h(2); },
  // optional chains
  optionalCallReceivers: log => { const o = { v: 1, f () { return this === o; } }; debugger; return [(o?.f)(), (o.f)(), o?.f(), (o?.f)?.()]; },
  optionalShortCircuit: log => { const o = null; debugger; return [o?.a.b, o?.f(), o?.[0], o ?? 'dflt']; },
  optionalDeep: log => { const o = { a: { v: 2, f () { return this.v; } } }; debugger; return [(o?.a.f)(), (o.a?.f)(), o.a.g?.()]; },
  // templates
  templateStops: log => { const f = v => { debugger; return v; }; return `a${f(1)}b${f(2)}`; },
  taggedTemplateRaw: log => { const tag = (s, ...v) => { debugger; return s.raw.join('|') + v.join(','); }; return tag`x${1}\ny${2}`; },
  // closures and calls
  closureAssignsOuter: log => { let n = 0; const inc = () => { n++; }; debugger; inc(); inc(); return n; },
  closureState: log => {
    const make = () => { let hits = 0; return k => { hits++; debugger; return k + hits; }; };
    const f = make();
    return [f(1), f(2)];
  },
  closuresInFrame: log => { const f = v => { debugger; return v; }; const o = { m (k) { return f(k) * 2; } }; return f(1) + o.m(2); },
  recursion: log => { const fact = n => { if (n === 1) { debugger; return 1; } return n * fact(n - 1); }; return fact(4); },
  argumentsObject: log => { const f = function () { debugger; return Array.prototype.slice.call(arguments).join('-'); }; return f(1, 2, 3); },
  newTargetInArrow: log => { function F () { const g = () => new.target === F; debugger; this.ok = g(); } return new F().ok; },
  functionNames: log => {
    const g = () => {};
    const o = { h: function () {}, k: () => {} };
    let d = function () {};
    debugger;
    return [g.name, o.h.name, o.k.name, d.name];
  },
  methodSource: log => { const o = { m (a) { return a; } }; debugger; return String(o.m); },
  directEval: log => { const a = 1; debugger; return eval('a + 1'); },
  numbersAndSpreads: log => { debugger; return [2n ** 10n, 2 ** 10, -(2 ** 2), ...'ab', ...new Set([1, 1, 2]), { ...{ y: 2 }, ['k' + 1]: 1 }]; }
};
