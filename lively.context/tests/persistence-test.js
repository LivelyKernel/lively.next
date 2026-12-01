/* global System, describe, before, after, it */
import { expect } from 'mocha-es6';
import { parseFunction } from 'lively.ast';
import { resource } from 'lively.resources';
import { serialize, deserialize, ObjectPool, ExpressionSerializer } from 'lively.serializer2';
import { run, Continuation, asRewrittenClosure, stackCaptureMode } from '../lib/stackReification.js';
import { getCurrentASTRegistry, setCurrentASTRegistry } from '../lib/rewriter.js';
import { Interpreter, Function as InterpretedFunction, Scope } from '../lib/interpreter.js';
import { installModuleDebugger } from '../lib/module-debugger.js';
import { collectGarbage } from './helpers.js';

const fn = source => globalThis.Function('return (' + source + ')')();
const roundTrip = (value, options) => deserialize(JSON.parse(JSON.stringify(serialize(value, options))));
const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
/** An interpreted callback for `source` with the given lexical receiver and arguments. */
function interpreted (source, lexical) {
  const func = new InterpretedFunction(parseFunction(source, {sourceType: 'script', locations: true, addSource: true, addAstIndex: true}),
    new Scope({}));
  return Object.assign(func, lexical).asFunction();
}
/** An object that lively.serializer2 saves as it saves a morph: under its _id (see __serialization_id_property__). */
export class SnapshotMorph {
  constructor(id, name) { this._id = id; this.name = name; }
  get id() { return this._id; }
  get isMorph() { return true; }
  get __serialization_id_property__() { return '_id'; }
}
/** A class instance with an id property of its own, as a model object keyed by the id of a morph. */
export class SnapshotRecord {
  constructor(id, label) { this.id = id; this.label = label; }
}

/** Saves and loads `state` three times, checking each generation. */
function generations (state, check) {
  for (let generation = 1; generation <= 3; generation++) check(state = roundTrip(state), generation);
  return state;
}

describe('suspended continuation and closure persistence', function () {
  this.timeout(30000);
  let fixture, nativeCallbacks, SnapshotChild, SnapshotGrandchild, localClassFactories;
  before(async () => {
    fixture = System.get('@lively-env').moduleEnv(System.decanonicalize('lively.context/tests/fixtures/persistence-callbacks.js'));
    fixture.retainRuntimeClosures = true;
    ({nativeCallbacks, SnapshotChild, SnapshotGrandchild, localClassFactories} = await fixture.load());
  });
  after(() => fixture.unload());

  it('keeps native callback aliases, shared cells and receivers in the same pool, as a root and through three generations', () => {
    const receiver = {value: 0}, callbacks = nativeCallbacks(receiver), pool = ObjectPool.withDefaultPlugins();
    const snapshot = serialize({receiver, ...callbacks, alias: callbacks.increment}, {objPool: pool});
    expect(pool.ref(callbacks.increment).id).equals(snapshot.snapshot[snapshot.id].props.alias.value.id);
    let state = deserialize(JSON.parse(JSON.stringify(snapshot)));
    for (let generation = 1; generation <= 3; generation++, state = roundTrip(state)) {
      expect(state.increment).equals(state.alias);
      expect([state.read(), state.increment(), state.read()]).deep.equals([generation + 1, generation + 2, generation + 2]);
      state.write(generation);
      expect(state.receiver.value).equals(generation);
    }
    expect(receiver.value).equals(0);
    const root = roundTrip(nativeCallbacks({value: 0}).increment);
    expect([root(), root()]).deep.equals([3, 4]);
  });

  it('saves a restored continuation again, also after Proceed to its next stop, through three generations', () => {
    for (const [source, expected] of [['function task() { let n = 1; debugger; n++; debugger; return n; }', 2],
      ['function task() { const f = function inner() { let k = 2; debugger; k++; debugger; return k; }; return f(); }', 3],
      ['() => { const values = [1]; debugger; values.push(2); debugger; return values; }', [1, 2]]]) {
      const suspended = state => expect(state.isContinuation, source).equals(true);
      const stopped = generations(generations(run(fn(source), null, [], {}), suspended).resume(), suspended);
      expect(stopped.resume(), source).deep.equals(expected);
    }
  });

  it('saves the arguments of frames whose arguments are not their parameters, as of default values, patterns, rest parameters and strict code', () => {
    for (const [source, args] of [['function task(a = 1) { debugger; a++; return [a, arguments.length]; }', []],
      ['function task({n} = {n: 2}, ...rest) { const read = () => arguments; debugger; return [n, rest, arguments.length, arguments[1],' +
        ' read() === arguments]; }', [undefined, 3, 4]],
      ['function task(a) { "use strict"; debugger; return [a, arguments[0], this === undefined]; }', [6]],
      ['function task({n} = {n: 2}) { function helper() { debugger; return 1; } return helper() + n; }', []]]) {
      let result = run(fn(source), null, args, {});
      for (let stops = 0; result?.isContinuation && stops < 5; stops++) result = roundTrip(result).resume();
      expect(result, source).deep.equals(fn(source)(...args));
    }
  });

  it('restores the closures of the variables and parameters of frames that the interpreter runs from their start', () => {
    for (const [source, args] of [['function task() { var g = () => 1; for (const x of [1]) {} debugger; return g(); }', []],
      ['function task() { let n = 3; const g = () => n; for (const x of [1]) n += x; debugger; n++; return g(); }', []],
      ['function task() { function inner() { const h = () => 5; for (const x of [1]) {} debugger; return h(); } return inner(); }', []],
      ['function task(a, g = () => a) { for (const x of [1]) {} debugger; a = 2; return [a, g()]; }', [1]]]) {
      let result = run(fn(source), null, args, {});
      for (let stops = 0; result?.isContinuation && stops < 5; stops++) result = roundTrip(result).resume();
      expect(result, source).deep.equals(fn(source)(...args));
    }
  });

  it('restores and resumes the frames of a recursion that the interpreter runs from its start, which share their functions', () => {
    for (const [source, frames] of [['function task() { for (const x of []) {} const fact = n => { if (n === 1) { debugger; return 1; } return n * fact(n - 1); }; return fact(4); }', 5],
      ['function task() { for (const x of []) {} const even = n => { if (n === 0) { debugger; return true; } return odd(n - 1); };' +
        ' const odd = n => n === 0 ? false : even(n - 1); return even(4); }', 6]]) {
      const stopped = run(fn(source), null, [], {});
      expect(stopped.frames().length, source).equals(frames);
      expect(roundTrip(stopped).resume(), source).deep.equals(fn(source)());
    }
  });

  it('steps into the closures and object methods of a restored frame, which return their source as written', () => {
    for (const [source, written, expected] of [
      ['function task() { const make = k => () => k * 3; const f = make(2); debugger; return f(); }', ['f', '() => k * 3'], 6],
      ['function task() { const o = {k: 2, m(x) { return this.k * x; }}; debugger; return o.m(3); }', ['o', 'm(x) { return this.k * x; }'], 6],
      ['function task() { let n = 1; const bump = () => ++n; debugger; bump(); return n; }', ['bump', '() => ++n'], 2]]) {
      let state = roundTrip(run(fn(source), null, [], {}));
      const value = state.currentFrame.lookup(written[0]);
      expect(String(typeof value === 'function' ? value : value.m), source).equals(written[1]);
      for (let steps = 0; state?.isContinuation && steps < 20; steps++) state = state.stepInto();
      expect(state, source).equals(expected);
    }
  });

  it('saves a stop 150 frames deep in a recursion completely, next to an ordinary object that its frames refer to', () => {
    const source = 'function task(shared) { const down = (n, acc) => { if (n === 0) { debugger; return acc + shared.tag; }' +
      ' return down(n - 1, acc + 1); }; return down(150, 0); }';
    const shared = {tag: 'shared'}, stopped = run(fn(source), null, [shared], {});
    const restored = roundTrip({holder: {shared}, stopped});
    expect([restored.stopped.frames().length, restored.holder.shared, restored.stopped.currentFrame.lookup('shared') === restored.holder.shared])
      .deep.equals([152, {tag: 'shared'}, true]);
    expect(restored.stopped.resume()).equals('150shared');
  });

  it('restores the closures that the default values of parameters of rewritten frames create, with their names and receivers', () => {
    for (const [source, args] of [['function task(a, g = () => a) { debugger; a = 2; return [a, g()]; }', [1]],
      ['function task(a, inc = () => a++) { debugger; inc(); return a; }', [1]],
      ['function task(a = 1, g = function () { return a + this.k; }) { debugger; a = 2; return [g.call({k: 1}), g.name]; }', []],
      ['function task({cb = () => this.k} = {}, h = () => [cb(), arguments.length]) { debugger; return [h(), cb.name, h.name]; }', []],
      ['function task(n, g = () => n) { if (n > 0) return task(n - 1, g); debugger; n = 5; return g(); }', [2]]]) {
      const receiver = {k: 4};
      let result = run(fn(source), null, args, {this: receiver});
      for (let stops = 0; result?.isContinuation && stops < 5; stops++) result = roundTrip(result).resume();
      expect(result, source).deep.equals(fn(source).apply(receiver, args));
    }
  });

  it('restores the var and parameter bindings that a frame with let or const declarations shares with its closures', () => {
    for (const [source, args] of [['function task() { var a = 1; const g = () => a; debugger; a = 2; return g(); }', []],
      ['function task(a) { let b = 0; const g = () => a + b; debugger; a = 2; b = 1; return g(); }', [1]],
      ['function task(a = 1, g = () => a) { debugger; a = 2; const r = [a, g()]; debugger; a = 3; return [...r, g()]; }', []]]) {
      let result = run(fn(source), null, args, {});
      for (let stops = 0; result?.isContinuation && stops < 5; stops++) result = generations(result, () => {}).resume();
      expect(result, source).deep.equals(fn(source)(...args));
    }
  });

  it('restores frame variables and parameters named like the properties that lively.serializer2 reads, such as id, _rev and isMorph', () => {
    const item = {id: 'm1', name: 'item'};
    for (const [source, args] of [['function task(item) { const id = item.id; debugger; return [id, item.name]; }', [item]],
      ['function task(item) { const {id, name} = item; debugger; return [id, name]; }', [item]],
      ['function task(id, item) { debugger; return [id, item.name, item.id === id]; }', [item.id, item]],
      ['function task(item) { var id = item.id, other = item; debugger; return [id, other.name, other === item]; }', [item]],
      ['function task(id) { debugger; return Object.keys(id); }', [{a: 1}]],
      ['function task(_rev) { let count = _rev + 1; debugger; return [_rev, count]; }', [2]],
      ['function task() { const _rev = 3; for (const x of [1]) {} debugger; return _rev; }', []],
      ['function task(isMorph) { const flag = () => isMorph; let id = 0; debugger; id++; return [isMorph, flag(), id]; }', [true]]]) {
      let result = run(fn(source), null, args, {});
      for (let stops = 0; result?.isContinuation && stops < 5; stops++) result = generations(result, () => {}).resume();
      expect(result, source).deep.equals(fn(source)(...args));
    }
  });

  it('restores the plain objects of frames with their id and _rev, also with equal ids and with the id of a saved morph', () => {
    // `item` stands for a morph of the saved world: lively.morphic saves a morph under its _id and gives a loaded
    // morph a new one, and the id of a loaded object of another kind that equals its snapshot id becomes null.
    const item = new SnapshotMorph('m-1', 'saved item'), world = {item};
    const reinitializeIds = (id, ref) => ref.realObj.isMorph ? 'new-' + id : null;
    const source = 'function task(item, id) { const record = {id, _rev: 7, constructor: "rec"}, doc = {id: "r-1", _rev: 3, title: "t"};' +
      ' const entry = {id: item.id, label: "entry"}, list = [{id: 1, n: "a"}, {id: 2, n: "b"}], other = {id: 1, kind: "other"};' +
      ' debugger; return JSON.stringify({record, doc, entry, list, other, item: item.name}); }';
    const continuation = run(fn(source), null, [item, 'rec-1'], {});
    const restored = deserialize(JSON.parse(JSON.stringify(serialize({world, continuation}))), {reinitializeIds});
    expect([restored.world.item instanceof SnapshotMorph, restored.world.item.name, restored.world.item.id])
      .deep.equals([true, 'saved item', 'new-m-1']);
    expect(JSON.parse(restored.continuation.resume())).deep.equals({record: {id: 'rec-1', _rev: 7, constructor: 'rec'},
      doc: {id: 'r-1', _rev: 3, title: 't'}, entry: {id: 'm-1', label: 'entry'}, list: [{id: 1, n: 'a'}, {id: 2, n: 'b'}],
      other: {id: 1, kind: 'other'}, item: 'saved item'});
  });

  it('restores the class instances of frames apart from a saved morph and from each other with equal ids, and one that the saved world holds too as its object', () => {
    // `item` stands for a morph of the saved world, `view` holds its id, `a` and `b` hold an equal id, and the save
    // reaches `shared`, which the world also holds, in the world or in the frame first. World loading gives a loaded
    // morph a new id and sets the id of a loaded object of another kind that equals its snapshot id to null.
    const reinitializeIds = (id, ref) => ref.realObj.isMorph ? 'new-' + id : null;
    const source = 'function task(item, view, a, b, shared) { const records = [view, a, b]; debugger; return [records, a === b, shared, item]; }';
    for (const worldFirst of [true, false]) {
      const item = new SnapshotMorph('m-1', 'saved item'), shared = new SnapshotRecord('s-1', 'shared'), world = {item, shared};
      const records = [new SnapshotRecord(item.id, 'view'), new SnapshotRecord('k-1', 'a'), new SnapshotRecord('k-1', 'b')];
      const continuation = run(fn(source), null, [item, ...records, shared], {});
      const restored = deserialize(JSON.parse(JSON.stringify(serialize(worldFirst ? {world, continuation} : {continuation, world}))), {reinitializeIds});
      const [restoredRecords, same, restoredShared, restoredItem] = restored.continuation.resume();
      expect([restored.world.item instanceof SnapshotMorph, restored.world.item.name, restored.world.item.id, restoredItem === restored.world.item,
        ...restoredRecords.map(record => record instanceof SnapshotRecord && [record.id, record.label]), same, restoredShared === restored.world.shared,
        restoredShared.label], worldFirst ? 'world first' : 'frame first')
        .deep.equals([true, 'saved item', 'new-m-1', true, ['m-1', 'view'], ['k-1', 'a'], ['k-1', 'b'], false, true, 'shared']);
    }
  });

  it('keeps the cooked and raw strings of template objects frozen when a continuation is saved', () => {
    const source = 'function task() { const seen = [], tag = (s, ...v) => { seen.push(s); debugger; return s.raw.join("|") + v.join(","); };' +
      ' const f = x => tag`a${x}\\nb`; return [f(1), f(2), Object.isFrozen(seen[0]), Object.isFrozen(seen[0].raw), seen[0][1]]; }';
    let result = run(fn(source), null, [], {});
    for (let stops = 0; result?.isContinuation && stops < 5; stops++) result = roundTrip(result).resume();
    expect(result).deep.equals(fn(source)());
  });

  it('keeps the lexical receiver and arguments interpreted callbacks reference through three generations', () => {
    for (const source of ['() => arguments[0]', '() => () => arguments[0]', '(value = arguments[0]) => value', '() => () => this']) {
      const value = {amount: 7}, read = callback => typeof callback() === 'function' ? callback()() : callback();
      const state = generations({value, callback: interpreted(source, {lexicalArguments: [value], lexicalThis: value})}, state => {
        expect(read(state.callback), source).equals(state.value);
        state.value.amount++;
      });
      expect([state.value.amount, value.amount]).deep.equals([10, 7]);
    }
  });

  it('omits receivers and arguments that interpreted callbacks use only through local bindings or regular nested functions', () => {
    const lexicalArguments = fn('function captured() { "use strict"; return arguments; }')({secret: 'unused-argument'});
    for (const [source, args, expected] of [
      ['arguments => arguments[0]', [[9]], 9], ['({arguments}) => arguments[0]', [{arguments: [9]}], 9],
      ['() => (arguments => arguments[0])([9])', [], 9], ['() => (function() { return arguments[0]; })(9)', [], 9],
      ['() => (function() { return (() => arguments[0])(); })(9)', [], 9], ['() => ({arguments: 9}).arguments', [], 9],
      ['() => { /* arguments */ return "arguments"; }', [], 'arguments'], ['() => 3', [], 3], ['() => () => 3', [], 3]
    ]) {
      let callback = interpreted(source, {lexicalArguments, lexicalThis: {secret: 'unused-receiver'}});
      for (let generation = 1; generation <= 3; generation++) {
        const snapshot = JSON.stringify(serialize(callback));
        expect(snapshot, source).not.match(/unused-|[lL]exicalArguments/);
        callback = deserialize(JSON.parse(snapshot));
        const result = callback(...args);
        expect(typeof result === 'function' ? result() : result, source).equals(expected);
      }
    }
  });

  it('normalizes strict native arguments while keeping shared argument values and receivers', () => {
    const receiver = new SnapshotChild(), value = {amount: 7}, callbacks = receiver.argumentCallbacks(value);
    expect(() => callbacks.read._lexicalArguments.callee).to.throw(TypeError);
    const initial = {receiver, value, ...callbacks};
    receiver.state = value.state = initial;
    const state = generations(initial, (state, generation) => {
      expect([state.value.state, state.receiver.state]).ordered.members([state, state]);
      for (const result of [state.read.call({}), state.nested()()]) {
        expect(result.slice(0, 2)).ordered.members([state.receiver, state.value]);
      }
      expect(state.args()).equals(state.argsAlias());
      expect(state.args()[0]).equals(state.value);
      const replacement = {amount: generation};
      state.args()[0] = replacement;
      expect([state.read()[1], state.nested()()[1]]).ordered.members([replacement, replacement]);
      state.argsAlias()[0] = state.value;
      state.value.amount++;
    });
    expect([state.value.amount, value.amount]).deep.equals([10, 7]);
  });

  it('refreshes native argument captures when saving again with the same object pool', () => {
    const receiver = new SnapshotChild(), callbacks = receiver.argumentCallbacks({amount: 7}), objPool = ObjectPool.withDefaultPlugins();
    const state = {receiver, ...callbacks};
    expect(roundTrip(state, {objPool}).read()[1].amount).equals(7);
    state.value = callbacks.args()[0] = {amount: 8};
    state._rev = 1;
    const second = roundTrip(state, {objPool});
    expect([second.read()[1], second.nested()()[1], second.value.amount]).ordered.members([second.value, second.value, 8]);
    expect(second.args()).equals(second.argsAlias());
  });

  it('restores class super callbacks with their declaring class and lexical receiver, also from fields and static methods', () => {
    const receiver = new SnapshotGrandchild(), child = new SnapshotChild(), borrowedReceiver = {amount: 4};
    receiver.amount = 3;
    child.amount = 3;
    SnapshotGrandchild.amount = 4;
    const callback = receiver.create(2), borrowed = SnapshotChild.prototype.create.call(borrowedReceiver, 5);
    const field = SnapshotGrandchild.create(5);
    try {
      expect([callback(), borrowed(), child.callback(), field()]).deep.equals([5, 9, 6, 9]);
      const cell = callback[Symbol.for('lively-debug-bindings')][Symbol.for('lively-debug-binding-cells')].__lively_class__;
      const expressions = new ExpressionSerializer();
      expect(expressions.deserializeExpr(expressions.embedValue(cell)).value).equals(SnapshotChild);
      generations({receiver, callback, alias: callback, borrowedReceiver, borrowed, child, field}, (state, generation) => {
        expect(state.callback).equals(state.alias);
        state.receiver.amount = state.child.amount = generation + 3;
        state.borrowedReceiver.amount = SnapshotGrandchild.amount = generation + 4;
        expect([state.callback(), state.borrowed.call({amount: 1000}), state.child.callback(), state.field.call({amount: 1000})])
          .deep.equals([generation + 5, generation + 9, (generation + 3) * 2, generation + 9]);
      });
      expect(receiver.amount).equals(3);
    } finally { delete SnapshotGrandchild.amount; }
  });

  it('rejects anonymous, factory and impostor declaring classes without an exact module reference at save', () => {
    for (const factory of localClassFactories) {
      const receiver = new (factory())();
      receiver.amount = 3;
      const callback = receiver.create();
      expect(callback()).equals(3);
      expect(callback[Symbol.for('lively-serialize-closure')]).a('function');
      expect(() => serialize(callback)).to.throw(/declaring class.*no stable module reference/);
    }
    const impostor = globalThis.Function('return class SnapshotChild {}')();
    Object.defineProperty(impostor, Symbol.for('lively-module-meta'), {value: SnapshotChild[Symbol.for('lively-module-meta')]});
    const callback = fixture.recordDebugClosure(() => 3, {}, 0, 7, '() => 3', 'callback', undefined, undefined, impostor);
    expect(() => serialize(callback)).to.throw(/declaring class.*no stable module reference/);
  });

  it('shares full module source across saved callbacks without changing historical source after edits', async () => {
    const id = 'local://closure-persistence/source.js', file = resource(id), mod = System.get('@lively-env').moduleEnv(id);
    mod.retainRuntimeClosures = true;
    const padding = 'preserved module source '.repeat(1600);
    const original = 'export function make(value) { return () => value + 1; }\n/*' + padding + '*/';
    const edited = 'const prefix = 0;\nexport function make(value) { return () => value + 2; }\n/*' + padding + '*/';
    try {
      await file.write(original);
      const {make} = await System.import(id), sizes = [];
      for (const count of [10, 50]) {
        const callbacks = Array.from({length: count}, (_, index) => make(index)), snapshot = JSON.stringify(serialize({callbacks}));
        sizes.push(snapshot.length);
        expect(deserialize(JSON.parse(snapshot)).callbacks.map(callback => callback())).deep.equals(callbacks.map((_, index) => index + 1));
      }
      expect((sizes[1] - sizes[0]) / 40).lessThan(original.length / 4);
      const old = make(1);
      await mod.changeSource(edited, {doSave: false});
      generations({old, current: mod.recorder.make(1)}, state => {
        expect([state.old(), state.current()]).deep.equals([2, 3]);
        for (const [callback, source, body] of [[state.old, original, '() => value + 1'], [state.current, edited, '() => value + 2']]) {
          const meta = callback.interpretedFunction.runtimeObjectMeta;
          expect(meta.moduleSource).equals(source);
          expect(meta.moduleSource.slice(meta.start, meta.end)).equals(body);
        }
      });
    } finally { await mod.unload(); await file.remove(); }
  });

  it('checkpoints an async child independently of its completed synchronous caller', async () => {
    const file = resource('local://async-child-checkpoint/task.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    mod.retainRuntimeClosures = true;
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    try {
      await file.write('export let release; export async function child() { debugger;' +
        ' let value = await new Promise(resolve => release = resolve); debugger; return value + 1; }' +
        ' export function task() { return {pending: child(), returned: true}; }');
      const result = (await System.import(file.url)).task();
      expect(result instanceof Promise, 'synchronous caller finishes immediately').equals(false);
      expect(result.returned).equals(true);
      expect(result.pending).instanceOf(Promise);
      expect(stops).length(1);
      const {continuation, callbacks} = stops.shift();
      expect(continuation.frames(), 'async boundary excludes the completed caller').length(1);
      let checkpoint;
      continuation.onSuspend = pending => { checkpoint = serialize(pending); };
      const waiting = continuation.resume(), restored = deserialize(checkpoint);
      expect(restored.frames()).length(1);
      restored.supplyAwaitResult(5);
      expect(restored.resume().resume()).equals(6);
      mod.recorder.release(5);
      callbacks.onComplete((await waiting).resume());
      expect(await result.pending).equals(6);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('restores the closures that intercepted code created when a stop of a module without retained runtime closures is saved', async () => {
    const file = resource('local://closure-persistence/intercepted.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    try {
      await file.write('export function local() { const f = v => { debugger; return v; }; return f(1) + f(2); }\n' +
        'export function inObject() { const o = {m(k) { debugger; return k; }}; return o.m(3) + o.m(4); }\n' +
        'export function loop() { const reads = []; for (let i = 0; i < 3; i++) { reads.push(() => i); if (i === 1) debugger; }' +
        ' return reads.map(read => read()); }\n' +
        'export class K { constructor() { this.v = 1; } m() { const f = v => { debugger; return v + this.v; }; return f(1) + f(2); } }\n' +
        'export function method() { return new K().m(); }');
      const exports = await System.import(file.url), results = [];
      for (const name of ['local', 'inObject', 'loop', 'method']) {
        const pending = exports[name](), {continuation, callbacks} = stops.shift();
        let result = continuation;
        for (let saves = 0; result?.isContinuation && !result.exception && saves < 5; saves++) result = await roundTrip(result).resume();
        callbacks.onComplete(result?.isContinuation ? undefined : result);
        results.push([name, result?.isContinuation ? String(result.exception) : result, await pending]);
      }
      expect([mod.retainRuntimeClosures, results], JSON.stringify(results)).deep.equals([false, [['local', 3, 3], ['inObject', 7, 7], ['loop', [0, 1, 2], [0, 1, 2]],
        ['method', 5, 5]]]);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('saves the closures that intercepted code creates only while a debugger holds the computation that created them', async () => {
    const rows = 'export function makeRows(n) { const rows = []; for (let i = 0; i < n; i++) rows.push({label: "row " + i, onSelect: () => "selected " + i});' +
      ' return rows; }\n';
    const plain = resource('local://closure-persistence/plain-rows.js'), intercepted = resource('local://closure-persistence/intercepted-rows.js');
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    try {
      await plain.write(rows);
      await intercepted.write(rows + 'export function select() { const add = k => k + 1, picked = makeRows(2); debugger; return [add(1), picked[1].onSelect()]; }\n');
      const saved = [];
      for (const file of [plain, intercepted]) {
        const {makeRows} = await System.import(file.url), json = JSON.stringify(serialize({rows: makeRows(1000)}));
        saved.push([json.length, typeof deserialize(JSON.parse(json)).rows[999].onSelect]);
      }
      expect([System.get('@lively-env').moduleEnv(intercepted.url).debuggingEnabled, saved[1][0] - saved[0][0], saved[1][1]],
        'without a suspended computation a snapshot leaves the closures out, as natively').deep.equals([true, 0, 'undefined']);
      const {select} = await System.import(intercepted.url), results = [];
      for (const close of ['onComplete', 'onCancel']) {
        const pending = select(), {continuation, callbacks} = stops.shift(), add = continuation.currentFrame.lookup('add');
        const restored = roundTrip({continuation, add});
        results.push(restored.add(2), restored.continuation.resume());
        if (close === 'onComplete') callbacks.onComplete(await continuation.resume()); else callbacks.onCancel();
        results.push(await pending, roundTrip({add}).add);
      }
      expect(results, 'the closures that the suspended computation created before its stop').deep.equals([3, [2, 'selected 1'], [2, 'selected 1'],
        undefined, 3, [2, 'selected 1'], undefined, undefined]);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      for (const file of [plain, intercepted]) { await System.get('@lively-env').moduleEnv(file.url).unload(); await file.remove(); }
    }
  });

  it('saves a stopped computation whose frame and closures hold values that a snapshot cannot hold or restore, as undefined', async () => {
    const file = resource('local://closure-persistence/unsaveable.js'), warn = console.warn, warnings = [];
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await file.write('export class Holder { constructor () { this.cb = null; } }\n' +
        'export function hold(n) { const h = new Holder(), loading = new Promise(() => {}), where = new URL("http://localhost/x"), big = BigInt(10);' +
        ' const bad = {ok: 1, get value () { throw new Error("getter"); }};' +
        ' const proxy = new Proxy({}, {get () { throw new Error("proxy"); }, ownKeys () { throw new Error("proxy keys"); }});' +
        ' h.cb = () => n + 1; debugger; return [h.cb(), typeof loading, typeof where, typeof big, bad.ok, typeof proxy]; }\n');
      const {hold} = await System.import(file.url), pending = hold(1), {continuation, callbacks} = stops.shift();
      const h = continuation.currentFrame.lookup('h'), json = JSON.stringify(serialize({h, continuation}));
      // A world loads each object of its snapshot, also those that no property refers to.
      const restored = deserialize(JSON.parse(json), {skipMigrations: false}), frame = restored.continuation.currentFrame;
      expect([restored.h.cb(), ...['loading', 'where', 'big', 'proxy'].map(name => frame.lookup(name)), frame.lookup('bad').ok])
        .deep.equals([2, undefined, undefined, undefined, undefined, 1]);
      expect(warnings.filter(warning => /is not saved/.test(warning)).length, warnings.join('\n')).at.least(4);
      expect(restored.continuation.resume()).deep.equals([2, 'undefined', 'undefined', 'undefined', 1, 'undefined']);
      callbacks.onComplete(await continuation.resume());
      expect(await pending).deep.equals([2, 'object', 'object', 'bigint', 1, 'object']);
    } finally {
      console.warn = warn;
      runtime.open = open;
      System.debuggerInterception = automatic;
      await System.get('@lively-env').moduleEnv(file.url).unload();
      await file.remove();
    }
  });

  it('saves stops after and inside a super call of a method whose superclass prototype a snapshot cannot save', async () => {
    const file = resource('local://closure-persistence/super-frames.js'), warn = console.warn;
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    console.warn = () => {};
    try {
      // The properties that a Base saves, read on Base.prototype, throw, as those of a Morph prototype do.
      await file.write('export class Base { get __only_serialize__ () { return this.names.slice(); } m (k) { if (k > 1) debugger; return k; } }\n' +
        'export class Sub extends Base { constructor () { super(); this.names = []; } after (k) { const r = super.m(k); debugger; return r + 1; }' +
        ' inside (k) { return super.m(k) + 10; } }\n');
      const {Sub} = await System.import(file.url), results = [];
      for (const [method, k] of [['after', 1], ['inside', 2]]) {
        const pending = new Sub()[method](k), {continuation, callbacks} = stops.shift();
        results.push(deserialize(JSON.parse(JSON.stringify(serialize({continuation}))), {skipMigrations: false}).continuation.resume());
        callbacks.onComplete(await continuation.resume());
        results.push(await pending);
      }
      expect(results).deep.equals([2, 2, 12, 12]);
    } finally {
      console.warn = warn;
      runtime.open = open;
      System.debuggerInterception = automatic;
      await System.get('@lively-env').moduleEnv(file.url).unload();
      await file.remove();
    }
  });

  it('restarts and applies the saved constructor method in a live and in a restored stop of a class constructor, with and without super', async () => {
    const file = resource('local://closure-persistence/constructors.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    // Each constructor records its steps in the instance, the receiver that a live and a restored frame hold. Plain has
    // no superclass, Square stops after super(…), and Tall stops in a call that computes the argument of super(…).
    const source = 'class Shape { constructor (n) { (this.trace ||= []).push("shape " + n); } }\n' +
      'class Plain { constructor (n) { this.trace = []; debugger; this.trace.push("plain " + n); } }\n' +
      'class Square extends Shape { constructor (n) { super(n * 2); debugger; this.trace.push("square " + n); } }\n' +
      'function twice (n) { debugger; return n * 2; }\n' +
      'class Tall extends Shape { constructor (n) { super(twice(n)); this.trace.push("tall " + n); } }\n' +
      'export function make (name) { return new ({Plain, Square, Tall})[name](1).trace; }\n';
    const edited = source.replace('"plain "', '"plain edited "').replace('"square "', '"square edited "').replace('"tall "', '"tall edited "');
    await file.write(source);
    try {
      const {make} = await System.import(file.url), results = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(results)) {
        for (const name of ['Plain', 'Square', 'Tall']) {
          for (const [action, edit] of [['restartFrame', false], ['applySavedMethod', false], ['restartFrame', true], ['applySavedMethod', true]]) {
            // A restart of Tall stops again in twice.
            if (name === 'Tall' && action === 'restartFrame') continue;
            await mod.changeSource(source, {doSave: false});
            const pending = make(name), {continuation, callbacks} = stops.shift();
            const current = name === 'Tall' ? await continuation.stepOut() : continuation;
            const stopped = kind === 'restored' ? roundTrip(current) : current;
            if (edit) await mod.changeSource(edited, {doSave: false});
            let result, failure;
            try { result = await stopped[action](); } catch (error) { failure = error.message; }
            for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
            callbacks.onComplete(result?.isContinuation ? undefined : result);
            outcomes.push([name, action, edit, failure || await pending]);
          }
        }
      }
      const expected = [
        ['Plain', 'restartFrame', false, ['plain 1']], ['Plain', 'applySavedMethod', false, ['plain 1']],
        ['Plain', 'restartFrame', true, ['plain edited 1']], ['Plain', 'applySavedMethod', true, ['plain edited 1']],
        ['Square', 'restartFrame', false, ['shape 2', 'shape 2', 'square 1']], ['Square', 'applySavedMethod', false, ['shape 2', 'square 1']],
        ['Square', 'restartFrame', true, ['shape 2', 'shape 2', 'square edited 1']], ['Square', 'applySavedMethod', true, ['shape 2', 'square edited 1']],
        ['Tall', 'applySavedMethod', false, ['shape 2', 'tall 1']], ['Tall', 'applySavedMethod', true, ['shape 2', 'tall edited 1']]];
      expect(results, JSON.stringify(results)).deep.equals({live: expected, restored: expected});
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('restarts and applies the saved superclass method in a live and in a restored stop that an override reached through super', async () => {
    const file = resource('local://closure-persistence/overrides.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    // Square overrides the method, the constructor and the static method of Shape and calls them through super; the
    // stops are in Shape. In `bound`, a Shape instance holds a bound copy of describe as an own property.
    const source = 'class Shape { constructor (n) { (this.trace ||= []).push("shape " + n); debugger; this.n = n; }\n' +
      '  describe (p) { debugger; return p + ":" + this.n; }\n' +
      '  static create (n) { debugger; return n + 1; } }\n' +
      'class Square extends Shape { constructor (n) { super(n * 2); this.trace.push("square " + n); }\n' +
      '  describe (p) { return super.describe("square " + p) + "!"; }\n' +
      '  static create (n) { return super.create(n) * 10; } }\n' +
      'const instance = (C, n) => Object.assign(Object.create(C.prototype), {n});\n' +
      'export const scenarios = {\n' +
      '  method: () => instance(Square, 2).describe("x"),\n' +
      '  constructor: () => { const s = new Square(1); return [s.n, ...s.trace]; },\n' +
      '  static: () => Square.create(1),\n' +
      '  bound: () => { const s = instance(Shape, 1); s.describe = s.describe.bind(s); return s.describe("y"); }\n' +
      '};\n';
    const edited = source.replace('return p + ":" + this.n;', 'return p + ":" + this.n + " edited";')
      .replace('this.n = n;', 'this.n = n + 100;').replace('return n + 1;', 'return n + 2;');
    await file.write(source);
    try {
      const {scenarios} = await System.import(file.url), results = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(results)) {
        for (const name of ['method', 'constructor', 'static', 'bound']) {
          // A snapshot does not hold the bound copy.
          if (name === 'bound' && kind === 'restored') continue;
          for (const [action, edit] of [['restartFrame', false], ['applySavedMethod', false], ['restartFrame', true], ['applySavedMethod', true]]) {
            await mod.changeSource(source, {doSave: false});
            const pending = scenarios[name](), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            if (edit) await mod.changeSource(edited, {doSave: false});
            let result, failure;
            try { result = await stopped[action](); } catch (error) { failure = error.message; }
            for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
            callbacks.onComplete(result?.isContinuation ? undefined : result);
            outcomes.push([name, action, edit, failure || await pending.catch(error => 'rejected: ' + error.message)]);
          }
        }
      }
      const expected = [
        ['method', 'restartFrame', false, 'square x:2!'], ['method', 'applySavedMethod', false, 'square x:2!'],
        ['method', 'restartFrame', true, 'square x:2 edited!'], ['method', 'applySavedMethod', true, 'square x:2 edited!'],
        ['constructor', 'restartFrame', false, [2, 'shape 2', 'shape 2', 'square 1']], ['constructor', 'applySavedMethod', false, [2, 'shape 2', 'square 1']],
        ['constructor', 'restartFrame', true, [102, 'shape 2', 'shape 2', 'square 1']], ['constructor', 'applySavedMethod', true, [102, 'shape 2', 'square 1']],
        ['static', 'restartFrame', false, 20], ['static', 'applySavedMethod', false, 20],
        ['static', 'restartFrame', true, 30], ['static', 'applySavedMethod', true, 30]];
      const bound = [['bound', 'restartFrame', false, 'y:1'], ['bound', 'applySavedMethod', false, 'y:1'],
        ['bound', 'restartFrame', true, 'y:1 edited'], ['bound', 'applySavedMethod', true, 'y:1 edited']];
      expect(results, JSON.stringify(results)).deep.equals({live: [...expected, ...bound], restored: expected});
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('restarts and applies the saved getter or setter in a live and in a restored stop of a class accessor', async () => {
    const file = resource('local://closure-persistence/accessors.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    // The stops are in the getter and in the setter of Gauge.
    const source = 'class Gauge { constructor () { this._v = 2; }\n' +
      '  get value () { debugger; return this._v + 1; }\n' +
      '  set value (v) { debugger; this._v = v * 2; } }\n' +
      'export const scenarios = {\n' +
      '  getter: () => new Gauge().value,\n' +
      '  setter: () => { const g = new Gauge(); g.value = 5; return g._v; }\n' +
      '};\n';
    const edited = source.replace('return this._v + 1;', 'return this._v + 100;').replace('this._v = v * 2;', 'this._v = v * 3;');
    await file.write(source);
    try {
      const {scenarios} = await System.import(file.url), results = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(results)) {
        for (const name of ['getter', 'setter']) {
          for (const [action, edit] of [['restartFrame', false], ['applySavedMethod', false], ['restartFrame', true], ['applySavedMethod', true]]) {
            await mod.changeSource(source, {doSave: false});
            const pending = scenarios[name](), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            if (edit) await mod.changeSource(edited, {doSave: false});
            let result, failure;
            try { result = await stopped[action](); } catch (error) { failure = error.message.split(':')[0]; }
            for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
            callbacks.onComplete(result?.isContinuation ? undefined : result);
            outcomes.push([name, action, edit, failure || await Promise.resolve(pending).catch(error => 'rejected: ' + error.message)]);
          }
        }
      }
      const expected = [
        ['getter', 'restartFrame', false, 3], ['getter', 'applySavedMethod', false, 3],
        ['getter', 'restartFrame', true, 102], ['getter', 'applySavedMethod', true, 102],
        ['setter', 'restartFrame', false, 10], ['setter', 'applySavedMethod', false, 10],
        ['setter', 'restartFrame', true, 15], ['setter', 'applySavedMethod', true, 15]];
      expect(results, JSON.stringify(results)).deep.equals({live: expected, restored: expected});
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('restarts and applies the getter and setter of a managed property, not the get or set method of its receiver, in a live and a restored stop', async () => {
    const file = resource('local://closure-persistence/managed.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    // Gauge has the managed property level, whose getter and setter stop once; its superclass Named has get(name) and
    // set(name, v) methods, as Morph does. The edit also introduces a reference to the module binding `factor`.
    const source = 'const factor = 100;\n' +
      'class Named { get (name) { return "GET " + name; } set (name, v) { return "SET " + name + ":" + v; } }\n' +
      'class Gauge extends Named {\n' +
      '  static get properties () {\n' +
      '    return {\n' +
      '      level: {\n' +
      '        get () { if (this.stops) { this.stops--; debugger; } return this._state.level; },\n' +
      '        set (v) { if (this.stops) { this.stops--; debugger; } this._state.level = v; this.scaled = v * 2; }\n' +
      '      }\n' +
      '    };\n' +
      '  }\n' +
      '}\n' +
      'export const scenarios = {\n' +
      '  getter: () => { const g = new Gauge(); g._state = { level: 3 }; g.stops = 1; return g.level; },\n' +
      '  setter: () => { const g = new Gauge(); g._state = { level: 0 }; g.stops = 1; g.level = 5; return g.scaled; }\n' +
      '};\n';
    const edited = source.replace('return this._state.level;', 'return this._state.level * factor;')
      .replace('this.scaled = v * 2;', 'this.scaled = v * 3;');
    const removedGetter = source.replace(
      'get () { if (this.stops) { this.stops--; debugger; } return this._state.level; },\n', '');
    const removedProperty = source.replace(/level: \{[\s\S]*?\n      \}/, '');
    await file.write(source);
    try {
      const {scenarios} = await System.import(file.url), results = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(results)) {
        for (const name of ['getter', 'setter']) {
          for (const [action, edit] of [['restartFrame', false], ['applySavedMethod', false], ['restartFrame', true], ['applySavedMethod', true]]) {
            await mod.changeSource(source, {doSave: false});
            const pending = scenarios[name](), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            if (edit) await mod.changeSource(edited, {doSave: false});
            let result, failure;
            try { result = await stopped[action](); } catch (error) { failure = error.message.split(':')[0]; }
            for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
            callbacks.onComplete(result?.isContinuation ? undefined : result);
            outcomes.push([name, action, edit, failure || await Promise.resolve(pending).catch(error => 'rejected: ' + error.message)]);
          }
        }
      }
      const expected = [
        ['getter', 'restartFrame', false, 3], ['getter', 'applySavedMethod', false, 3],
        ['getter', 'restartFrame', true, 300], ['getter', 'applySavedMethod', true, 300],
        ['setter', 'restartFrame', false, 10], ['setter', 'applySavedMethod', false, 10],
        ['setter', 'restartFrame', true, 15], ['setter', 'applySavedMethod', true, 15]];
      expect(results, JSON.stringify(results)).deep.equals({live: expected, restored: expected});

      // Removing the custom getter (falling back to auto-generated getter) or removing the property refuses cleanly.
      const refusal = 'The debugger cannot find the saved source of the selected frame, which runs the getter of the managed property level';
      for (const variant of [removedGetter, removedProperty]) {
        for (const kind of ['live', 'restored']) {
          for (const action of ['restartFrame', 'applySavedMethod']) {
            await mod.changeSource(source, {doSave: false});
            const pending = scenarios.getter(), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            await mod.changeSource(variant, {doSave: false});
            let failure;
            try { await stopped[action](); } catch (error) { failure = error.message.split(':')[0]; }
            callbacks.onCancel();
            await pending;
            expect(failure, `${kind} ${action}`).equals(refusal);
          }
        }
      }
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('restarts and applies an inherited managed property accessor on a subclass when its declaring superclass is edited', async () => {
    const dir = 'local://closure-persistence/inherited-managed/';
    const baseFile = resource(dir + 'base.js'), subFile = resource(dir + 'sub.js');
    const baseMod = System.get('@lively-env').moduleEnv(baseFile.url), subMod = System.get('@lively-env').moduleEnv(subFile.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    const baseSource = 'export class Base {\n' +
      '  static get properties () {\n' +
      '    return {\n' +
      '      level: {\n' +
      '        defaultValue: 1,\n' +
      '        get () { if (this.stops) { this.stops--; debugger; } return this._state.level; },\n' +
      '        set (v) { if (this.stops) { this.stops--; debugger; } this._state.level = v; this.scaled = v * 2; }\n' +
      '      }\n' +
      '    };\n' +
      '  }\n' +
      '}\n';
    const baseEdited = baseSource.replace('return this._state.level;', 'return this._state.level + 10;')
      .replace('this.scaled = v * 2;', 'this.scaled = v * 5;');
    const subSource = 'import { Base } from "./base.js";\n' +
      'export class Sub extends Base {\n' +
      '  static get properties () { return { level: { defaultValue: 5 }, other: { defaultValue: 1 } }; }\n' +
      '}\n' +
      'export class SubOverride extends Base {\n' +
      '  static get properties () {\n' +
      '    return { level: { get () { if (this.stops) { this.stops--; debugger; } return this._state.level; } } };\n' +
      '  }\n' +
      '}\n' +
      'export const scenarios = {\n' +
      '  subGet: () => { const s = new Sub(); s._state = { level: 3 }; s.stops = 1; return s.level; },\n' +
      '  subSet: () => { const s = new Sub(); s._state = { level: 0 }; s.stops = 1; s.level = 4; return s.scaled; },\n' +
      '  overrideGet: () => { const s = new SubOverride(); s._state = { level: 3 }; s.stops = 1; return s.level; },\n' +
      '  overrideSet: () => { const s = new SubOverride(); s._state = { level: 0 }; s.stops = 1; s.level = 4; return s.scaled; }\n' +
      '};\n';
    const subEdited = subSource.replace('return this._state.level;', 'return this._state.level + 200;');
    await baseFile.write(baseSource);
    await subFile.write(subSource);
    try {
      const {scenarios} = await System.import(subFile.url), results = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(results)) {
        for (const [name, editMod, editedSource] of [
          ['subGet', baseMod, baseEdited],
          ['subSet', baseMod, baseEdited],
          ['overrideGet', subMod, subEdited],
          ['overrideSet', baseMod, baseEdited]
        ]) {
          for (const action of ['restartFrame', 'applySavedMethod']) {
            await baseMod.changeSource(baseSource, {doSave: false});
            await subMod.changeSource(subSource, {doSave: false});
            const pending = scenarios[name](), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            await editMod.changeSource(editedSource, {doSave: false});
            let result = await stopped[action]();
            for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
            callbacks.onComplete(result?.isContinuation ? undefined : result);
            outcomes.push([name, action, await pending]);
          }
        }
      }
      const expected = [
        ['subGet', 'restartFrame', 13], ['subGet', 'applySavedMethod', 13],
        ['subSet', 'restartFrame', 20], ['subSet', 'applySavedMethod', 20],
        ['overrideGet', 'restartFrame', 203], ['overrideGet', 'applySavedMethod', 203],
        ['overrideSet', 'restartFrame', 20], ['overrideSet', 'applySavedMethod', 20]];
      expect(results, JSON.stringify(results)).deep.equals({live: expected, restored: expected});
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await subMod.unload();
      await baseMod.unload();
      await resource(dir).remove();
    }
  });

  it('restarts and applies a managed property setter wrapped by enforceNumericConstraints in a live and a restored stop', async () => {
    const file = resource('local://closure-persistence/constrained-managed.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    const source = 'class Meter {\n' +
      '  static get properties () {\n' +
      '    return {\n' +
      '      level: {\n' +
      '        enforceNumericConstraints: true, min: 0, max: 10,\n' +
      '        set (v) { if (this.stops) { this.stops--; debugger; } this._state.level = v * 2; }\n' +
      '      }\n' +
      '    };\n' +
      '  }\n' +
      '}\n' +
      'export function assign () { const m = new Meter(); m._state = { level: 0 }; m.stops = 1; m.level = 50; return m; }\n';
    const edited = source.replace('this._state.level = v * 2;', 'this._state.level = v * 3;');
    await file.write(source);
    try {
      const {assign} = await System.import(file.url), results = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(results)) {
        for (const [action, edit] of [['restartFrame', false], ['applySavedMethod', false], ['restartFrame', true], ['applySavedMethod', true]]) {
          await mod.changeSource(source, {doSave: false});
          assign();
          const {continuation, callbacks} = stops.shift();
          const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
          if (edit) await mod.changeSource(edited, {doSave: false});
          let result = await stopped[action]();
          for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
          callbacks.onComplete(result?.isContinuation ? undefined : result);
          outcomes.push([action, edit, stopped.currentFrame.getThis()._state.level]);
        }
      }
      const expected = [['restartFrame', false, 20], ['applySavedMethod', false, 20], ['restartFrame', true, 30], ['applySavedMethod', true, 30]];
      expect(results, JSON.stringify(results)).deep.equals({live: expected, restored: expected});
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('handles string-literal "set up" methods, plain object get methods, non-intercepted get methods and local-class managed properties without misclassification', async () => {
    const dir = 'local://closure-persistence/accessor-edge-cases/';
    const file = resource(dir + 'edge.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const plainFile = resource(dir + 'plain.js'), plainMod = System.get('@lively-env').moduleEnv(plainFile.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    const plainSource = 'export class Direct { get (k) { return "plain " + k; } }\n';
    const plainEdited = plainSource.replace('"plain " + k', '"edited plain " + k');
    const source = 'import { Direct } from "./plain.js";\n' +
      'class Named { get (name) { return "GET " + name; } }\n' +
      'class Literal {\n' +
      '  "set up" () { debugger; return "old setup"; }\n' +
      '  set up (v) { this._up = v; }\n' +
      '  get "get down" () { debugger; return "old down"; }\n' +
      '}\n' +
      'export const cache = { get (k) { debugger; return "old " + k; } };\n' +
      'export const scenarios = {\n' +
      '  setUp: () => new Literal()["set up"](),\n' +
      '  getDown: () => new Literal()["get down"],\n' +
      '  cacheGet: () => cache.get("a"),\n' +
      '  stepIntoDirect: () => { const d = new Direct(); debugger; return d.get("z"); },\n' +
      '  localManaged: () => {\n' +
      '    class Local extends Named {\n' +
      '      static get properties () { return { level: { get () { debugger; return 7; } } }; }\n' +
      '    }\n' +
      '    return new Local().level;\n' +
      '  }\n' +
      '};\n';
    const edited = source.replace('"old setup"', '"new setup"').replace('"old down"', '"new down"')
      .replace('"old " + k', '"edited " + k').replace('return 7;', 'return 9;');
    await plainFile.write(plainSource);
    await file.write(source);
    try {
      const exports = await System.import(file.url);
      // 1. String-literal "set up" () {} and get "get down" () {} (live and restored).
      const literalResults = {live: [], restored: []};
      for (const [kind, outcomes] of Object.entries(literalResults)) {
        for (const name of ['setUp', 'getDown']) {
          for (const action of ['restartFrame', 'applySavedMethod']) {
            await mod.changeSource(source, {doSave: false});
            const pending = exports.scenarios[name](), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            await mod.changeSource(edited, {doSave: false});
            let result = await stopped[action]();
            for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
            callbacks.onComplete(result?.isContinuation ? undefined : result);
            outcomes.push([name, action, await pending]);
          }
        }
      }
      const expectedLiteral = [
        ['setUp', 'restartFrame', 'new setup'], ['setUp', 'applySavedMethod', 'new setup'],
        ['getDown', 'restartFrame', 'new down'], ['getDown', 'applySavedMethod', 'new down']];
      expect(literalResults).deep.equals({live: expectedLiteral, restored: expectedLiteral});

      // 2. Plain object { get (k) {} }: patched in place applies; module re-eval reports closure/function error (not managed property).
      await mod.changeSource(source, {doSave: false});
      {
        const pending = exports.scenarios.cacheGet(), {continuation, callbacks} = stops.shift();
        mod.recorder.cache.get = function get (k) { return 'patched ' + k; };
        let result = await continuation.restartFrame();
        while (result?.isContinuation) result = await result.resume();
        callbacks.onComplete(result);
        expect(await pending).equals('patched a');
      }
      await mod.changeSource(source, {doSave: false});
      {
        const pending = exports.scenarios.cacheGet(), {continuation, callbacks} = stops.shift();
        await mod.changeSource(edited, {doSave: false});
        let failure = '';
        try { await continuation.applySavedMethod(); } catch (error) { failure = error.message; }
        callbacks.onCancel();
        await pending;
        expect(failure).includes('closure or a function');
        expect(failure).not.includes('managed property');
      }

      // 3. Step Into non-intercepted class method named get(k) applies saved edit.
      await plainMod.changeSource(plainSource, {doSave: false});
      await mod.changeSource(source, {doSave: false});
      for (const action of ['restartFrame', 'applySavedMethod']) {
        await plainMod.changeSource(plainSource, {doSave: false});
        const pending = exports.scenarios.stepIntoDirect(), {continuation, callbacks} = stops.shift();
        const entered = await (await continuation.stepOver()).stepInto();
        await plainMod.changeSource(plainEdited, {doSave: false});
        let result = await entered[action]();
        for (let steps = 0; result?.isContinuation && !result.exception && steps < 5; steps++) result = await result.resume();
        callbacks.onComplete(result?.isContinuation ? undefined : result);
        expect(await pending, action).equals('edited plain z');
      }

      // 4. Local-class managed property: leniently serializes and refuses after edit without falling back to Named#get.
      const refusal = 'The debugger cannot find the saved source of the selected frame, which runs the getter of the managed property level';
      for (const kind of ['live', 'restored']) {
        for (const action of ['restartFrame', 'applySavedMethod']) {
          await mod.changeSource(source, {doSave: false});
          const pending = exports.scenarios.localManaged(), {continuation, callbacks} = stops.shift();
          const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
          await mod.changeSource(edited, {doSave: false});
          let failure;
          try { await stopped[action](); } catch (error) { failure = error.message.split(':')[0]; }
          callbacks.onCancel();
          await pending;
          expect(failure, `${kind} ${action}`).equals(refusal);
        }
      }
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await plainMod.unload();
      await resource(dir).remove();
    }
  });

  it('handles mixin-class managed properties without serialization crashes or stale execution after edits', async () => {
    const file = resource('local://closure-persistence/mixin-managed.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    const source = 'class Named { get (name) { return "NAMED:" + name; } }\n' +
      'const AnonMixin = Base => class extends Base {\n' +
      '  static get properties () {\n' +
      '    return { level: { get () { if (this.stops) { this.stops--; debugger; } return this._state.level; } } };\n' +
      '  }\n' +
      '};\n' +
      'const NamedMixin = Base => class Mixed extends Base {\n' +
      '  static get properties () {\n' +
      '    return { level: { get () { if (this.stops) { this.stops--; debugger; } return this._state.level + 1; } } };\n' +
      '  }\n' +
      '};\n' +
      'export class AnonWidget extends AnonMixin(Named) {}\n' +
      'export class NamedWidget extends NamedMixin(Named) {}\n' +
      'export const scenarios = {\n' +
      '  anon: () => { const w = new AnonWidget(); w._state = { level: 3 }; w.stops = 1; return w.level; },\n' +
      '  named: () => { const w = new NamedWidget(); w._state = { level: 3 }; w.stops = 1; return w.level; }\n' +
      '};\n';
    const edited = source.replace('return this._state.level;', 'return this._state.level + 100;')
      .replace('return this._state.level + 1;', 'return this._state.level + 200;');
    await file.write(source);
    try {
      const {scenarios} = await System.import(file.url);
      const refusal = 'The debugger cannot find the saved source of the selected frame, which runs the getter of the managed property level';
      for (const sc of ['anon', 'named']) {
        for (const kind of ['live', 'restored']) {
          for (const action of ['restartFrame', 'applySavedMethod']) {
            await mod.changeSource(source, {doSave: false});
            const pending = scenarios[sc](), {continuation, callbacks} = stops.shift();
            const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
            await mod.changeSource(edited, {doSave: false});
            let failure;
            try { await stopped[action](); } catch (error) { failure = error.message.split(':')[0]; }
            callbacks.onCancel();
            await pending;
            expect(failure, `${sc} ${kind} ${action}`).equals(refusal);
          }
        }
      }
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('keeps unchanged inherited accessors intact and applies edits across super.properties, helper descriptors and cache invalidation', async () => {
    const dir = 'local://closure-persistence/managed-properties-patterns/';
    const baseFile = resource(dir + 'base.js'), subFile = resource(dir + 'sub.js'), helperFile = resource(dir + 'helper.js');
    const baseMod = System.get('@lively-env').moduleEnv(baseFile.url);
    const subMod = System.get('@lively-env').moduleEnv(subFile.url);
    const helperMod = System.get('@lively-env').moduleEnv(helperFile.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    const baseSource = 'export class Base {\n' +
      '  static get properties () {\n' +
      '    return { level: { get () { if (this.stops) { this.stops--; debugger; } return this._state.level; } } };\n' +
      '  }\n' +
      '}\n' +
      'export function runBase () { const b = new Base(); b._state = { level: 3 }; b.stops = 1; return b.level; }\n';
    const baseEdited = baseSource.replace('return this._state.level;', 'return this._state.level + 100;');
    const subSource = 'import { Base } from "./base.js";\n' +
      'export class PlainSub extends Base { static get properties () { return { other: { defaultValue: 1 } }; } }\n' +
      'export class SpreadSub extends Base { static get properties () { return { ...super.properties, extra: { defaultValue: 2 } }; } }\n' +
      'export function runPlain () { const s = new PlainSub(); s._state = { level: 3 }; s.stops = 1; return s.level; }\n' +
      'export function runSpread () { const s = new SpreadSub(); s._state = { level: 3 }; s.stops = 1; return s.level; }\n';
    const helperSource = 'function makeLevelProp () {\n' +
      '  return { get () { if (this.stops) { this.stops--; debugger; } return this._state.level; } };\n' +
      '}\n' +
      'export class HelperGauge { static get properties () { return { level: makeLevelProp() }; } }\n' +
      'export function runHelper () { const g = new HelperGauge(); g._state = { level: 3 }; g.stops = 1; return g.level; }\n';
    const helperEdited = helperSource.replace('return this._state.level;', 'return this._state.level + 50;');
    await baseFile.write(baseSource);
    await subFile.write(subSource);
    await helperFile.write(helperSource);
    try {
      const {PlainSub, SpreadSub, runPlain, runSpread} = await System.import(subFile.url);
      const {Base, runBase} = baseMod.recorder;
      const {HelperGauge, runHelper} = await System.import(helperFile.url);
      const sym = Symbol.for('lively-managed-property-accessor');
      const getDesc = klass => Object.getOwnPropertyDescriptor(klass.prototype, 'level').get;
      expect(Object.prototype.hasOwnProperty.call(getDesc(PlainSub), '_cachedAst')).equals(false);
      expect(Object.prototype.hasOwnProperty.call(getDesc(SpreadSub), '_cachedAst')).equals(false);
      expect(Object.prototype.hasOwnProperty.call(getDesc(HelperGauge), '_cachedAst')).equals(false);
      expect(getDesc(SpreadSub)[sym].owner).equals(Base);

      // Unchanged PlainSub keeps frame.func identical in live and restored stops.
      for (const kind of ['live', 'restored']) {
        const pending = runPlain(), {continuation, callbacks} = stops.shift();
        const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
        const prevFunc = stopped.currentFrame.func;
        await stopped.applySavedMethod();
        expect(stopped.currentFrame.func === prevFunc, `unchanged ${kind}`).equals(true);
        let result = await stopped.resume();
        while (result?.isContinuation) result = await result.resume();
        callbacks.onComplete(result);
        expect(await pending).equals(3);
      }

      // SpreadSub (...super.properties) applies edit when Base is edited in another module.
      {
        const pending = runSpread(), {continuation, callbacks} = stops.shift();
        await baseMod.changeSource(baseEdited, {doSave: false});
        let result = await (await continuation.applySavedMethod()).resume();
        while (result?.isContinuation) result = await result.resume();
        callbacks.onComplete(result);
        expect(await pending).equals(103);
      }

      // Helper-built descriptor applies edit in live and restored stops.
      for (const kind of ['live', 'restored']) {
        await helperMod.changeSource(helperSource, {doSave: false});
        const pending = runHelper(), {continuation, callbacks} = stops.shift();
        const stopped = kind === 'restored' ? roundTrip(continuation) : continuation;
        await helperMod.changeSource(helperEdited, {doSave: false});
        let result = await (await stopped.applySavedMethod()).resume();
        while (result?.isContinuation) result = await result.resume();
        callbacks.onComplete(result);
        expect(await pending, `helper ${kind}`).equals(53);
      }

      // Cache invalidation on Base keeps non-debugger accessors so Apply Saved Method continues to work.
      await baseMod.changeSource(baseSource, {doSave: false});
      const cacheSym = Symbol.for('lively.classes-properties-and-settings');
      Base[cacheSym].classHierarchy = 'stale';
      new Base().propertiesAndPropertySettings();
      expect(Object.prototype.hasOwnProperty.call(getDesc(Base), '_cachedAst')).equals(false);
      {
        const pending = runBase(), {continuation, callbacks} = stops.shift();
        await baseMod.changeSource(baseEdited, {doSave: false});
        Base[cacheSym].classHierarchy = 'stale';
        new Base().propertiesAndPropertySettings();
        let result = await (await continuation.applySavedMethod()).resume();
        while (result?.isContinuation) result = await result.resume();
        callbacks.onComplete(result);
        expect(await pending).equals(103);
      }
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await subMod.unload();
      await baseMod.unload();
      await helperMod.unload();
      await resource(dir).remove();
    }
  });

  it('does not collide computed object-literal accessors with static getters on restartFrame', async () => {
    const file = resource('local://closure-persistence/computed-accessors.js'), mod = System.get('@lively-env').moduleEnv(file.url);
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    const source = 'const dynKey = "actualProp";\n' +
      'export const topObj = {\n' +
      '  stops: 0,\n' +
      '  get dynKey () { return "WRONG_STATIC"; },\n' +
      '  get [dynKey] () { if (this.stops) { this.stops--; debugger; } return "computed-ok"; },\n' +
      '  get undefined () { return "WRONG_UNDEFINED"; },\n' +
      '  get [Symbol.toStringTag] () { if (this.stops) { this.stops--; debugger; } return "symtag-ok"; }\n' +
      '};\n' +
      'export const scenarios = {\n' +
      '  compDyn: () => { topObj.stops = 1; return topObj[dynKey]; },\n' +
      '  compSymTag: () => { topObj.stops = 1; return topObj[Symbol.toStringTag]; }\n' +
      '};\n';
    await file.write(source);
    try {
      const {scenarios} = await System.import(file.url);
      for (const [name, expected] of [['compDyn', 'computed-ok'], ['compSymTag', 'symtag-ok']]) {
        const pending = scenarios[name](), {continuation, callbacks} = stops.shift();
        const ast = continuation.currentFrame.func.getAst();
        expect([ast.accessorKind, ast.accessorKey], name).deep.equals([undefined, undefined]);
        let result = await continuation.restartFrame();
        while (result?.isContinuation) result = await result.resume();
        callbacks.onComplete(result);
        expect(await pending, name).equals(expected);
      }
      expect(stops).length(0);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      await mod.unload();
      await file.remove();
    }
  });

  it('saves the classes and functions that the modules of saved frames hold by reference and warns about other functions', async () => {
    const dir = 'local://closure-persistence/held/', warn = console.warn, warnings = [];
    const runtime = installModuleDebugger(System), open = runtime.open, automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await resource(dir + 'dep.js').write('export function twice (x) { return x * 2; }\n' +
        'export class Base { constructor (name) { this.name = name; } hello () { return "hello " + this.name; } }\n' +
        'export const util = { twice: x => x * 2 };\n');
      await resource(dir + 'held.js').write('import { twice, Base, util } from "./dep.js";\n' +
        'class K { constructor (n) { this.n = n; } static make (n) { debugger; return new this(n).n; } }\n' +
        'function apply (cb, v) { debugger; return cb(v); }\n' +
        'export const scenarios = {\n' +
        '  localClass: () => { const C = K; debugger; return new C(2).n; },\n' +
        '  importedFunction: () => { const f = twice; debugger; return f(4); },\n' +
        '  importedClass: () => { const B = Base; debugger; return new B("x").hello(); },\n' +
        '  staticReceiver: () => K.make(3),\n' +
        '  functionArgument: () => apply(twice, 5),\n' +
        '  classArgument: () => apply(C => new C(1).n, K),\n' +
        '  nativeFunction: () => { const max = Math.max; debugger; return max(1, 2); },\n' +
        '  boundArgument: () => apply(twice.bind(null), 3),\n' +
        '  nativeCallback: () => { const f = util.twice; debugger; return f(4); },\n' +
        '  resolver: () => new Promise(resolve => { debugger; resolve(6); })\n' +
        '};\n');
      const {scenarios} = await System.import(dir + 'held.js'), results = {};
      for (const [name, scenario] of Object.entries(scenarios)) {
        const pending = scenario(), {continuation, callbacks} = stops.shift();
        // The module has no explicitly enabled interception: an exception after Proceed passes to the caller.
        const result = roundTrip({continuation}).continuation.resume();
        results[name] = result?.isThrowCompletion ? result.error.constructor.name : result;
        callbacks.onComplete(await continuation.resume());
        await pending;
      }
      expect(results).deep.equals({localClass: 2, importedFunction: 8, importedClass: 'hello x', staticReceiver: 3, functionArgument: 10,
        classArgument: 1, nativeFunction: 'TypeError', boundArgument: 'TypeError', nativeCallback: 'TypeError', resolver: 'TypeError'});
      const unsaved = warnings.filter(warning => /of a saved frame holds/.test(warning)).map(warning => warning.match(/: (.*) of a saved/)[1]);
      expect(unsaved).deep.equals(['the variable max', 'the variable cb', 'the variable f', 'the variable resolve']);
    } finally {
      console.warn = warn;
      runtime.open = open;
      System.debuggerInterception = automatic;
      for (const name of ['held.js', 'dep.js']) await System.get('@lively-env').moduleEnv(dir + name).unload();
      await resource(dir).remove();
    }
  });

  it('restores the own name of a recursive top-level function of a module without interception in its saved frame', async () => {
    const dir = 'local://closure-persistence/own-name/', runtime = installModuleDebugger(System), open = runtime.open;
    const automatic = System.debuggerInterception, stops = [];
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    System.debuggerInterception = true;
    try {
      await resource(dir + 'depth.js').write('export function depth (n) { return n > 0 ? depth(n - 1) + 1 : 0; }\n');
      await resource(dir + 'caller.js').write('import { depth } from "./depth.js";\nexport function measure () { debugger; return depth(2); }\n');
      const {measure} = await System.import(dir + 'caller.js'), pending = measure(), {continuation, callbacks} = stops.shift();
      const entered = await (await continuation.stepOver()).stepInto();
      expect([System.get('@lively-env').moduleEnv(dir + 'depth.js').debuggingEnabled, entered.currentFrame.func.name()]).deep.equals([false, 'depth']);
      expect(roundTrip({entered}).entered.resume()).equals(2);
      callbacks.onComplete(await entered.resume());
      expect(await pending).equals(2);
    } finally {
      runtime.open = open;
      System.debuggerInterception = automatic;
      for (const name of ['caller.js', 'depth.js']) await System.get('@lively-env').moduleEnv(dir + name).unload();
      await resource(dir).remove();
    }
  });

  it('saves a pending await as a checkpoint and accepts its result without issuing the operation twice', () => {
    const receiver = {calls: 0, later () { this.calls++; return new Promise(() => {}); }};
    const stopped = run(fn('async function task() { debugger; let value = await this.later(); return value + this.calls; }'), null, [],
      {this: receiver});
    let pending;
    try { new Interpreter({captureErrors: true}).runFromPC(stopped.currentFrame); } catch (error) {
      pending = Continuation.fromUnwindException(error);
    }
    expect(pending.reason).equals('await');
    const restored = deserialize(serialize(pending));
    expect([restored.reason, restored.error, restored.currentFrame.getThis().calls]).deep.equals(['await', undefined, 1]);
    restored.supplyAwaitResult(5);
    expect(restored.resume()).equals(6);
  });

  it('restores receivers, shared closure cells and computed effects through the existing serializer', () => {
    const receiver = {visits: 0, total: 0};
    const stopped = run(fn('function task() { this.visits++; let value = 2; const receiver = this; let read = () => value; debugger;' +
      ' receiver.total = read(); return receiver.total; }'), null, [], {this: receiver});
    const restored = deserialize(serialize({receiver, stopped})), frame = restored.stopped.currentFrame;
    expect(frame.getThis()).equals(restored.receiver);
    expect(restored.receiver.visits).equals(1);
    frame.getScope().findScope('value').scope.set('value', 7);
    expect(frame.lookup('read')()).equals(7);
    expect(() => frame.getScope().findScope('receiver').scope.set('receiver', {})).to.throw(TypeError);
    expect(restored.stopped.resume()).equals(7);
    expect(restored.receiver).deep.equals({visits: 1, total: 7});
  });

  it('captures only used lexical values in rewritten closures and keeps created closures collectable', async () => {
    const unused = {secret: true}, rewritten = stackCaptureMode(fn('() => 3'), {this: unused, arguments: [unused]});
    const make = stackCaptureMode(fn('function make() { return [() => 3, () => this.value]; }'));
    for (const callback of [rewritten, make.call({})[0]]) {
      expect([owns(callback, '_lexicalThis'), owns(callback, '_lexicalArguments')], 'unused lexical values are not retained')
        .deep.equals([false, false]);
      expect(callback()).equals(3);
    }
    const weak = (() => {
      const receiver = {value: 7}, callback = make.call(receiver)[1];
      expect(callback()).equals(7);
      return [new WeakRef(callback), new WeakRef(receiver)];
    })();
    await collectGarbage();
    expect(weak.map(ref => ref.deref()), 'the AST registry retains neither the finished closure nor its receiver')
      .deep.equals([undefined, undefined]);
  });

  it('keeps no block scope of an error that a rewritten catch took', async () => {
    let block;
    const {returnValue: error} = run(fn('function task(track) { try { { let big = track({payload: "big"}); null.missing; } }' +
      ' catch (error) { return error; } }'), null, [value => { block = new WeakRef(value); return value; }]);
    expect(error).instanceOf(TypeError);
    await collectGarbage();
    expect(block.deref(), 'the caught error does not retain the bindings of the block that threw it').equals(undefined);
  });

  it('interns rewritten code across transient closures without sharing captures', () => {
    const registry = getCurrentASTRegistry();
    let firstAst, length;
    for (let i = 0; i < 100; i++) {
      const closure = asRewrittenClosure(fn('function read() { return value; }'), {value: i}, registry);
      expect(closure.getRewrittenFunc()(), 'cached code uses this invocation binding').equals(i);
      if (!i) { firstAst = closure.originalAst; length = registry['[runtime]'].length; }
      expect(closure.originalAst, 'equivalent runtime code reuses its parsed AST').equals(firstAst);
      expect(registry['[runtime]'].length, 'repeated code does not grow the AST registry').equals(length);
    }
    expect(asRewrittenClosure(fn('function read() { return value; }'), {value: 7, other: 1}, registry).getRewrittenFunc()()).equals(7);
  });

  it('reclaims transient runtime AST slots and reuses them without losing live code', async () => {
    const previous = getCurrentASTRegistry(), registry = {};
    setCurrentASTRegistry(registry);
    try {
      const live = stackCaptureMode(fn('function live() { return 7; }'), {}, registry);
      const compile = start => {
        for (let i = start; i < start + 300; i++) stackCaptureMode(fn('function transient() { return ' + i + '; }'), {}, registry);
      };
      compile(0);
      const size = registry['[runtime]'].length;
      await collectGarbage();
      expect(registry['[runtime]'].filter(Boolean).length, 'dead runtime ASTs leave the registry').lessThan(10);
      compile(300);
      expect(registry['[runtime]'].length, 'new code reuses dead registry slots').at.most(size + 2);
      expect(live(), 'live rewritten code keeps its AST slots').equals(7);
    } finally { setCurrentASTRegistry(previous); }
  });
});
