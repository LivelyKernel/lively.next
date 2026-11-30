/* global describe, it */
import { expect } from 'mocha-es6';
import { Path } from 'lively.lang';
import { walk } from 'lively.ast';
import { serialize, deserialize } from 'lively.serializer2';
import { run, enableDebugSupport, disableDebugSupport, debugReplacements, setNativeBoundaryRuntime, Continuation } from '../lib/stackReification.js';

/** A function from its source; a statement list (ending with `;`) becomes the body of `function task()`. */
const fn = source => globalThis.Function('return (' + (source.endsWith(';') ? `function task() { ${source} }` : source) + ')')();
const restore = value => deserialize(JSON.parse(JSON.stringify(serialize(value))));
const forOfLoop = ast => { let loop; walk.simple(ast, {ForOfStatement: node => { loop = loop || node; }}); return loop; };
/** A step that saves edited source as the receiver method `name` (default: the function name). */
const save = (source, name) => (c, env) => {
  env.this[name || fn(source).name] = Object.assign(fn(source), name ? {displayName: name} : {});
};

function check (c, expected, env) {
  for (const [key, value] of Object.entries(expected)) {
    const frame = c.currentFrame;
    if (key === 'is') expect(c).deep.equals(value);
    else if (key === 'frames') expect(c.frames()).length(value);
    else if (key === 'pc') expect(typeof value === 'number' ? frame.getPC().loc.start.line : frame.getPC().type).equals(value);
    else if (key === 'lookup') for (const name in value) expect(frame.lookup(name), name).deep.equals(value[name]);
    else if (key === 'this') expect(frame.getThis()).equals(env.this);
    else if (key === 'fn') expect(frame.func.name()).equals(value);
    else if (key === 'receiver' || key === 'env') {
      for (const name in value) expect((key === 'env' ? env : env.this)[name], name).deep.equals(value[name]);
    }
    else if (key === 'exception' && typeof value === 'function') expect(c.exception).instanceOf(value);
    else expect(c[key], key).deep.equals(value);
  }
}

/**
 * Starts `task` (a function or its source) with `run`, binding `env` (or `env()`) and passing `env.args`; a `null` receiver
 * property named like the function receives it. Each step acts on the current value `c`: 'name' or ['name', ...args] replaces
 * `c` with `c.name(...args)` (or the property), awaited with an 'await ' prefix, and actions require a continuation; 'await'
 * awaits `c`; 'restore' saves and loads `c` as JSON; a function `(c, env)` checks or edits; an object checks `is` (deep equal),
 * `frames`, `pc` (node type or line), `lookup`, `this` (frame receiver is `env.this`), `fn` (frame function name), properties of
 * `receiver` (`env.this`) and `env`, `exception` (class or value) or other properties of `c`.
 */
async function play (env, task, ...steps) {
  env = typeof env === 'function' ? env() : env;
  const {args = []} = env, func = typeof task === 'string' ? fn(task) : task, key = func.displayName || func.name;
  delete env.args;
  if (env.this?.[key] === null) env.this[key] = func;
  let c = run(func, null, args, env);
  for (const step of steps) {
    if (typeof step === 'function') step(c, env);
    else if (!Array.isArray(step) && typeof step === 'object') check(c, step, env);
    else {
      const [action, ...params] = [].concat(step), name = action.replace(/^await ?/, ''), method = typeof c[name] === 'function';
      if (method) expect(c.isContinuation, name).equals(true);
      const value = name === 'restore' ? restore(c) : !name ? c : method ? c[name](...params) : c[name];
      c = action.startsWith('await') ? await value : value;
    }
  }
}

const counter = () => ({this: {count: 0, step: '1', pause: true, updateCount () {}}});
const increment = 'function increment() { var amount = this.step; if (this.pause) debugger; this.count += Number(amount);' +
  ' this.updateCount(); return this.count; }';
const yieldTask = 'function* values() { debugger; yield 2; return 4; } const iterator = values(); const first = iterator.next();' +
  ' return first.value + iterator.next().value;';
const quantities = 'function* values() { for (const quantity of [2, 3]) { let amount = quantity; debugger; yield amount; } }';
const asyncQuantities = 'async ' + quantities.replace('debugger;', 'await Promise.resolve(); debugger;');
const doubled = source => save(source.replace('yield amount;', 'yield amount * 2;'));
const closable = () => ({closed: false, [Symbol.asyncIterator] () { return this; }, next: () => Promise.resolve({value: 2, done: false}),
  async return () { await Promise.resolve(); this.closed = true; return {done: true}; }});
const closing = () => ({source: {closes: 0, [Symbol.iterator] () {
  return {next: () => ({value: 1, done: false}), return: () => { this.closes++; return {}; }};
}}});
const factorClosure = Function('factor', 'return function compute() { factor += 1; debugger; return factor; }')(1);
const record = (name, module) => `const ${name} = ${module}.recordDebugClosure(() => value, {value: _debugCell}, 0, 1, __lvOriginalCode,` +
  ` "${name}");`;

const scenarios = [
  ['calls native function proxies without probing their private metadata', {callable: new Proxy(value => value + 1, {
    get (target, key, receiver) {
      if (['livelyDebuggingEnabled', 'isInterpretableFunction'].includes(key)) throw new Error('Private metadata rejected');
      return Reflect.get(target, key, receiver);
    }
  })}, 'debugger; return callable(3);', 'resume', {is: 4}],
  ['rewrites method closure bindings after removing native compiler annotations', {},
    'const _debugCell = {get value() { return value; }}; let value = 2; ' +
    record('read', '__lvVarRecorder.System.get("@lively-env").moduleEnv("example.js")') +
    record('current', '__lvVarRecorder.__currentLivelyModule') + ' debugger; value = 4; return read() + current();',
  {exception: undefined}, c => expect(c.currentFrame.lookup('read')() + c.currentFrame.lookup('current')()).equals(4), 'resume', {is: 8}],
  ['reports a missing callee without replacing the error with debugger internals', {this: {}}, 'debugger; return this.convert(2);',
    'resume', {isContinuation: true, exception: TypeError},
    c => { expect(c.exception.message).not.contains('toString'); c.currentFrame.getThis().convert = value => value * 3; },
    'resume', {is: 6}],
  ['resumes for of without replaying iterator advancement and retains each iteration binding', {log: []}, 'let reads = [];' +
    ' for (const value of [1, 2, 3]) { log.push(value); reads.push(() => value); if (value === 2) debugger; }' +
    ' return reads.map(read => read());',
  {isContinuation: true, exception: undefined, lookup: {value: 2}, env: {log: [1, 2]}}, 'resume', {is: [1, 2, 3], env: {log: [1, 2, 3]}}],
  ['closes an iterator on a caught exception thrown in its loop or by a callee', closing(),
    'try { for (const value of source) { throw new Error("stop"); } } catch (error) {} try { for (const value of source) {' +
    ' function fail() { throw new Error("stop"); } fail(); } } catch (error) {} return source.closes;', {returnValue: 2}],
  ['keeps an iterator open while suspended and closes it on break and on a caught exception', closing(), 'for (const value of source) {' +
    ' debugger; break; } try { for (const value of source) { debugger; throw new Error("stop"); } } catch (error) {} return source.closes;',
  {env: {source: {closes: 0}}}, 'resume', {env: {source: {closes: 1}}}, 'resume', {is: 2}],
  ['steps through object spread while retaining computed keys and copied values', () => {
    const env = {reads: 0, source: {get amount () { env.reads++; return 2; }}};
    return env;
  }, 'debugger; const result = {before: 1, ...source, ["after"]: 3}; return result;',
  'stepOver', 'resume', {is: {before: 1, amount: 2, after: 3}, env: {reads: 1}}],
  ['runs to an await statement without starting its operation', () => {
    const env = {calls: 0, later: () => { env.calls++; return Promise.resolve(3); }};
    return env;
  },
    'async function task() {\n debugger;\n let first = await later();\n let second = await later();\n return first + second;\n}',
    ['await runToLine', 4], {pc: 4, env: {calls: 1}}, 'await resume', {is: 6, env: {calls: 2}}],
  ['repairs an uncaught missing method and retries without repeating completed effects', {this: {visits: 0}},
    'this.visits++; return this.missing(2);', {exception: TypeError}, (c, env) => { env.this.missing = value => value * 3; },
    'resume', {is: 6, receiver: {visits: 1}}],
  ['keeps the active child when proceeding while inspecting a caller', {receiver: {visits: 0}},
    'function child() { receiver.visits++; debugger; return 3; } return child() + 2;', {frames: 2}, 'resume',
    {is: 5, env: {receiver: {visits: 1}}}],
  ['returns an override value from a child to its suspended caller', {}, 'function child() { debugger; throw new Error("skip"); }' +
    ' return child() + 2;', ['returnFrom', 7], 'resume', {is: 9}],
  ['preserves block shadowing and shared closure bindings after stepping', {}, 'let amount = 1; let read; { let amount = 2;' +
    ' read = function() { return amount; }; debugger; amount = 4; } return [amount, read()];', {lookup: {amount: 2}},
  c => { c.currentFrame.getScope().findScope('amount').scope.set('amount', 3); expect(c.currentFrame.lookup('read')()).equals(3); },
  'stepOver', 'resume', {is: [1, 4]}],
  ['enforces const writes while allowing object mutation', {}, 'const item = { count: 1 }; debugger; return item.count;', c => {
    const scope = c.currentFrame.getScope().findScope('item').scope;
    expect(() => scope.set('item', {})).to.throw(TypeError);
    scope.get('item').count = 5;
  }, 'resume', {is: 5}],
  ['initializes a lexical declaration after suspension and preserves the temporal dead zone', {},
    'debugger; let amount = 2; return amount;',
    c => expect(() => c.currentFrame.lookup('amount')).to.throw(ReferenceError), 'resume', {is: 2}],
  ['restarts a block frame using original arguments and its outer environment', {args: [3]},
    'function task(arg) { let outer = arg; { let inner = 2; debugger; } return outer; }', 'restartFrame', 'resume', {lookup: {inner: 2}},
    'resume', {is: 3}],
  ['steps out of a child and stops before executing its caller', {this: {count: 0}}, 'function child() { debugger; return 3; }' +
    ' let value = child(); this.count += value; return this.count;', 'stepOut', {receiver: {count: 0}}, 'resume', {is: 3}],
  ['steps into an ordinary receiver method and retains the caller result',
    {this: {child: fn('function child(value) { let doubled = value * 2; return doubled; }')}}, 'debugger; return this.child(3) + 1;',
    'stepOver', 'stepInto', {exception: undefined, frames: 2, this: true}, 'resume', {is: 7}],
  ['applies a reformatted edit with a new local to unexecuted code without replaying earlier side effects', {this: {count: 0, task: null}},
    'this.count++; let amount = 2; debugger; this.count += amount; return this.count;',
    save('function task() {\n this.count++;\n let amount = 2;\n debugger;\n let factor = 3;\n' +
      ' this.count += amount * factor;\n return this.count;\n}'),
    'applySavedMethod', 'resume', {is: 7, receiver: {count: 7}}],
  ['rejects changing executed code while preserving the original suspended frame', {this: {count: 0, task: null}},
    'this.count++; debugger; return this.count;', save('function task() { this.count += 2; debugger; return this.count; }'),
    c => expect(() => c.applySavedMethod()).to.throw(/Restart Frame/), 'resume', {is: 1}],
  ['runs to a source line without executing that line', {this: {count: 0}},
    'function task() {\n debugger;\n this.count++;\n this.count += 2;\n return this.count;\n}', ['runToLine', 4],
    {pc: 4, receiver: {count: 1}}, 'resume', {is: 3}],
  ['keeps per-iteration let bindings shared with the correct escaping closure', {}, 'let reads = []; for (let i = 0; i < 3; i++) {' +
    ' reads.push(function() { return i; }); if (i === 1) debugger; } return reads.map(function(read) { return read(); });',
  {lookup: {i: 1}}, 'resume', {is: [0, 1, 2]}],
  ['suspends before and after await while the surrounding timer keeps running', () => {
    const env = {ticks: 0, later: () => new Promise(resolve => setTimeout(() => { env.ticks++; resolve(3); }, 5))};
    return env;
  }, 'async function task() { debugger; let amount = await later(); debugger; return amount + 2; }',
  'await resume', {isContinuation: true, env: {ticks: 1}, lookup: {amount: 3}}, 'await resume', {is: 5}],
  ['opens a recoverable exception when an awaited promise rejects', () => {
    const failure = new Error('offline');
    return {failure, later: () => Promise.reject(failure)};
  }, 'async function task() { const value = await later(); return value; }',
  'await', (c, env) => expect(c.exception).equals(env.failure), ['returnFrom', 7], {is: 7}],
  ['keeps catch and finally dormant during await and debugger suspension',
    {this: {caught: 0, cleanups: 0}, later: () => Promise.resolve(3)}, 'async function task() { try { await later(); debugger; }' +
    ' catch (error) { this.caught++; } finally { this.cleanups++; } return this.cleanups; }',
    'await', {receiver: {caught: 0, cleanups: 0}}, 'await resume', {is: 1, receiver: {cleanups: 1}}],
  ['returns from the final child statement when stepping over it', {}, 'function child() { debugger; return 3; } return child() + 2;',
    'stepOver', 'stepOver', {frames: 1}, 'resume', {is: 5}],
  ['restarts a frame stopped in catch without retaining its old function locals', {args: [3]},
    'function task(value) { let local = value; try { throw new Error("test"); } catch(error) { debugger; } return local; }',
    'restartFrame', 'resume', {lookup: {local: 3}}, 'resume', {is: 3}],
  ['honors a nested rewritten debugger when proceeding from its caller', {},
    'function child() { debugger; return 3; } debugger; return child() + 2;', 'resume', {frames: 2}, 'resume', {is: 5}],
  ['honors a saved receiver method debugger while stepping over its call', {this: {child: fn('function child() { debugger; return 3; }')}},
    'debugger; return this.child() + 2;', 'stepOver', 'stepOver', {frames: 2}, 'resume', {is: 5}],
  ['keeps lexical self and arguments in an arrow block despite call rebinding', {this: {count: 4}, args: [3]}, 'function task(value) {' +
    ' const block = extra => { debugger; return this.count + arguments[0] + extra; }; return block.call({count: 99}, 2); }',
  {this: true}, c => expect(c.currentFrame.lookup('arguments')[0]).equals(3), 'resume', {is: 9}],
  ['steps into an expression arrow created after the original suspension', {this: {count: 4}},
    'debugger; const block = extra => this.count + extra; return block.call({count: 99}, 2);',
    'stepOver', 'stepOver', 'stepInto', {this: true}, 'resume', {is: 6}],
  ['uses the debug Array.some replacement with undefined values and sparse holes', {},
    'return [[undefined].some(function() { return true; }), Array(1).some(function() { throw new Error("hole"); })];',
    {returnValue: [true, false]}],
  ['runs an arrow entry point with explicitly supplied lexical receiver and arguments', {this: {count: 4}, arguments: [3], args: [2]},
    'value => { let local = value; debugger; return this.count + local + arguments[0]; }', {this: true}, 'resume', {is: 9}],
  ['applies saved source to an ordinary method reached through Step Into',
    {this: {visits: 0, child: fn('function child() { this.visits++; let amount = 2; debugger; return amount; }')}},
    'debugger; return this.child();', 'stepOver', 'stepInto', 'stepOver', 'stepOver',
    save('function child() {\n this.visits++;\n let amount = 2;\n debugger;\n return amount * 3;\n}'),
    'applySavedMethod', 'resume', {is: 6, receiver: {visits: 1}}],
  // Debugger actions on rewritten frames
  ['steps past a conditional debugger without completing the function', counter(), increment,
    'stepOver', {pc: 'ExpressionStatement', receiver: {count: 0}}, 'resume', {is: 1}],
  ['keeps the captured else branch when its condition changes while suspended', {this: {condition: false, count: 0}},
    'if (this.condition) this.count = 99; else { debugger; this.count += 1; } return this.count;',
    (c, env) => { env.this.condition = true; }, 'stepOver', {receiver: {count: 0}}, 'resume', {is: 1}],
  ['keeps a branch entered by the interpreter after restarting a frame', counter(), increment, 'restartFrame', 'resume',
    (c, env) => { env.this.pause = false; }, 'stepOver', {receiver: {count: 0}}, 'resume', {is: 1}],
  ['keeps evaluation errors during stepping in a recoverable continuation', {}, 'debugger; unavailableDebuggerBinding();',
    'stepOver', 'stepOver', {isContinuation: true, exception: ReferenceError}],
  ['restarts and resumes a rewritten frame without losing its pc or receiver', counter(), increment,
    'restartFrame', {pc: 'VariableDeclaration', this: true}, 'resume', 'resume', {is: 1}],
  ['restarts a method containing the let declaration produced by the Object Editor', {this: {step: '1', count: 0}, Number},
    'let amount = Number(this.step); debugger; this.count += amount; return this.count;',
    'restartFrame', {pc: 'VariableDeclaration'}, 'resume', 'resume', {is: 1}],
  ['restarts a nested function named like a global function without replacing it by the global', {},
    'function fetch(value) { debugger; return value + 1; } return fetch(1) + 1;', {fn: 'fetch'}, 'restartFrame',
    c => expect(c.currentFrame.func.getSource()).includes('value + 1'), 'resume', {is: 3}],
  ['restarts the saved replacement method on the same receiver with original arguments', {this: {count: 0, increment: null}, args: [2]},
    Object.assign(fn('function old_increment(delta) { let amount = delta; debugger; this.count += amount; return this.count; }'),
      {displayName: 'increment'}),
    save('function new_increment(delta) { let amount = delta * 3; debugger; this.count += amount; return this.count; }', 'increment'),
    'restartFrame', c => expect(c.currentFrame.func.getSource()).includes('delta * 3'), {this: true},
    'resume', {lookup: {amount: 6}}, 'resume', {is: 6, receiver: {count: 6}}],
  // Generators and async iteration
  ['resumes a debugger inside a generator into its caller without replaying effects', {effects: []}, 'function* values() {' +
    ' effects.push(1); debugger; yield 2; effects.push(3); return 4; } const iterator = values(); const first = iterator.next();' +
    ' return [first, iterator.next()];', {exception: undefined, fn: 'values'},
  'resume', {is: [{value: 2, done: false}, {value: 4, done: true}], env: {effects: [1, 3]}}],
  ['steps across a yield and out into the iterator caller', {}, yieldTask,
    'stepOver', {pc: 'ExpressionStatement'}, 'stepOut', {fn: 'task'}, 'resume', {is: 6}],
  ['steps over a yield into the iterator caller', {}, yieldTask, 'stepOver', 'stepOver', {fn: 'task'}, 'resume', {is: 6}],
  ['runs a generator frame toward a line after its next yield and stops in the iterator caller at that yield', {},
    'function task() {\n function* values() {\n debugger;\n yield 1;\n yield 2;\n }\n const iterator = values();\n' +
    ' const first = iterator.next();\n return [first, iterator.next()];\n}', {fn: 'values'}, ['runToLine', 5], {fn: 'task', frames: 1},
  'resume', {is: [{value: 1, done: false}, {value: 2, done: false}]}],
  // A generator without a stop of its own runs natively; Step Into its call creates one that the debugger can step.
  ['steps through the finally block that return() runs in a generator and delivers the iterator result', {log: []},
    'function* values() { try { yield 1; } finally { log.push("finally"); } } debugger; const iterator = values(); iterator.next();' +
    ' return iterator.return(7);', 'stepInto', 'stepInto', 'stepOver', 'stepInto', {fn: 'values'}, 'stepOver', {fn: 'task'},
  'resume', {is: {value: 7, done: true}, env: {log: ['finally']}}],
  ...['stepOver', 'stepOut'].map(action => [`delivers the exception of throw() to the caller after ${action} through the generator finally`,
    {log: []}, 'function* values() { try { yield 1; } finally { log.push("finally"); } } debugger; const iterator = values(); iterator.next();' +
    ' try { return iterator.throw(new Error("stop")); } catch (error) { return error.message; } return "none";',
    'stepInto', 'stepInto', 'stepOver', 'stepInto', {fn: 'values'}, action, {fn: 'task', frames: 1}, 'resume', {is: 'stop', env: {log: ['finally']}}]),
  ['returns an override result to next', {}, 'function* values() { debugger; yield 2; } return values().next();',
    ['returnFrom', 7], 'resume', {is: {value: 7, done: true}}],
  ['resumes for await without replaying next and retains iteration closures', {source: {reads: 0, closes: 0,
    [Symbol.asyncIterator] () { return this; }, return () { this.closes++; return Promise.resolve({done: true}); },
    next () { this.reads++; return Promise.resolve(this.reads <= 3 ? {value: this.reads, done: false} : {done: true}); }}},
  'async function task() { const reads = []; for await (const value of source) { reads.push(() => value); if (value === 2) debugger; }' +
  ' return reads.map(read => read()); }', 'await', {exception: undefined},
  (c, {source}) => expect([source.reads, source.closes]).deep.equals([2, 0]),
  'await resume', {is: [1, 2, 3]}, (c, {source}) => expect([source.reads, source.closes]).deep.equals([4, 0])],
  ['awaits synchronous iterable values and catches a rejected async iterator result',
    {source: {[Symbol.asyncIterator] () { return this; }, next () { return Promise.reject(new Error('iteration failed')); }}},
    'async function task() { let total = 0; for await (const value of [Promise.resolve(1), Promise.resolve(2)]) total += value;' +
    ' try { for await (const value of source) {} } catch (error) { return [total, error.message]; } }',
    'await', {returnValue: [3, 'iteration failed']}],
  ['closes async iterators on break and before delivering a body error to catch', {source: closable(), other: closable()},
    'async function task() { for await (const value of source) { break; } const closed = source.closed; try {' +
    ' for await (const value of other) { throw new Error("stop"); } } catch (error) { return [closed, error.message, other.closed]; } }',
    'await', {returnValue: [true, 'stop', true]}],
  ['uses async generators with await and for await through debugger stops', {effects: []},
    'async function task() { async function* values() { effects.push(1); yield await Promise.resolve(2); debugger; yield 3; }' +
    ' let total = 0; for await (const value of values()) total += value; return total; }',
    'await', {exception: undefined, fn: 'values'}, 'await resume', {is: 5, env: {effects: [1]}}],
  ['restores a debugger inside a generator and resumes its caller', {}, yieldTask, 'restore', 'resume', {is: 6}],
  ['debugs a generator consumed by a synchronous for of loop', {}, 'function* values() { yield 1; debugger; yield 2; } let total = 0;' +
    ' for (const value of values()) total += value; return total;', {exception: undefined}, 'resume', {is: 3}],
  ['keeps iterator state when applying a future generator edit', {this: {values: fn(quantities)}},
    'let total = 0; for (const value of this.values()) total += value; return total;',
    doubled(quantities), 'applySavedMethod', 'resume', {lookup: {quantity: 3}}, 'resume', {is: 10}],
  ...[['function', 'function later() {}'], ['let', 'let later = 1;']].map(([kind, declaration]) => [
    `refuses a saved edit that adds a ${kind} declaration to a block around the stop, naming the block declarations`, {this: {compute: null}},
    'function compute() { let total = 0; for (let i = 0; i < 2; i++) { debugger; total += i; } return total; }',
    save(`function compute() { let total = 0; for (let i = 0; i < 2; i++) { debugger; total += i; ${declaration} } return total; }`),
    c => expect(() => c.applySavedMethod()).throws('declarations of a block around the current statement changed'), 'resume', 'resume', {is: 1}]),
  ['restarts a nested function that a call gives a receiver with a method of the same name', {},
    'const self = {step() { return "method"; }}; function step() { debugger; return "nested"; } return step.call(self);',
    'restartFrame', 'resume', {is: 'nested'}],
  ['restarts a method that its frame assigned to the receiver', {},
    'const o = {n: 1}; o.m = function m() { debugger; return this.n + 1; }; return o.m();', 'restartFrame', 'resume', {is: 2}],
  ['keeps a method that its frame assigned to the receiver when applying saved methods', {},
    'const o = {n: 1}; o.m = function m() { debugger; return this.n + 1; }; return o.m();', 'applySavedMethod', 'resume', {is: 2}],
  ['awaits each yielded value after applying an async generator edit', {this: {values: fn(asyncQuantities)}},
    'async function task() { let total = 0; for await (const value of this.values()) total += value; return total; }', 'await',
    doubled(asyncQuantities), 'applySavedMethod', 'await resume', {lookup: {quantity: 3}}, 'await resume', {is: 10}],
  // Language constructs before and after a suspension
  ['captures default and destructured parameters and resumes destructured declarations', {args: [undefined, 4, 5]},
    'function compute({amount = 2} = {}, ...items) { const {value = amount, ...remaining} = {other: 3}; debugger;' +
    ' const [first, ...rest] = items; return value + remaining.other + first + rest[0]; }',
    {exception: undefined, lookup: {amount: 2, value: 2, items: [4, 5]}}, 'resume', {is: 14}],
  ['binds destructured defaults when the interpreter calls a function after suspension',
    {compute: fn('function compute({amount = 2} = {}, ...items) { return amount + items[0]; }')},
    'debugger; return compute(undefined, 4);', 'resume', {is: 6}],
  ['evaluates parameter defaults once during capture', {marker: {visits: 0}},
    'function compute(amount = ++marker.visits) { debugger; return amount; }', {env: {marker: {visits: 1}}},
    'resume', {is: 1, env: {marker: {visits: 1}}}],
  ['preserves the parameter TDZ in interpreted calls', {invalid: fn('function invalid(first = second, second = 2) { return first; }')},
    'debugger; return invalid();', 'resume', {exception: ReferenceError}],
  ['retains destructured bindings in ordinary and iterator loop scopes', {}, 'let total = 0; debugger;' +
    ' for (let [value] = [1]; value < 3; value++) total += value; for (const {value} of [{value: 3}]) { debugger; total += value; }' +
    ' return total;', 'resume', {lookup: {value: 3}}, 'resume', {is: 6}],
  ['continues the remaining for-in iterations of an interpreted frame after a stop in the body', {},
    'const keys = []; for (const value of [0]) {} for (const key in {a: 1, b: 2}) { keys.push(key); if (key === "a") debugger; }' +
    ' for (var name in {c: 3, d: 4}) { keys.push(name); if (name === "c") debugger; } return keys;',
  'resume', {lookup: {name: 'c'}}, 'resume', {is: ['a', 'b', 'c', 'd']}],
  ['retains per-iteration lexical for-in bindings through suspension and closure capture', {}, 'const readers = [];' +
    ' for (const key in {first: 1, second: 2}) { readers.push(() => key); debugger; } return readers.map(read => read()).join(",");',
  {exception: undefined, lookup: {key: 'first'}}, 'resume', {exception: undefined, lookup: {key: 'second'}},
  'resume', {is: 'first,second'}],
  ['lets hoisted function declarations of an interpreted frame read its body let and const bindings', {},
    'const k = 2; let m = 1; function read() { return k + m; } const before = read(); for (const value of [1]) debugger;' +
    ' m = 3; return before + read();', 'resume', {is: 8}],
  ['evaluates typeof of undeclared names after suspension and continues with the following expressions', {},
    'debugger; const log = []; if (typeof undeclaredDebuggerName === "undefined") log.push("guard");' +
    ' return [typeof undeclaredDebuggerName, 2 * 3, log];', 'resume', {is: ['undefined', 6, ['guard']]}],
  ['runs switch cases declaring let and const bindings before and after suspension', {},
    'function pick(value) { switch (value) { case 1: let doubled = value * 2; debugger; return doubled; default: const other = 0;' +
    ' return other; } } const doubled = "outer"; return [pick(2), pick(1), doubled];', {lookup: {doubled: 2}},
  'resume', {is: [0, 2, 'outer']}],
  ['steps into a switch whose cases declare let bindings', {pick: fn('function pick(value) { switch (value) { case 1: let doubled = value * 2;' +
    ' return doubled; } }')}, 'debugger; return pick(1);', 'stepOver', 'stepInto', {fn: 'pick'}, 'resume', {is: 2}],
  ['resumes labeled loops and blocks after a suspension before them', {}, 'let n = 0; debugger; outer: for (let i = 0; i < 3; i++) {' +
    ' for (let j = 0; j < 3; j++) { if (j === 1) continue outer; if (i === 2) break outer; n++; } } block: { n += 10; break block; }' +
    ' return n;', 'resume', {is: 12}],
  // Exceptions after a suspension
  ['leaves the block and loop scopes of a statement that throws into a catch clause or finally block', {},
    'let x = "outer"; debugger; const log = []; try { { let x = "inner"; null.missing; } } catch (error) { log.push(x); }' +
    ' try { for (let x = 0; x < 2; x++) throw new Error("loop"); } catch (error) { log.push(x); }' +
    ' try { for (let x in {a: 1}) throw new Error("keys"); } catch (error) { log.push(x); }' +
    ' try { try { const x = "try"; JSON.parse("{"); } finally { log.push(x); } } catch (error) {} return log;',
  'resume', {is: ['outer', 'outer', 'outer', 'outer']}],
  ['leaves the block scopes inside a try statement when the frame resumed inside them throws', {},
    'let x = "outer"; try { { let x = "inner"; debugger; null.missing; } } catch (error) { return x; } return "none";',
    {lookup: {x: 'inner'}},
    'resume', {is: 'outer'}],
  ['runs a finally block in the scope of its try statement when the resumed catch clause throws', {},
    'const e = "outer", log = []; try { try { throw new Error("first"); } catch (e) { debugger; null.missing; } finally {' +
    ' log.push(e); } } catch (error) { log.push(error instanceof TypeError); } return log;',
  c => expect(c.currentFrame.lookup('e').message).equals('first'),
  'resume', {is: ['outer', true]}],
  ['runs finally blocks before an outer catch clause of the same frame receives the exception', {},
    'debugger; const log = []; try { try { null.missing; } finally { log.push("finally"); } } catch (error) { log.push("catch"); }' +
    ' return log;', 'resume', {is: ['finally', 'catch']}],
  ['lets the return of a finally block replace an exception that an outer catch clause would receive', {},
    'debugger; try { try { throw new Error("a"); } finally { return "finally"; } } catch (error) { return "catch"; } return "none";',
    'resume', {is: 'finally'}],
  ['runs the finally block of a callee before its caller catches the exception', {log: []},
    'function child() { try { null.missing; } finally { log.push("finally"); } } debugger; try { child(); } catch (error) {' +
    ' log.push("catch"); } return log;', 'resume', {is: ['finally', 'catch']}],
  ['keeps an uncaught exception at its throw without running the finally block', {log: []},
    'debugger; try { null.missing; } finally { log.push("finally"); } return log;', 'resume', {exception: TypeError, env: {log: []}}],
  // An Error that leaves a try statement of a rewritten frame stops before its finally block, at the throw.
  ['stops at an exception of a rewritten frame before its finally block and retries the failed call after a repair', {this: {cleanups: 0}},
    'try { return this.convert(3); } finally { this.cleanups++; } return 0;', {exception: TypeError, pc: 'CallExpression', receiver: {cleanups: 0}},
    (c, env) => { env.this.convert = x => x * 2; }, 'resume', {is: 6, receiver: {cleanups: 1}}],
  ['stops again at a throw statement of a rewritten frame inside a try statement with a finally block', {log: []},
    'try { throw new Error("own"); } finally { log.push("finally"); } return 0;', {exception: Error, env: {log: []}}, 'resume',
    {isContinuation: true, exception: Error, env: {log: []}}],
  ['continues the caller of a rewritten frame that an exception stopped with the value that Return supplies, running its finally block', {log: []},
    'function step() { throw new Error("broken"); } let r; try { r = step(); } finally { log.push("finally"); } return "after " + r;',
    {frames: 2, env: {log: []}}, ['returnFrom', 21], 'resume', {is: 'after 21', env: {log: ['finally']}}],
  // A stop in a finally block of rewritten code, or in a function that it calls, while the try statement completes.
  ['returns the value that a try statement returns after a stop in its finally block', {log: []},
    'const f = x => { try { return x * 2; } finally { debugger; log.push("f"); } }; return [f(1), f(2)];',
    'resume', 'resume', {is: [2, 4], env: {log: ['f', 'f']}}],
  ['returns the value that a try statement returns after a stop in a function that its finally block calls', {log: []},
    'const cleanup = () => { debugger; log.push("cleanup"); }; const f = () => { try { return "value"; } finally { cleanup(); } };' +
    ' return f();', 'stepOver', 'resume', {is: 'value', env: {log: ['cleanup']}}],
  ['ends the loop at a break of a try statement after a stop in its finally block', {log: []},
    'for (let i = 0; i < 3; i++) { try { if (i === 1) break; log.push("t" + i); } finally { if (i === 1) debugger; log.push("f" + i); } }' +
    ' return log.length;', 'resume', {is: 3, env: {log: ['t0', 'f0', 'f1']}}],
  ['continues the loop at a labeled continue of a try statement after a stop in its finally block', {log: []},
    'outer: for (let i = 0; i < 2; i++) { for (let j = 0; j < 2; j++) { try { if (j === 0) continue outer; } finally { if (i === 1) debugger;' +
    ' log.push(i + ":" + j); } } } return log;', 'resume', {is: ['0:0', '1:0']}],
  ['throws the exception of a try statement after a stop in its finally block, also one of its catch clause', {},
    'const f = handled => { try { throw new Error("x"); } catch (error) { if (!handled) throw new Error("caught " + error.message); }' +
    ' finally { debugger; } return "handled"; }; const g = () => { try { return f(false); } catch (error) { return error.message; } };' +
    ' return [g(), f(true)];', 'resume', 'resume', {is: ['caught x', 'handled']}],
  ['delivers the exception of a resumed callee to the catch clause of its caller', {},
    'const log = []; function child() { debugger; throw new Error("x"); } try { child(); } catch (error) {' +
    ' log.push("caught " + error.message); } return log;', {fn: 'child'}, 'resume', {is: ['caught x']}],
  ['runs the finally block of an intermediate caller before the exception of a resumed callee reaches an outer catch', {},
    'const log = []; function grandchild() { debugger; null.missing; } function child() { try { grandchild(); } finally {' +
    ' log.push("finally"); } } try { child(); } catch (error) { log.push("caught"); } return log;', {frames: 3},
  'resume', {is: ['finally', 'caught']}],
  ['restarts a caller that a stepped exception reached without throwing that exception again', {args: [{n: 0}]},
    'function task(state) { const log = []; function child() { state.n++; if (state.n === 1) debugger; throw new Error("x" + state.n); }' +
    ' try { child(); } catch (error) { log.push(error.message); } return log; }',
    'stepOver', 'stepOver', {fn: 'task'}, 'restartFrame', 'resume', {is: ['x2']}],
  ['steps from an iterator method that throws into the loop that catches the exception, without repeating later calls',
    {state: {n: 0, f: 0}}, 'const log = []; const iterable = {[Symbol.iterator]() { return {next() {' +
    ' state.n++; if (state.n === 1) debugger; throw new Error("n"); }}; }}; try { for (const v of iterable) log.push(v); }' +
    ' catch (e) { log.push("caught " + e.message); } function f() { state.f++; if (state.f === 1) debugger; return 5; }' +
    ' log.push(f()); return log;', 'stepOver', 'stepOver', {fn: 'task'}, 'resume', {fn: 'f'}, 'resume',
    {is: ['caught n', 5], env: {state: {n: 1, f: 1}}}],
  ['retries a frame whose first statement reads a missing global at the read', {}, 'return missingBinding + 1;',
    {exception: ReferenceError, pc: 'Identifier'}, () => { globalThis.missingBinding = 2; }, 'resume', {is: 3},
    () => { delete globalThis.missingBinding; }],
  ['stops a frame that throws before it records a node at its first statement, which Retry evaluates again', {}, 'return 1n + 1;',
    {exception: TypeError, pc: 'ReturnStatement'}, 'resume', {isContinuation: true, exception: TypeError, pc: 'BinaryExpression'}],
  ['retries an exception in a member read of the first statement after a repair', {args: [{}]},
    'function total(order) { return order.items.length * 2; }', {exception: TypeError, pc: 'MemberExpression'},
    c => { c.currentFrame.lookup('order').items = [1, 2]; }, 'resume', {is: 4}],
  ['steps from a callee that throws into the caller that catches the exception', {},
    'const log = []; function child() { debugger; throw new Error("x"); } try { child(); } catch (error) { log.push(error.message); }' +
    ' return log;', {fn: 'child'}, 'stepOver', {fn: 'child'}, 'stepOver', {fn: 'task', frames: 1, exception: undefined},
  'stepOver', {fn: 'task'},
  'resume', {is: ['x']}],
  ['steps into a setter and completes the assignment with the assigned value', {},
    'debugger; const o = {set v(x) { this.stored = x * 2; }}; const result = (o.v = 5); return [result, o.stored];',
    'stepOver', 'stepOver', 'stepInto', {frames: 2}, 'resume', {is: [5, 10]}],
  ['steps into the getter and the setter of an update expression and completes it with the previous value', {},
    'debugger; const o = {stored: 3, get v() { return this.stored; }, set v(x) { this.stored = x; }}; const before = o.v++;' +
    ' return [before, o.stored];', 'stepOver', 'stepOver', 'stepInto', {frames: 2}, 'stepOut', {frames: 1}, 'stepInto', {frames: 2},
  'resume', {is: [3, 4]}],
  ['steps into a getter and continues the caller with its result', {},
    'debugger; const o = {get v() { return 7; }}; return o.v + 1;', 'stepOver', 'stepOver', 'stepInto', {frames: 2}, 'resume', {is: 8}],
  ['preserves template literals before and after suspension', {},
    'const before = `before ${2 + 1}`; debugger; return `${before}: after ${4}`;',
    {lookup: {before: 'before 3'}}, 'resume', {is: 'before 3: after 4'}],
  ['constructs only the callees of new expressions, also when they nest, after suspension',
    {Outer: fn('function Outer(value) { this.value = value; }'), Inner: fn('function Inner() {}')},
    'debugger; const nested = new Outer(new Inner()), converted = new Outer(String(1));' +
    ' return [nested instanceof Outer, nested.value instanceof Inner, converted instanceof Outer, typeof converted.value];',
    'resume', {is: [true, true, true, 'string']}],
  ['constructs native classes with new.target and keeps an object returned by a constructor after suspension',
    {Point: fn('class Point { constructor(x) { this.x = x; this.target = new.target; } }'),
      Target: fn('function Target() { this.target = new.target; }'), Make: fn('function Make() { this.ignored = true; return {made: true}; }')},
    'debugger; const point = new Point(2); return [point.x, point.target === Point, new Target().target === Target, new Make()];',
    'resume', {is: [2, true, true, {made: true}]}],
  ['steps into the construction of a native class by running its constructor natively',
    {Point: fn('class Point { constructor(x) { this.x = x; } }')}, 'debugger; const point = new Point(2); return point.x;',
    'stepInto', 'stepInto', {exception: undefined}, 'resume', {is: 2}],
  ['preserves spread calls and constructors before and after suspension', {}, 'const values = []; values.push(...[1, 2]); debugger;' +
    ' const set = new Set([...values, ...[3]]); return Math.max(...set) + values.length;',
  {exception: undefined, lookup: {values: [1, 2]}}, 'resume', {is: 5}],
  ['retains expanded one-shot arguments when a callee suspends', {items: new Set([2, 3]).values()},
    'function add(first, second) { debugger; return first + second; } return add(...items);',
    {exception: undefined}, 'resume', {is: 5}, (c, {items}) => expect(items.next().done).equals(true)],
  ['short circuits optional chains, preserves receivers and resumes calls inside chains', {effects: {visits: 0}},
    'function pause() { effects.visits++; debugger; return {amount: 4}; } const receiver = {amount: 2, read() { return this.amount; }};' +
    ' const before = receiver?.read?.() ?? 0; const absent = null?.[effects.visits++]?.(++effects.visits) ?? 3;' +
    ' const amount = ({pause})?.pause()?.amount; debugger; return before + absent + amount + (null?.missing.x ?? 0);',
  {exception: undefined, env: {effects: {visits: 1}}}, 'resume', {exception: undefined, isContinuation: true, lookup: {amount: 4}},
  'resume', {is: 9, env: {effects: {visits: 1}}}],
  ['retains supplied closure bindings and receiver through suspend and resume', {this: {step: '1'}, marker: {count: 0}, factor: 2},
    'var amount = this.step; debugger; marker.count += amount * factor; return marker.count;', {this: true, lookup: {factor: 2}},
    (c, env) => { expect(c.currentFrame.lookup('marker')).equals(env.marker); c.currentFrame.getScope().set('amount', 1); },
    'resume', {is: 2, env: {marker: {count: 2}}}],
  ['records changes to supplied primitive bindings before suspension', {factor: 1}, factorClosure,
    {lookup: {factor: 2}}, 'resume', {is: 2, env: {factor: 2}}, () => expect(factorClosure()).equals(2)],
  // Return runs the finally blocks between the position of its frame and the frame's end; closing the debugger
  // (abandon) runs the pending finally blocks of every frame, innermost first, without stopping.
  ['runs the finally block of a try statement around the stop when Return supplies the value of the frame', {log: []},
    'try { log.push("t"); debugger; log.push("never"); } finally { log.push("f"); } return "after";',
    ['returnFrom', 7], {is: 7, env: {log: ['t', 'f']}}],
  ['lets a finally block that returns replace the value that Return supplies', {}, 'try { debugger; } finally { return "finally"; } return "after";',
    ['returnFrom', 7], {is: 'finally'}],
  ['runs the finally block of an async frame after its await when Return supplies its value', {log: [], later: () => Promise.resolve(1)},
    'async function task() { try { await later(); debugger; log.push("never"); } finally { log.push("f"); } }',
    'await', {lookup: {log: []}}, ['await returnFrom', 5], {is: 5, env: {log: ['f']}}],
  ['abandons the frames above the frame that Return completes, innermost first', {log: []},
    'function inner() { try { debugger; } finally { log.push("inner"); } } function middle() { try { return inner(); } finally {' +
    ' log.push("middle"); } } const r = middle(); return r + 1;', {frames: 3}, (c, env) => { env.result = c.returnFrom(5, {frame: c.frames()[1]}); },
    (c, env) => { expect([env.log, env.result.currentFrame.func.name()]).deep.equals([['inner', 'middle'], 'task']); }],
  ['runs the pending finally blocks of every frame, innermost first, when the debugger abandons the computation', {log: []},
    'function inner() { try { debugger; log.push("never"); } finally { log.push("inner"); } } function middle() { try { inner();' +
    ' log.push("never"); } finally { log.push("middle"); } } try { middle(); log.push("never"); } finally { log.push("outer"); }' +
    ' log.push("never"); return 0;', {frames: 3}, c => c.abandon(), {env: {log: ['inner', 'middle', 'outer']}}],
  ['reports the exception of a finally block of an abandoned computation and runs the finally blocks around it', {log: []},
    'function inner() { try { debugger; } finally { log.push("inner"); null.cleanup(); log.push("never"); } } try { try { inner(); }' +
    ' finally { log.push("middle"); } } catch (e) { log.push("never"); } finally { log.push("outer"); } return 0;',
    (c, env) => { c.abandon(error => env.log.push(error.constructor.name)); }, {env: {log: ['inner', 'TypeError', 'middle', 'outer']}}],
  ['completes the finally block that holds the stop and runs past a stop in a finally block of an abandoned computation', {log: []},
    'try { log.push("t"); } finally { debugger; log.push("f"); try { debugger; } finally { debugger; log.push("g"); } } return 0;',
    (c, env) => {
      const warn = console.warn, warnings = [];
      console.warn = (...args) => warnings.push(args);
      try { c.abandon(); } finally { console.warn = warn; }
      expect([env.log, warnings.length]).deep.equals([['t', 'f', 'g'], 1]);
    }],
  ['runs the finally blocks around an exception stop of a rewritten frame when the debugger abandons the computation', {log: []},
    'function step() { try { null.boom(); } finally { log.push("step"); } } try { return step(); } finally { log.push("task"); } return 0;',
    {exception: TypeError, env: {log: []}}, c => c.abandon(), {env: {log: ['step', 'task']}}],
  ['runs nothing when the debugger abandons a computation without pending finally blocks', closing(),
    'for (const value of source) { debugger; } return source.closes;', c => c.abandon(), {env: {source: {closes: 0}}}],
  ['runs the pending finally blocks of a restored computation when its debugger abandons it', {log: []},
    'try { debugger; } finally { log.push("f"); } return 0;', 'restore', (c, env) => {
      c.abandon();
      expect([c.currentFrame.lookup('log'), env.log]).deep.equals([['f'], []]);
    }],
  // Saved continuations
  ['restores an array iteration without repeating reads or completed iterations', {this: {log: []}},
    'for (let value of [1, 2, 3]) { this.log.push(value); if (value === 2) debugger; } return this.log;',
    'restore', 'resume', {is: [1, 2, 3]}],
  ['restores both frames and a pending caller result without repeating the child', {},
    'let value = 2; function child() { value++; debugger; return value; } return child() + 1;', 'restore', {frames: 2}, 'resume', {is: 4}]
];

/** Generators start through `run`; a request [method, argument, value, done] expects that result (awaited for async generators),
 *  [method, argument, Error] a throw with its message; an object checks bindings; 'restore' saves and loads the generator. */
const generators = [
  ['creates generators lazily and sends values back into yield', {effects: []},
    'function* values() { effects.push("start"); const sent = yield 2; return sent + 3; }', {effects: []},
    ['next', 99, 2, false], ['next', 4, 7, true], ['next', undefined, undefined, true], {effects: ['start']}],
  ['handles throw and return, including yielding during finally', {},
    'function* values() { try { yield 1; } catch (error) { yield error.message; } finally { yield "cleanup"; } return 9; }',
    ['next', undefined, 1, false], ['throw', new Error('repair'), 'repair', false], ['return', 7, 'cleanup', false],
    ['next', undefined, 7, true], ['throw', new Error('closed'), new Error('closed')]],
  ['delegates yield star and preserves its completion value', {},
    'function* values() { function* child() { const value = yield 2; return value + 1; } return yield* child(); }',
    ['next', undefined, 2, false], ['next', 4, 5, true]],
  ['retains intermediate expression values and loop bindings across yields', {effects: []},
    'function* values() { for (let i = 0; i < 2; i++) { const value = effects.push(i) + (yield i); yield value; } }',
    ['next', undefined, 0, false], ['next', 10, 11, false], ['next', undefined, 1, false], ['next', 10, 12, false],
    ['next', undefined, undefined, true], {effects: [0, 1]}],
  ['queues async generator requests and awaits yielded values', {},
    'async function* values() { yield Promise.resolve(2); yield await Promise.resolve(3); return 4; }',
    async iterator => expect(await Promise.all([iterator.next(), iterator.next(), iterator.next()]))
      .deep.equals([{value: 2, done: false}, {value: 3, done: false}, {value: 4, done: true}])],
  ['forwards delegated throw and return operations to the child generator', {}, 'function* values() { function* child() {' +
    ' try { yield 1; } catch (error) { yield error.message; } finally { yield 3; } } return yield* child(); }',
  ['next', undefined, 1, false], ['throw', new Error('caught'), 'caught', false], ['return', 7, 3, false], ['next', undefined, 7, true]],
  ['closes on uncaught errors', {}, 'function* values() { yield 1; throw new Error("closed"); }', ['next', undefined, 1, false],
    ['next', undefined, new Error('closed')], ['next', undefined, undefined, true]],
  ['returns from delegates without a return method', {}, 'function* values() { yield* [1, 2]; }', ['next', undefined, 1, false],
    ['return', 7, 7, true]],
  ['awaits delegated async yields and catches rejected yielded promises', {}, 'async function* values() {' +
    ' try { yield Promise.reject(new Error("failed")); } catch (error) { yield error.message; } return yield* [Promise.resolve(2), 3]; }',
  ['next', undefined, 'failed', false], ['next', undefined, 2, false], ['next', undefined, 3, false], ['next', undefined, undefined, true]],
  ['restores a yielded generator and resumes its retained frame', {},
    'function* values() { let value = 2; yield value; value += 3; return value; }',
    ['next', undefined, 2, false], 'restore', ['next', undefined, 5, true]],
  ['restores a pending return after a yield in finally', {}, 'function* values() { try { yield 1; } finally { yield 2; } }',
    ['next', undefined, 1, false], ['return', 7, 2, false], 'restore', ['next', undefined, 7, true]]
];

describe('suspended computations', function () {
  for (const [title, ...scenario] of scenarios) it(title, () => play(...scenario));

  for (const [title, env, source, ...requests] of generators) {
    it(title, async () => {
      let iterator = run(fn(source), null, [], env).returnValue;
      for (const request of requests) {
        if (request === 'restore') iterator = restore(iterator);
        else if (typeof request === 'function') await request(iterator);
        else if (!Array.isArray(request)) for (const name in request) expect(env[name]).deep.equals(request[name]);
        else if (request[2] instanceof Error) expect(() => iterator[request[0]](request[1])).to.throw(request[2].message);
        else {
          const result = iterator[request[0]](request[1]);
          expect(source.startsWith('async') ? await result : result).deep.equals({value: request[2], done: request[3]});
        }
      }
    });
  }

  it('enables debug support without the Path global and without calling its interceptable accessors', () => {
    const {get, set} = Path.prototype, lang = globalThis.lively?.lang, path = lang?.Path, forEach = Array.prototype.forEach;
    Path.prototype.get = Path.prototype.set = () => { throw new Error('Debugger bookkeeping must not call intercepted helpers'); };
    // In Node, lively.lang is a module namespace whose Path cannot be deleted; in a world it may be absent.
    const removed = lang ? Reflect.deleteProperty(lang, 'Path') : false;
    try {
      enableDebugSupport();
      expect(Array.prototype.forEach).not.equals(forEach);
      disableDebugSupport();
      expect(Array.prototype.forEach).equals(forEach);
    } finally { disableDebugSupport(); Object.assign(Path.prototype, {get, set}); if (removed) lang.Path = path; }
  });

  it('reuses array helpers and restores prototype methods installed between captures', () => {
    const original = Array.prototype.forEach, installed = function (callback) { return original.call(this, callback); };
    const capture = () => { enableDebugSupport(); const rewritten = Array.prototype.forEach; disableDebugSupport(); return rewritten; };
    const rewritten = capture();
    try {
      Array.prototype.forEach = installed;
      expect([capture(), Array.prototype.forEach]).ordered.members([rewritten, installed]);
    } finally { disableDebugSupport(); Array.prototype.forEach = original; }
  });

  it('compiles an Array replacement that reaches its helpers through the recorder name of a bundle chunk', () => {
    const spec = debugReplacements.Array.forEach, source = spec.dbg;
    // A freezer bundle names the recorder __varRecorder__, with a $1 suffix for the second module of a chunk.
    spec.dbg = fn(String(source).replaceAll('__lvVarRecorder.', '__varRecorder__$1.'));
    expect(String(spec.dbg)).contains('__varRecorder__$1.arrayObject(this)');
    delete spec.astRegistry;
    enableDebugSupport();
    try {
      const values = [];
      [1, 2].forEach(value => values.push(value));
      expect([values, Array.prototype.forEach]).deep.equals([[1, 2], spec.rewritten]);
    } finally { disableDebugSupport(); spec.dbg = source; delete spec.astRegistry; }
  });

  it('steps over every iteration of lexical and var for-in loops over a member expression', () => {
    let c = run(fn('const source = {keys: {a: 1, b: 2}}; debugger; const keys = []; for (const key in source.keys) keys.push(key);' +
      ' for (var name in source.keys) keys.push(name); return keys;'));
    for (let steps = 0; c?.isContinuation && steps < 40; steps++) c = c.stepOver();
    expect(c).deep.equals(['a', 'b', 'a', 'b']);
  });

  it('steps over and into switch statements to the case that matches, also inside loops', () => {
    // The loops come last: a step that misses the case of its pc resumes them without end, synchronously.
    for (const source of [
      'let r; debugger; switch (2) { case 1: r = 1; break; case 2: r = 2; } return r;',
      'let r = 0; debugger; switch (3) { case 1: r = 1; break; case 2: r = 2; break; default: r = 9; } return r;',
      'const r = []; debugger; switch (7) { default: r.push("d"); case 1: r.push(1); break; case 2: r.push(2); } return r;',
      'const r = []; const two = () => { r.push("t"); return 2; }; debugger; switch (2) { case 1: r.push(1); break; case two(): r.push(2); } return r;',
      'const r = []; debugger; switch ("b") { case "a": { let x = 1; r.push(x); break; } case "b": { let x = 2; r.push(x); } case "c": r.push(3); } return r;',
      'let r = 0; for (const k of ["x", "y"]) { debugger; switch (k) { case "x": r += 1; break; case "y": r += 10; } } return r;',
      'const r = []; for (let i = 0; i < 2; i++) { debugger; switch (i) { case 0: r.push("a"); break; default: r.push("b"); } } return r;',
      'let n = 0; debugger; while (n < 3) { switch (n) { case 0: n += 1; break; default: n += 1; } } return n;'
    ]) {
      for (const action of ['stepOver', 'stepInto']) {
        let c = run(fn(source));
        for (let steps = 0; c?.isContinuation && !c.exception && steps < 80; steps++) c = c[action]();
        expect(c?.isContinuation ? 'stopped: ' + c.exception : c, action + ' ' + source).deep.equals(fn(source)());
      }
    }
  });

  it('matches the cases of a switch on a loop variable after stops and steps in its case tests', () => {
    for (const source of [
      'const r = [], stop = v => { debugger; return v; }; for (let x = 0; x < 3; x++) { switch (x) { case stop(0): r.push("zero"); break;' +
        ' case stop(1): r.push("one"); break; default: r.push("other"); } } return r;',
      'const r = [], o = {}, stop = v => { debugger; return v; }; for (let i = 0; i < 3; i++) { o.k = "abc"[i]; switch (o.k) {' +
        ' case stop("a"): r.push(1); break; case stop("b"): r.push(2); break; default: r.push(3); } } return r;'
    ]) {
      for (const action of ['resume', 'stepOver', 'stepInto']) {
        let c = run(fn(source));
        for (let steps = 0; c?.isContinuation && !c.exception && steps < 200; steps++) c = c[action]();
        expect(c?.isContinuation ? 'stopped: ' + c.exception : c, action + ' ' + source).deep.equals(fn(source)());
      }
    }
  });

  it('saves and restores stops in Array callbacks, also again after each step and Proceed', () => {
    for (const source of ['return [1, 2].map(x => { debugger; return x * 10; });',
      'let t = 0; [1, 2].forEach(x => { debugger; t += x; }); return t;',
      'return [1, 2, 3].filter(x => { debugger; return x > 1; });',
      'return [1, 2, 3].reduce((sum, x) => { debugger; return sum + x; }, 0);',
      'return [3, 1, 2].sort((a, b) => { debugger; return a - b; });']) {
      let c = run(fn(source));
      for (let actions = 0; c?.isContinuation && !c.exception && actions < 40; actions++) c = restore(c)[actions % 2 ? 'resume' : 'stepOver']();
      expect(c?.isContinuation ? 'stopped: ' + c.exception : c, source).deep.equals(fn(source)());
    }
  });

  it('steps over a for-of loop over a generator without stopping in the generator', () => {
    let c = run(fn('function* values() { yield 1; yield 2; } debugger; const out = []; for (const v of values()) out.push(v); return out;'));
    const stops = [];
    for (let steps = 0; c?.isContinuation && steps < 40; steps++) { stops.push(c.currentFrame.func.name()); c = c.stepOver(); }
    expect([c, [...new Set(stops)]]).deep.equals([[1, 2], ['task']]);
  });

  it('runs every later run of an inner for-of loop after a stop, steps or a save in an earlier run of it', () => {
    for (const source of [
      'const out = []; for (const a of [1, 2, 3]) for (const b of [1, 2, 3]) { if (a === 2 && b === 3) debugger; out.push(a * 10 + b); } return out;',
      'const out = []; for (let a = 1; a <= 2; a++) { for (const b of [1, 2]) { if (a === 1 && b === 2) debugger; out.push(a * 10 + b); }' +
        ' out.push("end " + a); } return out;',
      'const out = [], kids = n => { if (n === 2) debugger; return [n, n * 10]; }; for (const a of [1, 2, 3]) for (const k of kids(a)) out.push(k);' +
        ' return out;',
      'const out = [], items = r => [{get v() { if (r === 1) throw new Error("head"); return r; }}]; for (const r of [1, 2]) {' +
        ' try { for (const {v} of items(r)) out.push(v); } catch (error) { out.push(error.message); } if (r === 1) debugger; } return out;'
    ]) {
      for (const action of ['resume', 'stepOver', 'stepInto', 'restore']) {
        let c = run(fn(source));
        for (let steps = 0; c?.isContinuation && !c.exception && steps < 200; steps++) c = action === 'restore' ? restore(c).resume() : c[action]();
        expect(c?.isContinuation ? 'stopped: ' + c.exception : c, action + ' ' + source).deep.equals(fn(source)());
      }
    }
  });

  it('delegates anew in a later run of a yield* whose earlier delegation an exception ended', () => {
    for (const handler of ['yield "caught";', 'debugger; yield "caught";']) {
      const source = 'function task() { function* inner(r) { if (r === 1) throw new Error("x"); yield r; } function* values() {' +
        ` for (const r of [1, 2]) { try { yield* inner(r); } catch (e) { ${handler} } } } const out = []; for (const v of values()) out.push(v);` +
        ' const it = values(); for (let step = it.next(); !step.done; step = it.next()) out.push(step.value); return out; }';
      let c = run(fn(source));
      for (let stops = 0; c?.isContinuation && !c.exception && stops < 10; stops++) c = c.resume();
      expect(c?.isContinuation ? 'stopped: ' + c.exception : c.returnValue ?? c, source).deep.equals(fn(source)());
    }
  });

  it('iterates the awaited iterable of an inner for-of loop in every iteration of an outer for-of loop', async () => {
    const source = 'async function task() { const out = []; for (const id of ["x", "y", "z"]) for (const item of await Promise.resolve([id + "a", id + "b"]))' +
      ' out.push(item); return out; }';
    expect(await (await run(fn(source))).returnValue).deep.equals(await fn(source)());
  });

  it('steps into the next method of a for-of iterator and continues the loop with its results', () => {
    let c = run(fn('const source = {[Symbol.iterator]() { let i = 0; return {next() { i++; return {value: i, done: i > 2}; }}; }};' +
      ' debugger; const out = []; for (const v of source) out.push(v); return out;'));
    const stops = [];
    for (let steps = 0; c?.isContinuation && steps < 60; steps++) { stops.push(c.frames().length); c = c.stepInto(); }
    expect([c, stops.includes(2)]).deep.equals([[1, 2], true]);
  });

  it('remaps for-of iterator keys and continues with the third element after a saved edit', () => {
    const source = 'function* values() { for (const item of [1, 2, 3]) { debugger; yield item; } }', receiver = {values: fn(source)};
    const task = fn('let total = 0; for (const value of this.values()) total += value; return total;');
    const stopped = run(task, null, [], {this: receiver}).resume();
    expect(stopped.currentFrame.lookup('item')).equals(2, 'Stop in the second iteration');
    const frame = stopped.currentFrame, oldLoop = forOfLoop(frame.getOriginalAst()), prefixes = ['__yieldValue_', '__delegate_', '__forInKeys_'];
    const iterator = frame.alreadyComputed['__forOf_' + oldLoop.astIndex];
    expect(!!iterator).equals(true, 'Retain the iterator before the edit');
    // A future nested function expression shifts traversal indices without changing any executed statement.
    receiver.values = fn(source.replace('yield item;', 'yield item; (function future() { return 99; });'));
    for (const prefix of prefixes) frame.alreadyComputed[prefix + oldLoop.astIndex] = {prefix};
    const updated = stopped.applySavedMethod(), newFrame = updated.currentFrame, newLoop = forOfLoop(newFrame.getOriginalAst());
    expect(newLoop.astIndex).not.equals(oldLoop.astIndex, 'The edit shifts the loop astIndex');
    expect(newFrame.alreadyComputed['__forOf_' + newLoop.astIndex]).equals(iterator, 'Iterator state follows the new loop index');
    for (const prefix of prefixes) {
      expect(newFrame.alreadyComputed[prefix + newLoop.astIndex]?.prefix).equals(prefix, `${prefix} state follows the new index`);
      delete newFrame.alreadyComputed[prefix + newLoop.astIndex];
    }
    const third = updated.resume();
    expect(third.currentFrame.lookup('item')).equals(3, 'next() continues with the third element');
    expect(third.resume()).equals(6, 'No iteration restarts or repeats');
  });

  it('restores an async generator after a settled await without saving native promises in any frame cache', async () => {
    const stopped = await run(fn('async function task() { async function* values() { for (const quantity of [2, 3]) {' +
      ' await Promise.resolve(); debugger; yield quantity * 2; } } let total = 0; for await (const value of values()) total += value;' +
      ' return total; }'));
    expect(stopped.frames().length).at.least(2, 'Exercise the settled generator and its caller');
    for (const frame of stopped.frames()) {
      const fields = {};
      frame.__additionally_serialize__({}, null, null, (key, value) => { fields[key] = value; });
      expect(Object.values(fields.alreadyComputed).some(value => typeof value?.then === 'function')).equals(false, frame.func.name());
    }
    const second = await restore(stopped).resume();
    expect(second.exception).equals(undefined, 'Deserialization errors fail this case');
    expect(second.currentFrame.lookup('quantity')).equals(3);
    expect(await second.resume()).equals(10);
  });
});

/** The JSON of the value that `task` returns, or the name of the error it throws, `async` awaiting the result. */
async function outcomeOf (task) {
  try {
    let value = task();
    if (value?.isContinuation === false) value = value.returnValue;
    for (let resumes = 0; value?.isContinuation && !value.exception && resumes < 20; resumes++) value = await value.resume();
    if (value?.isContinuation) return value.exception ? 'throws ' + value.exception.name : 'suspended';
    return JSON.stringify(value === undefined ? '<undefined>' : value);
  } catch (error) { return 'throws ' + error.name + ': ' + error.message; }
}

/** Function bodies whose result is the same natively, rewritten, interpreted (a for-of makes the frame interpreted) and resumed. */
const semantics = {
  'operators applied to function expressions': 'return [typeof function () {}, typeof (() => 1), typeof (async () => 1),' +
    ' void (() => 1), !(() => 1), (() => 1) ? 2 : 3, (0, () => 4)(), (function () { return 5; }) instanceof Function];',
  'assignments to computed members, evaluating object and key once and before the value': 'const log = [], o = {a: 1};' +
    ' const target = () => (log.push("target"), o), key = () => (log.push("key"), "a");' +
    ' target()[key()] += 1; target()[key()]++; target()[key()] = (log.push("value"), o.a * 2); return [o.a, log];',
  'updates of BigInts, strings and objects with valueOf': 'let big = 10n, text = "5", box = {valueOf() { return 4; }};' +
    ' big++; const previous = text--; const old = box++; return [String(big), text, previous, box, old];',
  'decrements of members, also of this, of array lengths, of computed keys and of BigInts': 'const o = {n: 5, 1: 5, big: 3n};' +
    ' o.n--; --o.n; o[1]--; o.big--; const a = [1, 2, 3]; a.length--; const counter = {count: 4, down() { this.count--; return --this.count; }};' +
    ' const old = o.n--; return [o.n, o[1], String(o.big), a, counter.down(), counter.count, old];',
  'the source of closures, as written': 'const f = v => v * 2, g = function named(x) { return x + 1; };' +
    ' const h = items => { for (const item of items) return item; }; return [String(f), `${g}`, g.toString(), String(h)];',
  'the source of methods and accessors of object literals, which starts at their key': 'const k = "c";' +
    ' const o = {m(a) { return a; }, *g() {}, get x() { return 1; }, set x(v) {}, async am() {}, [k]() { return 2; }};' +
    ' const d = Object.getOwnPropertyDescriptor(o, "x"); return [String(o.m), String(o.g), String(d.get), String(d.set), String(o.am),' +
    ' String(o.c)];',
  'names, lengths, prototypes and constructors of functions': 'const f = function () {}, g = () => {}; let h; h = function () {};' +
    ' let l = null; l ??= () => {}; const o = {}; o.m = () => {}; const k = (cb = () => {}) => cb.name; const [d = () => {}] = [];' +
    ' const {e = () => {}} = {}; function P(x) { this.x = x; } const p = new P(1); function Q() { this.q = 1; return 2; }' +
    ' function r(a, b = 1, ...c) {} const s = (x, y) => x; return [f.name, g.name, h.name, l.name, o.m.name, k(), d.name, e.name,' +
    ' P.prototype.constructor === P, p.constructor === P, Object.keys(p), Object.keys(new Q()), {...new P(2)}, r.length, s.length,' +
    ' "prototype" in s];',
  'delete expressions of optional chains, which delete the last member unless the chain short-circuits':
    'const o = {a: {b: 1, c: 2, d: {e: 3}}}, frozen = Object.freeze({x: {y: 1}}); const r = [delete o?.a.b, delete o.a?.c, delete o.missing?.x,' +
    ' delete o?.a.d.e, delete o.a?.["d"], delete frozen?.x]; return [r, o];',
  // Calls that succeed after six failures bound the while and for loops.
  'errors of native calls that try statements of the frame catch, in loops and before finally blocks':
    'const out = []; let count = 0, n = 0, calls = 0, decodes = 0;' +
    ' for (const x of ["1", "{", "2"]) { count++; try { out.push(JSON.parse(x)); } catch (e) { out.push("bad"); } out.push("after"); }' +
    ' while (n < 3) { n++; try { JSON.parse(++calls > 6 ? "null" : "{"); } catch (e) {} }' +
    ' for (let i = 0; i < 2; i++) { out.push("try " + i); try { try { decodeURIComponent(++decodes > 6 ? "a" : "%"); }' +
    ' finally { out.push("finally " + i); } } catch {} } return [out, count, n, calls, decodes];',
  'calls of members at the end of optional chains in parentheses, which receive the object of the member':
    'const o = {f() { return this === o; }, n: null, a: {g() { return this === o.a; }}}, s = {f() { debugger; return this === s; }};' +
    ' const out = [(o?.f)(), o?.f(), (o.f)(), o?.["f"](), (o?.["f"])(), (o?.a.g)(), (o.a?.g)(), (s?.f)()]; try { out.push((o.n?.f)()); }' +
    ' catch (e) { out.push(e.name); } const u = undefined, strict = function () { "use strict"; return this; };' +
    ' return [out, (u?.f)?.(), strict?.(), (0, strict)?.()];',
  'optional calls of members at the end of optional chains in parentheses, and calls of them that start a chain':
    'const o = {n: 4, f() { return this.n; }, g() { return {x: {y: this === o}}; }}, u = undefined; let k = 0;' +
    ' const key = () => (k++, "f"); return [(o?.f)?.(), (o?.[key()])?.(), (u?.f)?.(), (o?.missing)?.(), (o?.g)().x?.y, (o.g)()?.x.y, k];',
  'thrown null and undefined, which catch clauses receive as they are': 'const out = []; try { throw null; } catch (e) { out.push(e === null); }' +
    ' try { throw undefined; } catch (e) { out.push(e === undefined); } return out;',
  'catch clauses that continue, break and throw, also in loops with lexical declarations, and the variables after them at a stop':
    'let n = 0, e = "outer"; const keys = []; for (let i = 0; i < 3; i++) { try { if (i === 1) throw "skip"; n++; } catch (e) { continue; } }' +
    ' while (true) { try { throw "inner"; } catch (e) { break; } } try { try { throw "inner"; } catch (e) { throw "again"; } } catch (x) {}' +
    ' for (const k in {a: 1, b: 2}) { try { if (k === "a") throw 1; keys.push(k); } catch (e) { continue; } }' +
    ' for (let i = 0; i < 2; i++) { let v = i * 2; try { throw v; } catch (e) { if (e === 0) continue; keys.push(e + v); } }' +
    ' debugger; const read = () => e; return [n, keys, e, read()];',
  'closures created in catch clauses, which keep the error of their entry': 'const fs = [];' +
    ' try { throw 1; } catch (e) { fs.push(() => e); } try { throw 2; } catch (e) { fs.push(() => e); }' +
    ' try { throw 3; } catch (b) { fs.push(() => b); } for (let i = 0; i < 2; i++) { try { throw new Error("e" + i); }' +
    ' catch (err) { fs.push(() => err.message); } } return fs.map(f => f());',
  'nested catch clauses, loops in catch clauses and closures of blocks and catch clauses that stop': 'const out = [];' +
    ' try { throw 1; } catch (a) { try { throw 2; } catch (b) { out.push([a, b]); } for (const k in {x: 1}) out.push(k + a); }' +
    ' let f; try { throw 3; } catch (e) { let k = e + 1; f = x => { debugger; return [e, k, x]; }; } out.push(f(0));' +
    ' try { throw 4; } catch (e) { const set = x => { debugger; e = 5 + x; return e; }; out.push(set(0), e); }' +
    ' { let k = 6; const g = x => { debugger; k += 1 + x; return k; }; out.push(g(0), k); } return out;',
  'thrown objects with an error property, which catch clauses receive as they are': 'const out = [];' +
    ' try { throw {error: "x"}; } catch (e) { out.push(e.error); } function fail() { throw {error: "y"}; }' +
    ' try { fail(); } catch (e) { out.push(e.error); } try { [1].forEach(() => { throw {error: "z"}; }); } catch (e) { out.push(e.error); }' +
    ' return out;',
  'computed member keys, which convert once for each access': 'let n = 0; const k = {toString() { n++; return "a"; }}, o = {a: 1};' +
    ' const v = o[k]; o[k] = 2; return [v, o.a, n];',
  'proxies, whose traps run for reads and assignments of native accessors and for calls': 'const seen = [];' +
    ' const map = new Proxy(new Map([[1, 2]]), {get(t, k) { return k === "size" ? 42 : Reflect.get(t, k); }});' +
    ' const object = new Proxy({}, {set(t, k, v) { seen.push(String(k)); return true; }}); object.__proto__ = null;' +
    ' const callable = new Proxy(function () { return 1; }, {apply() { return 2; }}); return [map.size, seen, callable()];',
  'new.target in arrows, the receivers of sloppy functions and the names of function expressions':
    'function C() { const read = () => new.target === C; this.r = read(); } function f() { return this; }' +
    ' const fact = function self(n) { return n ? n * self(n - 1) : 1; };' +
    ' return [new C().r, (() => typeof new.target)(), typeof f.call(5), f.call(null) === globalThis,' +
    ' (function () { "use strict"; return this; }).call(5), fact(5)];',
  'functions with a use strict directive: receivers, undeclared names, read-only and non-configurable properties, arguments':
    'const T = x => x === undefined ? "u" : x === globalThis ? "G" : typeof x; function g() { "use strict"; return T(this); }' +
    ' const h = function () { "use strict"; const arrow = () => T(this); return arrow(); };' +
    ' function undeclared() { "use strict"; try { undeclaredStrictName = 1; return "assigned"; } catch (e) { return e.name; } }' +
    ' function frozen() { "use strict"; const o = Object.freeze({a: 1}), out = []; try { o.a = 2; out.push("silent"); }' +
    ' catch (e) { out.push(e.name); } try { delete o.a; out.push("silent"); } catch (e) { out.push(e.name); } return out; }' +
    ' function args(a) { "use strict"; arguments[0] = 9; return [a, arguments[0]]; } function defaults(a, b = 2) { arguments[0] = 9;' +
    ' return [a, arguments[0]]; } const sloppy = function () { return T(this); }; const outcome = [g(), g.call(5), g.call(null), h(),' +
    ' h.call(1), undeclared(), typeof globalThis.undeclaredStrictName, frozen(), args(1), defaults(1), sloppy(), sloppy.call(5)];' +
    ' delete globalThis.undeclaredStrictName; return outcome;',
  'arrow functions with a directive prologue, also with a stop': 'const strict = () => { "use strict"; return typeof this; };' +
    ' const other = x => { "ngInject"; "use strict"; return x * 2; }; const stops = () => { "use strict"; debugger; return 3; };' +
    ' const args = function () { return (() => { "use strict"; return arguments.length; })(); }; return [strict(), other(2), stops(), args(1, 2)];',
  'directives written with escapes, which are no use strict directive': 'const escaped = function () { "use\\x20strict"; return this; };' +
    ' const plain = function () { "use strict"; return this; }; const unicode = function () { "use\\u0020strict"; debugger; return this; };' +
    ' return [escaped() === globalThis, plain() === undefined, unicode() === globalThis];',
  'closures in parameter default values, which share the parameters with the body, also at a stop':
    'function f(a, g = () => a) { a = 2; return g(); } function inc(a, step = () => a++) { step(); return a; }' +
    ' const arrow = (a, g = () => a) => { a = 5; return g(); }; function pattern({a}, g = () => a, set = v => { a = v; }) { set(7);' +
    ' return [a, g()]; } function stops(a, g = () => a) { a = 3; debugger; return [g(), a]; } return [f(1), inc(1), arrow(1),' +
    ' pattern({a: 1}), stops(1)];',
  'closures in parameter default values, which see neither the var, function nor lexical declarations of the body, also at a stop':
    'let x = "outer"; function f(a, g = () => a) { var a = 7; return [a, g()]; } function set(a, s = v => { a = v; }) { var a; s(9);' +
    ' return a; } const h = function (g = () => x) { var x = "body"; return g(); }; function fd(a, g = () => typeof a) { function a() {}' +
    ' return [typeof a, g()]; } function lexical(g = () => typeof y) { let y = 1; return g(); } function plain(a = 1) { var a; return a; }' +
    ' function stops(a, g = () => a) { var a = 7; debugger; a++; return [a, g()]; } return [f(1), set(1), h(), fd(1), lexical(), plain(), stops(1)];',
  'parameter default values and computed parameter keys that call functions that stop, which run past their stops':
    'const log = []; function helper(v) { log.push("helper " + v); debugger; return v; }' +
    ' function f(p = helper("p"), {[helper("k")]: q = helper("q")} = {}) { log.push("body " + p + q); return "f:" + p + q; }' +
    ' const g = (p = helper("arrow")) => "g:" + p; return [f(), g(), log];',
  'array destructurings of assignments, nested patterns and defaults of native generators that call a function that stops':
    'const log = []; function stopper(v) { log.push(v); debugger; return v; } function* gen(n) { yield stopper(n); yield stopper(n + 1); }' +
    ' let a, b, c, d, e, f; const assigned = [a, b] = gen(1); const [[c1, c2]] = [gen(3)]; [[c, d] = gen(5)] = [];' +
    ' ({x: [e, f]} = {x: gen(7)}); const {y: [g] = gen(9)} = {};' +
    ' return [a, b, typeof assigned.next, c1, c2, c, d, e, f, g, log];',
  'destructurings with array patterns nested in array and object patterns: values, receivers of getters, rests and traps':
    'let a, b, c, d, rest; const arr = [1, 2], o = {p: [3]}; const x = [a, b] = arr, y = ({p: [c]} = o);' +
    ' const src = {k: 4, get g() { return [this.k, this === src]; }}; const {g: [k, self]} = src; ({x: [d], ...rest} = {x: [5], z: 6});' +
    ' const log = [], proxy = new Proxy({x: [7, 8]}, {get(t, key, r) { log.push(String(key)); return Reflect.get(t, key, r); }});' +
    ' const {x: [p1, p2]} = proxy; const it = {[Symbol.iterator]() { return {i: 0, next() { log.push("next"); return {done: this.i > 2,' +
    ' value: this.i++}; }, return() { log.push("return"); return {}; }}; }}; const [[i1, i2]] = [it];' +
    ' return [x === arr, y === o, a, b, c, k, self, d, rest, p1, p2, i1, i2, log];',
  'array patterns in the read-only properties of frozen objects and catch parameters, and the arguments of iterator methods':
    'const {a: [x]} = Object.freeze({a: [1]}); let y; ({a: [y]} = Object.freeze({a: [2]})); const o = {};' +
    ' Object.defineProperty(o, "a", {value: [3], enumerable: true}); const {a: [z], ...rest} = o; let c;' +
    ' try { throw Object.freeze({codes: [4]}); } catch ({codes: [first]}) { c = first; } const log = [];' +
    ' const it = {[Symbol.iterator]() { return {next(...args) { log.push("next " + args.length); return {done: false, value: 5}; },' +
    ' return(...args) { log.push("return " + args.length); return {}; }}; }}; const [w] = it, {p: [v]} = {p: it};' +
    ' return [x, y, z, rest, c, w, v, log];',
  'array destructurings that close their iterator, keeping their own exception, and leave an iterator open whose next throws':
    'const log = [], out = [];' +
    ' const make = (next, close) => ({[Symbol.iterator]() { return {next, return: close}; }});' +
    ' try { const [a = (() => { throw "body"; })()] = make(() => ({done: false}), () => { log.push("return"); throw "ret"; }); }' +
    ' catch (e) { out.push(e); } try { const [b] = make(() => ({done: false, value: 1}), () => 1); out.push(b); } catch (e) { out.push(e.name); }' +
    ' try { const [c] = make(() => { throw "next"; }, () => { log.push("closed"); return {}; }); } catch (e) { out.push(e); }' +
    ' try { const [d] = make(() => 5, () => { log.push("closed again"); return {}; }); } catch (e) { out.push(e.name); }' +
    ' let x; try { [x] = make(() => ({done: false, value: 2}), () => null); } catch (e) { out.push(e.name, x); } return [out, log];',
  'members of objects without prototype': 'const map = Object.create(null); map.x = 1; map.x += 2; map["y"] = map.x ** 2;' +
    ' let power = 2; power **= 3; return [map.x, map.y, power];',
  'logical assignments, which assign only when their current value requires it': 'let a = null, b = 0, c = 1, calls = 0;' +
    ' const value = () => ++calls * 10, o = {x: null, y: 2}; a ??= value(); b ||= value(); c &&= value(); o.x ??= value();' +
    ' o["y"] ||= value(); o.z &&= value(); let d = 1; d ??= value(); return [a, b, c, o, d, calls];',
  'catch clauses without binding and with destructuring patterns': 'const out = [], message = "outer";' +
    ' try { null.x; } catch { out.push("plain"); } try { throw {message: "m", code: 2, extra: 3}; }' +
    ' catch ({message, code = 0, missing = code + 1, ...rest}) { out.push(message, code, missing, rest); }' +
    ' try { throw [1, 2]; } catch ([first, , third = 3]) { out.push(first, third); } return [out, message];',
  'tagged templates, whose template object is the same at every evaluation of its site': 'const seen = [], results = [];' +
    ' const tag = (strings, ...values) => (seen.push(strings), strings.raw.join("|") + values.join(","));' +
    ' for (let i = 0; i < 2; i++) { if (i === 1) debugger; results.push(tag`a${i}\\n${i + 1}c`); }' +
    ' const o = {n: 3, tag(strings, value) { return this.n + strings[0] + value; }};' +
    ' return [results, seen[0] === seen[1], Object.isFrozen(seen[0]), seen[0].length, o.tag`x${4}`, String.raw`\\t${5}`];',
  'destructuring assignments, regular expression literals and delete expressions': 'let a = 1, b = 2; [a, b] = [b, a];' +
    ' const o = {}; ({x: o.x, y: o.y = 4} = {x: 3}); const matches = [];' +
    ' for (let i = 0; i < 2; i++) { const pattern = /a/g; matches.push(pattern.test("aa"), pattern.lastIndex); }' +
    ' const absent = null; return [a, b, o, matches, delete o.x, delete absent?.x, delete [1].length, o];',
  'object literals with accessors, spread, computed keys and a prototype': 'const base = {inherited: 1}, k = "dyn"; let reads = 0;' +
    ' const o = {__proto__: base, a: 1, get b() { reads++; return this.a + 1; }, set b(value) { this.a = value; }, [k]: 2,' +
    ' ...{s: 3}, get [k + "2"]() { return 4; }, m() { return this.a; }}; o.b = 5;' +
    ' return [o.b, reads, o.dyn, o.s, o.dyn2, o.inherited, o.m(), Object.keys(o), Object.getPrototypeOf(o) === base];',
  'a getter that stops, which runs once for each read': 'const log = [], o = {get v() { log.push("get"); debugger; return 2; }};' +
    ' const r = o.v * 10, a = o.v; return [r, a, log];',
  'a getter that stops in the first expression of its caller': 'const o = {get v() { debugger; return 1; }};' +
    ' function first(object) { return object.v * 2; } return first(o);',
  'a setter that stops, whose assignment has the assigned value': 'const log = [], o = {set v(x) { log.push("set " + x); debugger; }};' +
    ' const r = (o.v = 5) * 10; return [r, "limit " + (o.v = 6), log];',
  'compound assignments, updates and logical assignments of accessors that stop': 'const log = [];' +
    ' const o = {_v: 1, get v() { log.push("get"); debugger; return this._v; }, set v(x) { log.push("set " + x); debugger; this._v = x; }};' +
    ' o.v += 2; const old = o.v++, now = ++o.v; o.v ??= 9; o.v ||= 9; o.v &&= 7; return [old, now, o._v, log];',
  'conversions by valueOf and toString that stop, which run past their stops, and direct calls of them': 'const log = [];' +
    ' const o = {valueOf() { log.push("valueOf"); debugger; return 2; }, toString() { log.push("toString"); debugger; return "t"; }};' +
    ' return [o + 1, o * 3, `${o}`, String(o), o.valueOf(), log];',
  'function declarations in blocks and switch cases, which close over the bindings of their block': 'const out = [];' +
    ' if (true) { const k = 2; function g() { return k; } out.push(g()); } { let k = "b"; function h() { return k; } out.push(h()); }' +
    ' for (let i = 0; i < 2; i++) { const k = i * 10; function f() { return k; } out.push(f()); }' +
    ' switch (1) { case 1: function s() { return 3; } out.push(s()); }' +
    ' switch (1) { case 1: let v = 4; function t() { return v; } out.push(t()); } return out;',
  'function declarations of blocks, which sloppy code also binds as variables of their function, unless a let declares the name':
    'const before = typeof h; { function h() { return 1; } } const after = typeof h; if (true) { function k() { return 2; } }' +
    ' switch (1) { case 1: function s() { return 3; } } const shadow = (() => { let q = 0; { function q() {} } return typeof q; })();' +
    ' const late = (() => { const r = typeof g; { function g() {} } return [r, typeof g]; })(); return [before, after, h(), typeof k, typeof s, shadow, late];',
  'functions nested in a function with a use strict directive, which are strict: block functions, receivers and undeclared names':
    'function g() { "use strict"; const inner = function () { { function blk() {} } return typeof blk; };' +
    ' function decl() { { function b2() {} } return typeof b2; } const arrow = () => { { function b3() {} } return typeof b3; };' +
    ' const receiver = function () { return [this === undefined, typeof (function () { return this; }).call(5)]; };' +
    ' const undeclared = () => { try { undeclaredNestedName = 1; return "assigned"; } catch (e) { return e.name; } };' +
    ' function* values() { { function b4() {} } yield typeof b4; } return [inner(), decl(), arrow(), receiver(), undeclared(), [...values()]]; }' +
    ' return g();',
  'block declarations of generators and async functions, which bind no variable of the function around them':
    'let h = "outer"; function* g() { { function* h() {} } yield typeof h; }' +
    ' const f = () => { for (const _ of [0]) {} { async function h() {} } return typeof h; }; return [[...g()], f()];',
  'a function declaration of a block after a stop in that block': '{ function b() { return 1; } if (b) debugger; return b(); }',
  'a function declaration of a switch case after a stop in that case': 'switch (1) { case 1: function s() { return 3; }' +
    ' if (s) debugger; return s(); }',
  'for-in loops over call results, inherited keys and keys that the loop deletes': 'let calls = 0, keys = [];' +
    ' const source = () => (calls++, {a: 1, b: 2}); for (const key in source()) keys.push(key); for (var name in source()) keys.push(name);' +
    ' const object = Object.create({inherited: 1}); object.own = 2; for (const key in object) keys.push(key);' +
    ' const o = {a: 1, b: 2, c: 3}; for (const key in o) { keys.push(key); delete o.b; } for (const key in null) keys.push(key);' +
    ' return [keys, calls];',
  'a for-in loop whose body reassigns its variable after stops': 'const out = []; for (var k in {a: 1, b: 2}) { k += "!";' +
    ' debugger; out.push(k); } return out;',
  'a for-in loop whose body reassigns its lexical binding after stops': 'const out = []; for (let k in {a: 1, b: 2}) { k += "?";' +
    ' debugger; out.push(k); } return out;',
  'a for-in loop that assigns a member after stops': 'const out = [], o = {}; for (o.k in {a: 1, b: 2}) {' +
    ' debugger; out.push(o.k); } return out;',
  'a for-in loop that runs again after an exception left it': 'const out = []; function source(round) {' +
    ' if (round === 2) debugger; return round === 1 ? {a: 1, b: 2} : {c: 3, d: 4}; } for (let round = 1; round < 3; round++) {' +
    ' try { for (const k in source(round)) { out.push(k); if (round === 1) throw new Error("x"); } } catch (e) {} } return out;',
  'a callee that stops in a later iteration of the loop that calls it': 'const out = [];' +
    ' function f(i) { if (i === 1) debugger; return i * 2; } for (let i = 0; i < 3; i++) out.push(f(i)); return out;',
  'callees without arguments that stop as the last argument of a call, which run once': 'const log = []; let n = 0;' +
    ' function f() { n++; debugger; return n; } const g = () => { n += 10; debugger; return n; }; log.push(f()); log.push("x", g());' +
    ' const box = [String(f())]; return [log, box, n];',
  'finally blocks of callers, which stay dormant while a callee stops': 'const log = [];' +
    ' function child() { debugger; log.push("child"); } function caller() { try { child(); } finally { log.push("finally"); } }' +
    ' caller(); return log;',
  'function declarations of a loop body in the iterations after a stop': 'const out = []; for (let i = 0; i < 3; i++) {' +
    ' const k = i * 10; function f() { return k; } if (i === 1) debugger; out.push(f()); } return out;',
  // The names of variables of lively.lang's function compiler and of minified bundles, which a compiled function must not see.
  'names that the function neither declares nor receives, which are globals': 'return [' + ['src', 'evalJS', 'Closure', 'once',
    'delay', ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(name => 'typeof ' + name).join(', ') + '];',
  'sloppy assignments to undeclared names, which create globals': 'for (src = 0; src < 2; src++); lvAssignedName = 3;' +
    ' const outcome = [typeof globalThis.src, globalThis.src, globalThis.lvAssignedName]; delete globalThis.src;' +
    ' delete globalThis.lvAssignedName; return outcome;'
};

describe('native semantics of rewritten, interpreted and resumed frames', function () {
  it('refuses to compile class syntax and super, leaving the Array methods native', () => {
    const forEach = Array.prototype.forEach;
    for (const body of ['class Local {} return 1;', 'for (const value of [1]) { class Local {} } return 1;',
      'const o = {__proto__: {m() { return 1; }}, m() { return super.m(); }}; return o.m();',
      'return (() => class { value = 1; })();']) {
      expect(() => run(fn('function task() { ' + body + ' }')), body).throws(/The Lively debugger cannot run/);
    }
    expect(Array.prototype.forEach).equals(forEach);
  });

  it('runs the Array methods that native code calls during a computation natively', async () => {
    const helper = () => {
      const out = [];
      try { [1, 2].forEach(x => { if (x === 2) throw new RangeError('r'); }); } catch (error) { out.push(error instanceof RangeError); }
      try { [1].map(() => { throw 'text'; }); } catch (error) { out.push(error); }
      return [...out, [3, 1, 2].sort((a, b) => a - b).join()];
    };
    expect(await outcomeOf(() => run(fn('function task(helper) { return helper(); }'), null, [helper])))
      .equals(JSON.stringify([true, 'text', '1,2,3']));
  });

  it('compiles a module function whose module source the parser cannot read, such as JSX, from its compiled source', async () => {
    const view = fn('function view(pause) { if (pause) debugger; return 1; }'), moduleSource = 'function view(pause) { if (pause) debugger; return <div/>; }';
    Object.defineProperties(view, {[Symbol.for('lively-debug-bindings')]: {value: {}},
      [Symbol.for('lively-object-meta')]: {value: {moduleSource, start: 0, end: moduleSource.length}}});
    const task = pause => fn('function task() { for (const _ of [0]) {} return view(' + pause + ') + 1; }');
    expect(await outcomeOf(() => run(task(false), null, [], {view}))).equals('2');
    const stopped = run(task(true), null, [], {view});
    expect([stopped.frames().map(frame => frame.func.name()), stopped.resume()]).deep.equals([['view', 'task'], 2]);
  });

  it('refuses to compile a module function from compiled source that contains the output of the module compiler', () => {
    const recorder = {defVar_x: (name, kind, value) => value}, moduleSource = 'function view() { class Inner {} return <div/>; }';
    const compiled = [['__lvVarRecorder["defVar_x"]("Inner", "class", 2)', /compiled module binding/],
      ['(() => { var __lively_classholder__ = {}; return 2; })()', /compiled class/], ['_context.import("./dep.js")', /compiled import/]];
    for (const [expression, refusal] of compiled) {
      const view = globalThis.Function('__lvVarRecorder', '_context', 'return function view() { return ' + expression + '; }')(recorder, {});
      const bindings = Object.defineProperties({}, {__lvVarRecorder: {value: recorder}, [Symbol.for('lively-debug-binding-cells')]: {value: {}}});
      Object.defineProperties(view, {[Symbol.for('lively-debug-bindings')]: {value: bindings},
        [Symbol.for('lively-object-meta')]: {value: {moduleSource, start: 0, end: moduleSource.length}}});
      expect(() => run(view), expression).throws(refusal);
    }
  });

  it('refuses to compile a class', () => {
    expect(() => run(class Local { value () { return 1; } })).throws(/The Lively debugger cannot run ClassExpression syntax/);
  });

  it('runs a function with class syntax that a resumed frame calls natively', async () => {
    const helper = fn('function helper() { class Local { value() { return 2; } } debugger; return new Local().value(); }');
    expect(await outcomeOf(() => run(fn('function task() { debugger; return helper() + 1; }'), null, [], {helper}))).equals('3');
  });

  for (const [title, body] of Object.entries(semantics)) {
    it(title, async () => {
      const source = prefix => 'function task() { ' + prefix + body + ' }';
      const native = await outcomeOf(() => fn(source(''))());
      const modes = {rewritten: '', interpreted: 'for (const _ of [0]) {} ', resumed: 'debugger; '};
      for (const [mode, prefix] of Object.entries(modes)) expect(await outcomeOf(() => run(fn(source(prefix)))), mode).equals(native);
    });
  }

  it('returns the promise of an async closure to its caller, which continues at the first await of the closure', async () => {
    const body = 'const log = [], f = async () => { log.push("f1"); await 0; log.push("f2"); return 5; }; const p = f(); log.push("after");' +
      ' const order = log.slice(), g = async () => { await Promise.reject(new TypeError("t")); };' +
      ' return Promise.all([p, g().catch(e => e instanceof TypeError)]).then(values => [order, p instanceof Promise, values, log]);';
    const source = prefix => 'function task() { ' + prefix + body + ' }';
    const outcome = async task => {
      let value = task();
      if (value?.isContinuation === false) value = value.returnValue;
      for (let resumes = 0; value?.isContinuation && resumes < 5; resumes++) value = await value.resume();
      // The promise that the resumed task returns is its completion (see ReturnCompletion).
      if (value?.isReturnCompletion) value = value.value;
      return JSON.stringify(await value);
    };
    const native = await outcome(() => fn(source(''))());
    for (const [mode, prefix] of Object.entries({rewritten: '', interpreted: 'for (const _ of [0]) {} ', resumed: 'debugger; '}))
      expect(await outcome(() => run(fn(source(prefix)))), mode).equals(native);
  });

  it('runs nested generators and functions with for…of loops natively, sharing the variables of their frame', async () => {
    const body = 'let total = 0, last; const add = items => { for (const item of items) total += item; };' +
      ' function* pairs(items) { for (const item of items) yield [item, total]; } const proxy = new Proxy({}, {get: (t, key) => "trap " + key});' +
      ' const read = keys => { for (last of keys) return proxy[last]; }; const scope = "outer";' +
      ' const shadow = () => { for (const x of [0]) { { let scope = "inner"; } return scope; } }; add([1, 2]);' +
      ' const nested = pairs([3]); return [total, Object.prototype.toString.call(nested), nested instanceof pairs, [...nested],' +
      ' read(["k"]), last, shadow(), String(add)];';
    const source = prefix => 'function task() { ' + prefix + body + ' }', native = await outcomeOf(() => fn(source(''))());
    for (const [mode, prefix] of Object.entries({rewritten: '', resumed: 'debugger; '}))
      expect(await outcomeOf(() => run(fn(source(prefix)))), mode).equals(native);
  });
});

describe('native callers of computations without module', function () {
  /** Run `body` with `runtime` as the debugger of native boundaries, collecting console warnings. */
  async function withBoundaryRuntime (runtime, body) {
    const previous = setNativeBoundaryRuntime(runtime), warn = console.warn, warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try { return await body(warnings); } finally { console.warn = warn; setNativeBoundaryRuntime(previous); }
  }
  const interpreted = 'for (const _ of [0]) {} ';

  it('runs callbacks that native code calls past their stops without a debugger for native boundaries', async () => {
    const helper = callback => 'h(' + callback() + ')', map = new Map([[1, 'a'], [2, 'b']]);
    const catching = callback => { try { return callback(); } catch (error) { return error instanceof TypeError; } };
    for (const prefix of ['', interpreted]) {
      await withBoundaryRuntime(undefined, async warnings => {
        const task = fn('function task(helper, map, catching) { ' + prefix + 'const log = [], r = helper(() => { debugger; return 1; });' +
          ' map.forEach((v, k) => { log.push(k); if (k === 1) debugger; }); return [r + "!", log, catching(() => null.boom)]; }');
        expect(await outcomeOf(() => run(task, null, [helper, map, catching])), prefix).equals(JSON.stringify(['h(1)!', [1, 2], true]));
        expect(warnings.length, prefix).greaterThan(0);
      });
    }
  });

  it('delivers stops of callbacks that native code calls to the debugger of native boundaries', async () => {
    for (const prefix of ['', interpreted]) {
      const stops = [], runtime = {capture: unwind => { stops.push(Continuation.fromUnwindException(unwind)); return Promise.resolve(2); }};
      await withBoundaryRuntime(runtime, async () => {
        const helper = callback => { const value = callback(); return value instanceof Promise ? 'promise' : value; };
        const task = fn('function task(helper) { ' + prefix + 'return helper(() => { debugger; return 1; }); }');
        expect([await outcomeOf(() => run(task, null, [helper])), stops.length, stops[0].frames().length]).deep.equals(['"promise"', 1, 1]);
        expect(stops[0].resume()).equals(1);
      });
    }
  });

  it('delivers a stop below a nested function with a for…of loop, which runs natively, to the debugger of native boundaries', async () => {
    const stops = [], runtime = {capture: unwind => { stops.push(Continuation.fromUnwindException(unwind)); return Promise.resolve(); }};
    await withBoundaryRuntime(runtime, async () => {
      const task = fn('const log = [], each = (items, callback) => { for (const item of items) log.push(callback(item) instanceof Promise); };' +
        ' each([1, 2], item => { if (item === 1) debugger; return item; }); return log;');
      expect([await outcomeOf(() => run(task)), stops.map(stop => stop.frames().length)]).deep.equals(['[true,false]', [1]]);
      expect(stops[0].resume()).equals(1);
    });
  });

  it('keeps the accessors of an object that a computation created instrumented when native code reads them later', () => {
    const account = run(fn('function make() { return {balance: 1, get checked() { if (this.balance < 5) throw new RangeError("low");' +
      ' return this.balance; }}; }')).returnValue;
    let caught;
    try { account.checked; } catch (error) { caught = error; }
    expect([caught instanceof RangeError, caught?.isUnwindException]).deep.equals([true, undefined]);
    account.balance = 6;
    expect(account.checked).equals(6);
  });

  it('continues a recursive walk whose bindings the desktop reader supplies at the element of each iteration', async () => {
    // `walk` is a native closure with a debugger statement and a for…of loop: an interpreted caller interprets it, and
    // only the desktop reader supplies its variables `visits` and `never`. Each recursive call prepares the callee anew.
    const visits = [], never = () => false, desktop = globalThis.livelyDesktop;
    const walk = globalThis.Function('visits', 'never', 'return function walk (node) { visits.push(node.name); let n = 1;' +
      ' for (const child of node.children || []) { if (never()) debugger; n += walk(child); } return n; };')(visits, never);
    const tree = {name: 'r', children: [{name: 'a', children: [{name: 'a1'}]}, {name: 'b'}, {name: 'c'}]};
    globalThis.livelyDesktop = {debugger: {captureFunctionBindings: async (func, names) =>
      Object.fromEntries(names.map(name => [name, {visits, never}[name]]))}};
    try {
      const task = fn('function task(walk, tree) { for (const _ of [0]) {} return walk(tree); }');
      expect([await outcomeOf(() => run(task, null, [walk, tree])), visits]).deep.equals(['5', ['r', 'a', 'a1', 'b', 'c']]);
    } finally { globalThis.livelyDesktop = desktop; }
  });

  it('runs generators that native iteration consumes to their next yield past their stops', async () => {
    const helper = iterable => { const out = []; for (const value of iterable) out.push(value * 10); return out; };
    for (const prefix of ['', interpreted]) {
      await withBoundaryRuntime(undefined, async () => {
        const task = fn('function task(helper) { ' + prefix + 'function* values() { yield 1; debugger; yield 2; }' +
          ' const [a, b] = values(); return [[...values()], Array.from(values()), [a, b], helper(values())]; }');
        expect(await outcomeOf(() => run(task, null, [helper])), prefix).equals(JSON.stringify([[1, 2], [1, 2], [1, 2], [10, 20]]));
      });
    }
  });
});
