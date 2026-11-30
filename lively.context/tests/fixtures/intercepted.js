// Scenarios that run both in an intercepted module and in a native copy of this module.
// The debugger statements below enable automatic interception; ordinary scenarios never execute one.

const tick = () => Promise.resolve();
async function nestedG (log) { log.push('g1'); await null; log.push('g2'); await tick(); log.push('g3'); return 1; }
async function nestedF (log) { log.push('f1'); const x = await nestedG(log); log.push('f2'); return x + 1; }
async function * agen (log) {
  try { log.push('gen start'); yield 1; await null; yield 2; log.push('gen after 2'); yield 3; } finally { log.push('gen finally'); }
}
async function * agenThrow () { yield 1; await null; throw new TypeError('gen boom'); }
async function * agenDelegate (log) { yield 0; yield * agen(log); yield 4; }
async function fact (n) { if (n <= 1) return 1; return n * await fact(n - 1); }

/** Runs the async scenario `name` with an effect log; '*names*' lists the scenarios. */
export function runAsync (name, log) {
  const asyncScenarios = {
    nestedAwaits: async log => {
      const p = nestedF(log); log.push('caller after call');
      let t = Promise.resolve(); for (let i = 0; i < 6; i++) t = t.then(() => log.push('tick' + i));
      const r = await p; await t; return r;
    },
    microtaskOrder: async log => {
      const p = (async () => { log.push('a1'); await null; log.push('a2'); await null; log.push('a3'); })();
      Promise.resolve().then(() => log.push('m1')).then(() => log.push('m2')).then(() => log.push('m3')).then(() => log.push('m4'));
      log.push('sync end'); await p; await new Promise(r => setTimeout(r, 0)); return 'done';
    },
    finallyAfterAwait: async log => {
      const f = async () => {
        try { log.push('try'); await tick(); log.push('after await'); return 'r'; } finally { log.push('finally'); }
      };
      const p = f(); log.push('caller'); return await p;
    },
    finallyOverride: async log => { const f = async () => { try { await null; return 1; } finally { log.push('fin'); } }; return f(); },
    finallyReturnOverride: async log => { const f = async () => { try { await null; return 1; } finally { return 2; } }; return f(); },
    catchRejectedAwait: async log => {
      try { await Promise.reject(new Error('x')); } catch (e) { log.push('caught ' + e.message); return 'ok'; }
    },
    catchRejectedNonError: async log => {
      try { await Promise.reject(42); } catch (e) { log.push('caught ' + typeof e + ' ' + e); return e; }
    },
    throwAfterAwaitNonError: async log => { await null; throw 'str-reason'; },
    throwAfterAwaitError: async log => { await null; throw new RangeError('after'); },
    throwNullAfterAwait: async log => { await null; throw null; },
    rejectReturnPromise: async log => Promise.reject(new TypeError('returned')),
    returnAwaitInTry: async log => { try { return await Promise.reject(new Error('inner')); } catch (e) { return 'caught ' + e.message; } },
    awaitInCatchAndFinally: async log => {
      try { throw new Error('e1'); } catch (e) { await null; log.push('catch ' + e.message); } finally { await null; log.push('finally'); }
      return log.length;
    },
    finallyThrowsAfterAwait: async log => { try { await null; return 1; } finally { await null; throw new EvalError('fin'); } },
    forAwaitGen: async log => { let s = 0; for await (const x of agen(log)) { s += x; log.push('got ' + x); } return s; },
    forAwaitBreak: async log => { for await (const x of agen(log)) { log.push('got ' + x); if (x === 2) break; } return 'broke'; },
    forAwaitThrow: async log => {
      const seen = []; try { for await (const x of agenThrow()) seen.push(x); } catch (e) { return [seen, e.name, e.message]; }
    },
    agenManual: async log => {
      const g = agen(log); const a = await g.next(); const b = await g.return(9); const c = await g.next(); return [a, b, c];
    },
    agenThrowInto: async log => {
      const g = agen(log); await g.next();
      try { await g.throw(new Error('into')); } catch (e) { return ['threw', e.message]; } return 'no throw';
    },
    agenDelegate: async log => { const out = []; for await (const x of agenDelegate(log)) out.push(x); return out; },
    awaitThenable: async log => await { then (r) { log.push('then called'); r(5); } },
    awaitThenableThrowing: async log => { try { await { then () { throw new URIError('then'); } }; } catch (e) { return e.name; } },
    asyncMethodThis: async log => { const o = { v: 3, async m () { await null; return this.v; } }; return o.m(); },
    asyncArrowLexical: async log => {
      function outer () { return (async () => { await null; return [this.v, arguments[0], arguments.length]; })(); }
      return outer.call({ v: 1 }, 'arg', 'b');
    },
    concurrentAll: async log => {
      const f = async (i) => { log.push('s' + i); await tick(); log.push('m' + i); await tick(); log.push('e' + i); return i; };
      return Promise.all([f(1), f(2), f(3)]);
    },
    recursion: async log => fact(6),
    loopClosures: async log => { const fns = []; for (let i = 0; i < 3; i++) { await null; fns.push(() => i); } return fns.map(f => f()); },
    defaultsAndDestructuring: async log => {
      const f = async function ({ a = 1, b: [c] = [2] } = {}, d = a + c) { await null; return [a, c, d, arguments.length]; };
      return [await f(), await f({ a: 5, b: [6] }, 0)];
    },
    asyncInArrayCallback: async log => Promise.all([1, 2, 3].map(async x => { await null; return x * 2; })),
    syncThrowInAsyncNotSync: async log => {
      const f = async () => { throw new Error('sync part'); }; let sync = 'no sync throw'; let p;
      try { p = f(); } catch (e) { sync = 'threw synchronously'; }
      try { await p; } catch (e) { return [sync, e.message]; }
    },
    awaitTimeout: async log => { const v = await new Promise(r => setTimeout(() => r('late'), 20)); log.push(v); return v; },
    sequentialAwaitsInLoop: async log => { let s = 0; for (const x of [1, 2, 3]) s += await Promise.resolve(x); return s; },
    whileAwait: async log => { let i = 0; while (await Promise.resolve(i < 3)) i++; return i; },
    awaitInCondition: async log => { const r = (await Promise.resolve(true)) ? await Promise.resolve('y') : 'n'; return r; },
    awaitInTemplateAndCall: async log => {
      const join = (...xs) => xs.join('-'); return `${await 1}:${join(await 2, await Promise.resolve(3))}`;
    },
    promiseIdentity: async log => {
      const f = async () => 1; const p = f(); return [p instanceof Promise, Object.getPrototypeOf(p) === Promise.prototype, typeof p.then];
    },
    asyncFnMeta: async log => {
      const f = async function named (a, b) {}; return [f.name, f.length, Object.prototype.toString.call(f), f.constructor.name];
    },
    nestedTryFinallyUnwind: async log => {
      const g = async () => {
        try { try { await tick(); log.push('inner after'); } finally { log.push('inner finally'); } log.push('between'); await tick(); }
        finally { log.push('outer finally'); }
        return 'g';
      };
      return g();
    },
    syncFinallyCountWithAsyncCallee: async log => {
      const child = async () => { await null; return 1; };
      function caller () { try { return child(); } finally { log.push('sync finally'); } }
      const p = caller(); log.push('after caller'); return p;
    },
    finallyAfterRejectedAwait: async log => {
      const f = async () => { try { await Promise.reject(new Error('rejected')); } finally { log.push('finally'); } };
      try { await f(); } catch (e) { return 'caught ' + e.message; }
    },
    finallyAfterRejectedNonError: async log => {
      const f = async () => { try { await Promise.reject('plain'); } finally { log.push('finally'); } };
      try { await f(); } catch (e) { return 'caught ' + e; }
    },
    finallyAfterThrowAfterAwait: async log => {
      const f = async () => { try { await tick(); throw new Error('after await'); } finally { log.push('finally'); } };
      try { await f(); } catch (e) { return 'caught ' + e.message; }
    },
    finallyOfAwaitingMethod: async log => {
      const view = { busy: false, async fetch () { await null; throw new Error('offline'); },
        async refresh () { this.busy = true; try { await this.fetch(); } finally { this.busy = false; log.push('refreshed'); } } };
      try { await view.refresh(); } catch (e) { return [e.message, view.busy]; }
    },
    uncaughtThroughFinallyAfterAwait: async log => { try { await null; null.boom(); } finally { log.push('finally'); } }
  };
  return name === '*names*' ? Object.keys(asyncScenarios) : asyncScenarios[name](log);
}

export function sibA () {
  const s = { a: async () => { const v = await new Promise(r => setTimeout(() => r('late'), 5)); return v; },
    b: () => { for (const x of [1]) ; } };
  return s.a();
}
export function sibB () {
  const s = { a: async () => { const v = await new Promise(r => setTimeout(() => r('late'), 5)); return v; },
    b: async () => { for (const x of [1]) await x; } };
  return s.a();
}
export function sibE () {
  const a = async () => { await null; return 'v'; }; const b = async () => { for await (const x of [1]) {} }; return a();
}
export function sibF () { const a = async () => { await null; return 'v'; }; const b = () => { for (const x of [1]) {} }; return a(); }
export function sibG () { const a = async () => 'noawait'; const b = () => { for (const x of [1]) {} }; return a(); }
export function sibSync () { const a = () => 'sync'; const b = () => { for (const x of [1]) {} }; return a(); }
export async function forOfThenReturn () {
  const v = await new Promise(r => setTimeout(() => r('late'), 5)); for (const x of [1]) {} return v;
}
export async function forOfBeforeAwait () { for (const x of [1]) {} const v = await Promise.resolve('v2'); return v; }
async function * g1 () { yield 1; throw new TypeError('t'); }
export async function forAwaitCatchNoAwait () {
  try { for await (const x of g1()) ; } catch (e) { return 'caught ' + e.message; } return 'none';
}
function * sg () { yield 1; throw new TypeError('s'); }
export function forOfCatch () { try { for (const x of sg()) ; } catch (e) { return 'caught ' + e.message; } return 'none'; }
export async function asyncMethodNoAwait () { const o = { async m () { return 1; } }; return o.m(); }
export function asyncMethodFromSync () { const o = { async m () { await null; return 2; } }; return o.m(); }
export async function getterAfterAwait () { await null; const o = { get x () { return 7; } }; return o.x; }
export async function methodInClassAfterAwait () { await null; class Q { m () { return 8; } } return new Q().m(); }
export function nativeValueOf () { return +{ valueOf () { throw new SyntaxError('valueOf failure'); } }; }
export function nativeGetter () { return Object.assign({}, { get value () { throw new RangeError('getter failure'); } }); }
export function nativeLength () {
  return Array.prototype.forEach.call({length: {valueOf () { throw new TypeError('length failure'); }}}, () => {});
}
export async function methodAfterAwait () {
  await null; const object = { value: 3, method () { return this.value; } }; return object.method();
}
export function delayedForAwaitSibling () {
  const a = async () => { const value = await new Promise(resolve => setTimeout(() => resolve('sibling'), 5)); return value; };
  const b = async () => { for await (const value of [1]) {} };
  return a();
}
export async function compoundAwaitInLoop () {
  let sum = 0; for (const value of [1, 2, 3]) sum += await Promise.resolve(value); return sum;
}

/** Throws `failure` from a native coercion or getter. */
export function nativeErrorIdentity (kind, failure) {
  if (kind === 'valueOf') return +{ valueOf () { throw failure; } };
  if (kind === 'getter') return Object.assign({}, { get value () { throw failure; } });
  return Array.prototype.forEach.call({length: {valueOf () { throw failure; }}}, () => {});
}
/** Pauses after awaiting in a method or an iterator arrow. */
export function asyncPause (kind, log) {
  const object = {value: 7, async method () { log.push('before'); await null; debugger; log.push('after'); return this.value + 1; }};
  if (kind === 'method') return object.method();
  const arrow = async () => {
    for (const value of [object.value]) { log.push('before'); await null; debugger; log.push('after'); return value + 1; }
  };
  return arrow();
}

/** A form whose validation stops after its first await when `data.pause` is set, and rejects data without a name. */
export class Form {
  constructor (log) { this.log = log; this.saved = 0; }
  async validate (data) {
    try { await null; if (data.pause) debugger; if (!data.name) throw new Error('name missing'); } finally { this.log.push('validated'); }
  }
  async submit (data) {
    try { await this.validate(data); this.saved++; return 'saved'; } catch (e) { return 'rejected: ' + e.message; }
  }
}
/** Stops, then throws through a finally block of its own and of the function that it calls (`value`: a value that is no Error). */
export function throwAfterStop (log, value) {
  const read = () => { try { if (value) throw value; return null.value; } finally { log.push('read'); } };
  try { debugger; return read(); } finally { log.push('finally'); }
}

/** Applies an array method (the current one, or `nativeMethod`) and summarizes result, holes, callback calls and mutations. */
export function exerciseArray (method, scenario, nativeMethod) {
  const implementation = nativeMethod || Array.prototype[method];
  let input = [3, , 1, undefined, 2];
  if (scenario === 'inherited') input = Object.assign(Object.create({1: 4}), {0: 3, 2: 1, length: 3});
  if (scenario === 'empty') input = [];
  if (scenario === 'null') input = null;
  if (scenario === 'species') {
    input = [1, , 3];
    input.constructor = {[Symbol.species]: function Result (length) { this.length = length; }};
  }
  const calls = [], context = {tag: 'receiver'};
  const callback = function (value, index, array) {
    if (scenario === 'mutating' && index === 0) { array.push(99); delete array[2]; }
    calls.push([value, index, array === input, this === context]);
    return method === 'map' ? value * 2 : value === 1;
  };
  let args = [scenario === 'invalid' || scenario === 'empty' ? null : callback, context];
  if (method === 'reduce' || method === 'reduceRight') {
    args = [function (memo, value, index, array) {
      if (scenario === 'mutating') array.push(99);
      calls.push([value, index, array === input, this === undefined]);
      return memo + (value || 0);
    }];
    if (scenario !== 'no-initial' && scenario !== 'empty') args.push(0);
    if (scenario === 'invalid') args[0] = null;
  }
  if (method === 'sort') {
    if (scenario === 'stable') input = [{key: 2, id: 'a'}, {key: 1, id: 'b'}, {key: 2, id: 'c'}];
    if (scenario === 'default') { input = [20, 1, 10, undefined, , 2]; args = []; }
    else args = [scenario === 'invalid' ? null : function (a, b) { return scenario === 'stable' ? (a.key - b.key) * 10 : (a - b) * 10; }];
  }
  try {
    const result = implementation.apply(input, args);
    const summarize = value => {
      if (!value || typeof value !== 'object') return value;
      const entries = [], keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) if (keys[i] !== 'constructor') entries.push([keys[i], value[keys[i]]]);
      return {array: Array.isArray(value), length: value.length, entries};
    };
    return {same: result === input, result: summarize(result), input: summarize(input), calls};
  } catch (error) { return {error: error.name, calls}; }
}

/** Suspends every callback of a real array method call. */
export function pauseInArray (method, pause) {
  const log = [], input = [3, 1, 2];
  const callback = function (a, b) {
    if (pause) debugger;
    if (method === 'sort') return (a - b) * 10;
    if (method === 'reduce' || method === 'reduceRight') { log.push(b); return a + b; }
    log.push(a);
    return method === 'map' ? a * 2 : a === 2;
  };
  const args = method === 'reduce' || method === 'reduceRight' ? [callback, 0] : [callback];
  return {result: Array.prototype[method].apply(input, args), input, log};
}

export async function cached () { return 1; }
export async function fails (error) { throw error; }
export async function later (promise, log, pause) {
  log.push('start');
  const value = await promise;
  log.push('awaited');
  if (pause) debugger;
  return value + 1;
}
/** Keeps a synchronous caller running while its child awaits. */
export function syncCaller (promise, log) {
  try {
    const pending = later(promise, log, false);
    log.push('caller returned');
    return {pending};
  } catch (error) { return {caught: error}; }
}
export function asyncClosures () { return {arrow: async () => 2, expression: async function () { return 3; }}; }
/** Reaches the async boundary after the caller switches to the interpreter. */
export function resumedSyncCaller (promise, log) {
  debugger;
  return syncCaller(promise, log);
}

/** Passes a callback that fails to the uninstrumented `helper`. */
export function failThroughNative (helper) { return helper(() => failing()); }
function failing () { return null.boom; }
/** Passes a callback that stops to the uninstrumented `helper` and returns its result. */
export function stopThroughNative (helper, log) {
  log.push('start');
  const result = helper(() => { log.push('callback'); debugger; return 1; });
  log.push('after');
  return result;
}
/** Stops in callbacks of built-ins without debug replacements. */
export function stopInBuiltinCallbacks (log) {
  const found = [1, 2, 3].find(value => { log.push(value); if (value === 2) debugger; return false; });
  new Map([[1, 'a'], [2, 'b']]).forEach((value, key) => { log.push(value); if (key === 1) debugger; });
  log.push('found ' + found);
  return log.length;
}
function readTotal () { debugger; return 2; }
/** Stops in a bound method and in an intercepted getter that instrumented code calls. */
export function stopInBoundAndGetter (log) {
  const object = {k: 5, method () { debugger; return this.k; }};
  Object.defineProperty(object, 'total', {get: readTotal});
  const result = object.method.bind(object)() + object.total;
  log.push(result);
  return result;
}
function stopForRun () { debugger; return 3; }
/** Captures an intercepted function that stops with the core `run` from intercepted code and resumes it. */
export function captureWithRun (run) {
  const result = run(stopForRun);
  return result.isContinuation ? result.resume() : 'no continuation';
}
/** Declares a class in a loop body, which the debugger cannot run: the function runs natively. */
export function classInLoop (values) {
  const results = [];
  for (let i = 0; i < values.length; i++) { class Box { constructor (content) { this.content = content; } } results.push(new Box(values[i]).content); }
  return results;
}
/** Passes a callback that stops to `helper` through a function bound to it. */
export function stopThroughBoundHelper (helper, log) {
  const result = helper.bind(null)(() => { log.push('callback'); debugger; return 1; });
  log.push('after');
  return result;
}
/** Visits a Map through its bound forEach method with a callback that stops at the first entry. */
export function stopThroughBoundForEach (log) {
  const map = new Map([[1, 'a'], [2, 'b']]), each = map.forEach.bind(map);
  each((value, key) => { log.push(value); if (key === 1) debugger; });
  log.push('done');
  return log.length;
}
/** Maps two values through the uninstrumented `helper` with a callback that stops at the first value. */
export function stopInMapThroughHelper (helper, log) {
  const result = helper([1, 2], value => { log.push('callback ' + value); if (value === 1) debugger; return value * 10; });
  log.push('after ' + result);
  return result;
}
function* stoppingValues (log) { log.push('start'); yield 1; debugger; log.push('resumed'); yield 2; }
/** Consumes a generator that stops through native iteration: spread, Array.from, destructuring and an uninstrumented helper. */
export function iterateStoppingGenerator (helper, log) {
  const [a, b] = stoppingValues(log);
  return [[...stoppingValues(log)], Array.from(stoppingValues(log)), [a, b], helper(stoppingValues(log))];
}
/** Returns an object whose accessors throw and stop, for native code to read and assign later. */
export function makeAccount () {
  return {balance: 1, get checked () { if (this.balance < 5) throw new RangeError('low'); return this.balance; },
    set limit (value) { this._limit = value; debugger; }};
}
/** Converts an object whose valueOf stops with an operator, and calls valueOf directly. */
export function convertStoppingValue (log) {
  const value = {valueOf () { log.push('valueOf'); debugger; return 2; }};
  const sum = value + 1;
  log.push('sum ' + sum);
  return sum + value.valueOf();
}

function* stopFreeValues (values) { for (const value of values) yield value * 2; }
function readThrough (proxy, keys) { const out = []; for (const key of keys) out.push(proxy[key]); return out; }
function Point (x) { this.x = x; }
function makePoints (values) { const out = []; for (const value of values) out.push(new Point(value)); return out; }
/**
 * Runs generators and functions with for…of loops that have no stop of their own, at the top level of the module
 * and nested in this function, which stops when `pause` is set.
 */
export function iterationShapes (pause) {
  if (pause === true) debugger;
  const values = stopFreeValues([1, 2]), proxy = new Proxy({}, {get: (target, key) => 'trap ' + String(key)});
  let total = 0;
  const add = items => { for (const item of items) total += item; };
  function* pairs (items) { for (const item of items) yield [item, total]; }
  add([3, 4]);
  const point = makePoints([5])[0], nested = pairs([6]);
  return [Object.prototype.toString.call(values), values instanceof stopFreeValues, [...values], readThrough(proxy, ['a']),
    Object.keys(point), total, Object.prototype.toString.call(nested), [...nested]];
}
/** A swatch whose fill getter stops, like a stopping derived fill of a morph that the renderer of lively.morphic reads. */
export class Swatch {
  constructor () { this.reads = 0; }
  get fill () { this.reads++; debugger; return 'green'; }
  shade () { return 'shade of ' + this.fill; }
}
/** The sum of the numbers below `n`, with a stop in each iteration. */
export function sumWithStops (n) { let sum = 0; for (let i = 0; i < n; i++) { debugger; sum += i; } return sum; }
/** A count whose valueOf stops in each of its iterations. */
export class Tally { valueOf () { let count = 0; for (let i = 0; i < 20000; i++) { debugger; count++; } return count; } }
/** A size whose resize assigns its width and height with an array pattern; the width setter counts its runs and stops. */
export class Size {
  constructor () { this._w = 0; this._h = 0; this.widths = 0; }
  set width (w) { this.widths++; debugger; this._w = w; }
  set height (h) { this._h = h; }
  resize (w, h) { [this.width, this.height] = [w, h]; return this._w * this._h; }
}
export function tallied () { return +new Tally(); }
function priceOf (item, pause) { if (pause) debugger; return item * 2; }
/** Sums the prices of `items` in a for…of loop; a price that stops is a promise, which counts 100. */
export function totalOf (items, pause) {
  let total = 0;
  for (const item of items) { const price = priceOf(item, pause); total += price instanceof Promise ? 100 : price; }
  return total;
}
/**
 * A view model whose setup shows the model's value with a handler that it calls once and connects to the model with
 * `connect`, the function of lively.bindings.
 */
export class BindingsPanel {
  constructor () { this.model = { value: 0 }; this.label = ''; this.log = []; }
  setup (pause, connect) {
    if (pause) debugger;
    const refresh = value => {
      this.label = 'value ' + value;
      this.log.push(this.label);
      if (value > 1) debugger;
      this.log.push('shown ' + value);
      return this.label;
    };
    refresh(this.model.value);
    connect(this.model, 'value', { refresh }, 'refresh');
    return this;
  }
}
/** Closures whose source lively.bindings keeps as the converter of a connection. */
export function converters () {
  const factor = 2;
  return [value => value * 2, function named (value) { return value + factor; }, values => { for (const value of values) return value; }];
}
function Shape (x) { this.x = x; }
/** Reflects on closures and constructors that an intercepted function creates and on a constructor of the module. */
export function reflection () {
  const f = function () {}, g = () => {};
  function P (x) { this.x = x; }
  const p = new P(1), shape = new Shape(2);
  return [f.name, g.name, Object.keys(f), Object.keys(g), Object.keys(P), P.prototype.constructor === P, p.constructor === P,
    Object.keys(p), shape.constructor === Shape, Shape.prototype.constructor === Shape];
}
/** Reads a local variable through a direct eval, which the debugger cannot run: the function runs natively. */
export function evalLocals () { const a = 5; return eval('a + 1'); }
/** Assigns a parameter through `arguments`, which the debugger cannot run: the function runs natively. */
export function aliasedArguments (value) { arguments[0] = 2; const read = value; value = 3; return [read, arguments[0]]; }
/** Reads an outer variable and an earlier parameter from default values, which do not see the declarations of the body. */
export function defaultValues () {
  const x = 'outer';
  function read (value = x) { let x = 'inner'; return value; }
  const pair = (first = x, second = () => first + '!') => second();
  return [read(), pair()];
}
function priceWithStop (value, log) { log.push('price ' + value); if (value === 2) debugger; return value * 10; }
function* pricesOf (values, log) { for (const value of values) yield priceWithStop(value, log); }
/** Spreads and destructures a generator without a stop of its own, whose body calls a function that stops. */
export function iteratedPrices (log) {
  const spread = [...pricesOf([1, 2], log)], [first, second] = pricesOf([3, 2], log);
  log.push('after');
  return [spread, first, second, Math.max(...pricesOf([2], log))];
}
/** Yields what `f` gives for each of `items`, from a generator with a stop of its own, which the debugger interprets. */
export function* scaledValues (items, f) { if (items.never) debugger; for (const item of items) yield f(item); }
/** Iterates a generator method of an object literal, which rewritten code creates as a native closure. */
export function generatorMethod () { const o = {*values () { yield this === o; yield 2; }}; return [...o.values()]; }
/**
 * Catches errors of native calls in loops of a function with a for…of loop and a stop of its own, which it does not
 * reach; a parse that succeeds after six calls bounds the while loop.
 */
export function caughtNativeErrors (log) {
  if (log === 'pause') debugger;
  let n = 0, calls = 0;
  for (const text of ['1', '{', '2']) { try { log.push(JSON.parse(text)); } catch (e) { log.push('bad'); } log.push('after'); }
  while (n < 3) { n++; try { JSON.parse(++calls > 6 ? 'null' : '{'); } catch (e) {} }
  return [n, calls];
}
/** Leaves catch clauses with continue, break and throw, and creates closures in catch clauses and nested ones. */
export function catchScopes (log) {
  let n = 0, e = 'outer';
  for (let i = 0; i < 3; i++) { try { if (i === 1) throw 'skip'; n++; } catch (e) { continue; } }
  while (true) { try { throw 'inner'; } catch (e) { break; } }
  const closures = [];
  for (let i = 0; i < 2; i++) { try { throw new Error('e' + i); } catch (err) { closures.push(() => err.message); } }
  try { throw 1; } catch (a) { try { throw 2; } catch (b) { closures.push(() => [a, b]); } }
  return [n, e, closures.map(f => f())];
}
function parameterHelper (value, log) { log.push('helper ' + value); return value; }
/** Creates closures in parameter default values, which share the parameters with the body, and calls a function in one. */
export function parameterClosures (log) {
  function read (a, g = () => a) { a = 2; return g(); }
  const arrow = (a, set = v => { a = v; }) => { set(5); return a; };
  function called (p = parameterHelper('p', log)) { log.push('body ' + p); return 'f:' + p; }
  return [read(1), arrow(1), called()];
}
const ORIGIN = 1, FILL = 'black', KEY = 'k';
function point (x, y) { return {x, y}; }
/** Uses module bindings only in default values and computed keys of patterns: of parameters, declarations and nested functions. */
export function patternDefaults (log) {
  function params ({position = point(ORIGIN, ORIGIN)} = {}) { return position; }
  function body (options) {
    const {position = point(0, 0), fill = FILL, [KEY]: key = KEY} = options, [first = ORIGIN] = [];
    return [position, fill, key, first];
  }
  const nested = options => (({at = point(2, 2)} = {}) => at)(options);
  return [params(), body({}), nested()];
}
/** Uses module bindings in pattern defaults of a frame with a for…of loop, which the debugger interprets, also after a stop. */
export function interpretedPatternDefaults (log) {
  if (log === 'pause') debugger;
  for (const _ of [0]) {}
  const {late = ORIGIN, [KEY]: key = FILL} = {}, [first = point(ORIGIN, 2)] = [];
  return [late, key, first, patternDefaults(log)];
}
