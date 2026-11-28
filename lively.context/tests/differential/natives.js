// Native boundaries: built-ins and uninstrumented code that call debugged functions, and the calls debugged code makes through them.
import { each } from './dep.js';

class Model {
  constructor () { this.items = [1, 2, 3]; }
  sum () { let s = 0; debugger; this.items.forEach(i => { if (i > 1) debugger; s += i; }); return s; }
  labels () { debugger; return this.items.map(i => this.label(i)); }
  label (i) { if (i === 2) debugger; return 'L' + i; }
  total () { this.prepare(); return this.items.reduce((a, i) => a + this.weight(i), 0); }
  prepare () { debugger; }
  weight (i) { if (i === 3) debugger; return i * 10; }
}
const stopper = v => { debugger; return v; };
// Conversion methods of module classes and of module-level object literals.
class Tag {
  constructor (log, name) { this.log = log; this.name = name; }
  toString () { this.log.push('tag ' + this.name); debugger; return '#' + this.name; }
  valueOf () { this.log.push('value ' + this.name); debugger; return this.name.length; }
}
class SubTag extends Tag { show () { this.log.push('show'); return this.toString() + '!'; } }
class Price {
  constructor (log, amount) { this.log = log; this.amount = amount; }
  format () { this.log.push('format'); debugger; return this.amount.toFixed(2); }
  toString () { this.log.push('toString'); return this.format(); }
}
const literal = { toString (log) { log.push('literal'); debugger; return 'L'; } };
const primitive = { [Symbol.toPrimitive] (hint) { debugger; return hint === 'number' ? 7 : 'P' + hint; } };
// Conversion methods with names of their own: functions assigned to a prototype or an object, as lively.graphics' Color
// and the views of components have them, defined with Object.defineProperty or under Symbol.toPrimitive, and methods
// with computed keys of a module-level object literal; and an object method that calls a stopping function.
function Point (log, x, y) { this.log = log; this.x = x; this.y = y; }
Point.prototype.toString = function () { this.log.push('point ' + this.x); debugger; return `(${this.x},${this.y})`; };
Point.prototype.valueOf = function () { this.log.push('value ' + this.x); debugger; return this.x + this.y; };
function Money (log, amount) { this.log = log; this.amount = amount; }
Object.defineProperty(Money.prototype, 'valueOf', { value: function () { this.log.push('money'); debugger; return this.amount; }, configurable: true, writable: true });
function Span (log, size) { this.log = log; this.size = size; }
Span.prototype[Symbol.toPrimitive] = function (hint) { this.log.push('span ' + hint); debugger; return hint === 'number' ? this.size : this.size + 'px'; };
const view = { name: 'card' };
view.toString = () => '<' + stopper(view.name) + '>';
const conversionKey = 'valueOf';
const keyed = { [conversionKey] () { debugger; return 4; }, ['to' + 'String'] () { debugger; return 'K'; } };
const caption = { toString () { return '[' + stopper('caption') + ']'; } };

export const scenarios = {
  // Array methods with debug replacements
  stopInMap: log => [1, 2, 3].map(x => { const z = x * 10; debugger; return z; }),
  stopInForEach: log => { let s = 0; [1, 2].forEach(x => { s += x; debugger; log.push(s); }); return s; },
  stopInFilterReduceSort: log => [[1, 2, 3].filter(x => { debugger; return x > 1; }), [1, 2].reduce((s, x) => { debugger; return s + x; }, 0),
    [3, 1, 2].sort((a, b) => { if (!log.length) { log.push('compared'); debugger; } return a - b; })],
  stopInSomeEvery: log => [[1, 2].some(x => { debugger; return x > 1; }), [1, 2].every(x => { debugger; return x > 0; })],
  callbackThisArgument: log => [1].map(function (x) { debugger; return this.k + x; }, { k: 2 }),
  mapAfterStop: log => { debugger; return [1, 2].map(x => { log.push('cb' + x); debugger; return x * 10; }); },
  forEachAfterStop: log => { let t = 0; debugger; [1, 2].forEach(x => { debugger; t += x; }); return t; },
  methodForEachAfterStop: log => new Model().sum(),
  callbackCallsStoppingMethod: log => new Model().labels(),
  reduceAfterStoppingCall: log => new Model().total(),
  twoMapsStopping: log => {
    const items = [1, 2];
    const a = items.map(x => { debugger; return x; });
    const b = items.map(x => { debugger; return x * 10; });
    return [a, b];
  },
  nestedMaps: log => [[1, 2], [3]].map(r => r.map(x => { debugger; return x; })),
  forEachThenMap: log => { let s = 0; [1, 2].forEach(x => { debugger; s += x; }); return [s, [1, 2].map(x => { debugger; return x + 1; })]; },
  // call, apply, bind, Reflect.apply
  callApplyBind: log => {
    const f = function (k) { debugger; return this.v * k; };
    return [f.call({ v: 2 }, 3), f.apply({ v: 3 }, [2]), f.bind({ v: 4 })(2), Reflect.apply(f, { v: 5 }, [1])];
  },
  boundPartial: log => { const f = (a, b) => { debugger; return a - b; }; const g = f.bind(null, 10); return [g(3), g.name, g.length]; },
  forwardsAfterStop: log => {
    function P (a, b) { debugger; return { s: a + b }; }
    const f = function (a, b) { debugger; return this.v * a + b; };
    debugger;
    return [new (P.bind(null, 1))(2).s, Reflect.construct(P, [3, 4]).s, f.bind({ v: 2 }, 1).bind(null, 2)(), [1].map(f.bind({ v: 3 }, 2))];
  },
  // accessors and conversions
  literalAccessors: log => {
    const o = { _v: 1, get v () { debugger; return this._v * 2; }, set v (x) { debugger; this._v = x; } };
    const a = o.v;
    o.v = 5;
    return [a, o.v];
  },
  definedAccessor: log => { const o = {}; Object.defineProperty(o, 'v', { get () { debugger; return 4; } }); return o.v + 1; },
  explicitValueOf: log => { const o = { valueOf () { debugger; return 3; } }; return o.valueOf() + 1; },
  implicitConversions: log => {
    const o = { valueOf () { debugger; return 3; }, toString () { debugger; return 'o'; } };
    return [o + 1, `${o}`, o * 2];
  },
  // conversion methods of module classes and module-level objects that debugged code calls directly, and conversions
  directToString: log => new Tag(log, 'a').toString(),
  directValueOf: log => new Tag(log, 'bc').valueOf() + 1,
  thisToStringInSubclass: log => new SubTag(log, 'd').show(),
  toStringCallsStoppingMethod: log => new Price(log, 5).toString(),
  literalToString: log => literal.toString(log),
  directToPrimitive: log => [primitive[Symbol.toPrimitive]('number') + 1, primitive[Symbol.toPrimitive]('string')],
  moduleConversions: log => { const t = new Tag(log, 'e'); return [`${t}`, String(t), t + 1, `${new Price(log, 2)}`]; },
  assignedConversions: log => { const p = new Point(log, 3, 4), index = {}; index[p] = 1; return [`at ${p}`, 'p=' + p, p > 2, Object.keys(index), String(p)]; },
  definedConversions: log => { const m = new Money(log, 3), s = new Span(log, 2); return [m * 2, m + 1, `${s}`, +s, s + '']; },
  computedConversions: log => [`${primitive}`, +primitive, primitive + '', keyed * 2, `${keyed}`],
  conversionsCallingStops: log => [`view ${view}`, 'v:' + view, `${caption}`],
  assignedClosureConversions: log => {
    const v = { n: 1 }, w = { n: 2 };
    v.toString = () => { log.push('arrow ' + v.n); debugger; return 'v' + v.n; };
    w.valueOf = function () { log.push('function ' + this.n); debugger; return this.n; };
    return [`got ${v}`, w + 1, 'x' + w];
  },
  closureConversionsAfterStop: log => {
    const v = { n: 3 };
    debugger;
    v.toString = () => { log.push('arrow ' + v.n); debugger; return 'v' + v.n; };
    v.valueOf = function () { log.push('function ' + this.n); debugger; return this.n; };
    return [`got ${v}`, v + 1];
  },
  // generators consumed by native code
  generatorArrayFrom: log => { function * g () { yield 1; debugger; yield 2; } return Array.from(g()); },
  generatorInForOfOfNativeFunction: log => {
    function * g () { debugger; yield 1; yield 2; }
    const out = [];
    for (const v of g()) out.push(v * 2);
    return out;
  },
  generatorManual: log => {
    function * g () { const x = yield 1; debugger; yield x * 2; }
    const it = g();
    return [it.next().value, it.next(5).value, it.next().done];
  },
  // async functions, promises and timers
  asyncOwnsItsStops: async log => { const f = async x => { await null; debugger; return x + 1; }; return f(1); },
  stopBeforeFirstAwait: async log => {
    const f = async () => { debugger; log.push('f'); await null; };
    const p = f();
    log.push('caller');
    await p;
    return log.length;
  },
  promiseCallback: log => Promise.resolve(2).then(v => { debugger; return v * 3; }),
  timerCallback: log => new Promise(resolve => setTimeout(() => { debugger; resolve(5); }, 0)),
  promiseResolverInTimer: log => new Promise(resolve => setTimeout(() => { const r = stopper(4); resolve(r + 1); }, 0)),
  // constructors
  functionConstructor: log => {
    function P (x) { debugger; this.x = x; }
    P.prototype.get = function () { return this.x; };
    return [new P(1).get(), new P(2) instanceof P];
  },
  reflectConstructFunction: log => { function P (x) { debugger; this.x = x; } return Reflect.construct(P, [2]).x; },
  // built-ins without debug replacements and uninstrumented callers
  uninstrumentedCaller: log => each([1, 2], x => { debugger; return x * 2; }),
  findWithStop: log => [1, 2, 3].find(x => { if (x === 1) debugger; return x === 2; }),
  mapForEachWithStop: log => {
    const m = new Map([[1, 'a'], [2, 'b']]);
    m.forEach((v, k) => { if (k === 1) debugger; log.push(v); });
    return log.length;
  },
  jsonReviver: log => JSON.parse('{"a":1,"b":2}', (k, v) => { if (k === 'a') debugger; return typeof v === 'number' ? v * 10 : v; }),
  replaceCallback: log => 'a1b2'.replace(/\d/g, d => { debugger; return d * 2; }),
  nativeCatchesCallbackError: log => {
    try { each([1], () => { throw new RangeError('cb'); }); } catch (e) { return [e instanceof RangeError, e.message]; }
  },
  callbackErrorThroughForEach: log => {
    try { [1, 2].forEach(x => { if (x === 2) throw new RangeError('x' + x); }); } catch (e) { return [e instanceof RangeError, e.message]; }
  },
  // built-in values whose state lives in internal slots
  dateAndRegExpAcrossStop: log => { const d = new Date(0), r = /a+/g; r.lastIndex = 1; debugger; return [d.getTime(), r.lastIndex, r.test('aaa'), r.lastIndex, String(r)]; },
  typedArrayAcrossStop: log => { const a = new Uint8Array([1, 2, 3]), b = new Float64Array(a.buffer.slice(0, 0)); debugger; a[0] = 9; return [Array.from(a), b.length]; },
  wrappersAcrossStop: log => { const n = new Number(5), s = new String('ab'), b = new Boolean(false); debugger; return [n + 1, s.length, s + '!', b.valueOf()]; }
};
