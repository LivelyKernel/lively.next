/* global System, describe, beforeEach, afterEach, it */
import { expect } from 'mocha-es6';
import { resource } from 'lively.resources';
import { runEval } from 'lively.vm';
import { prepareSystem } from './helpers.js';
import module, { updateBundledModules } from '../src/module.js';
import { removeSystem, prepareSystem as reinitializeSystem } from '../src/system.js';
import { registerPackage, importPackage, reloadPackage } from '../src/packages/package.js';
import { installModuleDebugger } from '../../lively.context/lib/module-debugger.js';
import { runWithCapturedBindings } from '../../lively.context/lib/stackReification.js';
import { getCurrentASTRegistry, setCurrentASTRegistry } from '../../lively.context/lib/rewriter.js';
import { UnwindException } from '../../lively.context/lib/exception.js';
import { collectGarbage } from '../../lively.context/tests/helpers.js';
import { serialize, deserialize, ObjectPool } from '../../lively.serializer2/index.js';

const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const ticks = async (done, count = 100) => { for (let i = 0; i < count && !done(); i++) await Promise.resolve(); };
const pause = 'export function task(pause) { if (pause) debugger; return 3; }';
const stop = ' export function stop() { debugger; }';
const failing = value => 'export const failure = ' + value + '; export function fail() { throw failure; }';

describe('module debugger interception', function () {
  this.timeout(30000);
  const dir = 'local://debugger-interception/', id = dir + 'task.js', stops = [];
  let S, warnings, warn;
  /** Writes `source` as module `name` of the intercepting system, optionally retaining closures or enabling debugging first. */
  const load = async (source, {retain, debug, name = id} = {}) => {
    if (retain) module(S, name).retainRuntimeClosures = true;
    if (debug) await module(S, name).setDebuggingEnabled(true);
    await resource(name).write(source);
    return S.import(name);
  };
  /** Resumes the oldest stop; a further stop stays queued, a result completes the native caller. */
  const proceed = async () => {
    const stop = stops.shift(), result = await stop.continuation.resume();
    if (result?.isContinuation) stops.push({...stop, continuation: result}); else stop.callbacks.onComplete(result);
    return result;
  };
  /** Expects one stop for `pending`, then `value` (deep equal for plain objects) from resuming it and from the native caller. */
  const expectStop = async (pending, value) => {
    await ticks(() => stops.length);
    expect(stops).length(1);
    for (const result of [await proceed(), await pending]) {
      if (value?.constructor === Object) expect(result).deep.equals(value); else expect(result).equals(value);
    }
  };
  const record = (continuation, callbacks) => stops.push({continuation, callbacks});
  /** Prepares the intercepting system, also as a later session of the same page. */
  const prepareInterceptingSystem = () => {
    S = prepareSystem('debugger-interception', dir);
    S.debuggerInterception = true;
    installModuleDebugger(S, {open: record});
  };
  beforeEach(() => {
    prepareInterceptingSystem();
    warnings = []; warn = console.warn; console.warn = (...args) => warnings.push(args);
  });
  afterEach(async () => {
    console.warn = warn;
    for (const stop of stops.splice(0)) stop.callbacks.onCancel();
    removeSystem('debugger-interception');
    await resource(dir).remove();
  });

  it('has no eager context dependency, ignores debugger in strings and comments and loads such modules without the context', async () => {
    const imports = await module(System, System.decanonicalize('lively.modules/src/module.js')).imports();
    expect(imports.filter(entry => /lively\.context/.test(entry.fromModule)), 'no static import evaluates lively.context').length(0);
    const plainDir = 'local://lazy-debugger-boot/', plain = prepareSystem('lazy-debugger-boot', plainDir);
    plain.debuggerInterception = true;
    try {
      await resource(plainDir + 'plain.js').write('export function task() { /* debugger; */ return "debugger;"; }');
      expect((await plain.import(plainDir + 'plain.js')).task()).equals('debugger;');
      expect(module(plain, plainDir + 'plain.js').debuggingEnabled).equals(false);
      expect(Object.keys(plain.get('@lively-env').loadedModules).filter(id => /lively\.context/.test(id))).length(0);
      expect(plain.get('@lively-env').moduleDebugger, 'no debugger runtime is installed').equals(undefined);
    } finally { removeSystem('lazy-debugger-boot'); await resource(plainDir).remove(); }
  });

  it('does not enable interception just because a loading-screen world exists', async () => {
    const world = S.global.$world;
    delete S.debuggerInterception;
    S.global.$world = {isWorld: true};
    try {
      expect([(await load(pause)).task(false), module(S, id).debuggingEnabled]).deep.equals([3, false]);
    } finally { S.global.$world = world; }
  });

  it('initializes interception without importing its dependencies during module translation', async () => {
    const systemImport = S.import;
    delete S.get('@lively-env').moduleDebugger;
    S.import = function (name, ...args) {
      const message = 'Importing the debugger during translation can deadlock its dependencies';
      if (name === 'lively.context/lib/module-debugger.js') throw new Error(message);
      return systemImport.call(this, name, ...args);
    };
    let task;
    try { ({task} = await load(pause)); } finally { S.import = systemImport; }
    installModuleDebugger(S, {open: record});
    expect(task(false)).equals(3);
    await expectStop(task(true), 3);
  });

  // Each module declares classes with `shape` and a debugger statement, so that it is compiled for debugging. A class
  // with methods of computed keys warns once that they run natively.
  for (const [shape, source, read, expected, warned = 0] of [
    ['private fields', 'export class A { #x = 2; get() { return this.#x; } }', ({A}) => new A().get(), 2],
    ['private accessors', 'export class A { #v = 1; get #x() { return this.#v + 4; } set #x(value) { this.#v = value; }' +
      ' read() { this.#x = 2; return this.#x; } }', ({A}) => new A().read(), 6],
    ['private methods', 'export class A { m() { return this.#m() + 1; } #m() { return 1; } }', ({A}) => new A().m(), 2],
    ['private static members', 'export class A { static #x = 2; static #twice() { return A.#x * 2; } static get() { return A.#twice(); } }',
      ({A}) => A.get(), 4],
    ['private brand checks', 'export class A { #x = 2; static #s; static has(o) { return #x in o; } static isA(o) { return #s in o; } }' +
      ' export class B { #x = 3; }', ({A, B}) => [A.has(new A()), A.has(new B()), A.has({_x: 1}), A.has({}), A.isA(A), A.isA(B)],
    [true, false, false, false, true, false]],
    ['anonymous default classes', 'export default class { m() { return 1; } }', exports => new exports.default().m(), 1],
    ['static fields and blocks', 'class Base { static base() { return 1; } } export class A extends Base { static x = 3;' +
      ' static y = this.x + 1; static { A.z = this.y * 2 + super.base(); } }', ({A}) => [A.x, A.y, A.z, Object.hasOwn(new A(), 'x')],
    [3, 4, 9, false]],
    ['computed accessor keys', 'const key = Symbol.for("lively-test-key"); export class A { get [key]() { return 5; } }',
      ({A}) => new A()[Symbol.for('lively-test-key')], 5, 1],
    ['computed method keys', 'import { sym, name } from "./keys.js"; export class A { [sym]() { return 1; } static [name]() { return 2; } }',
      ({A}) => [typeof A.prototype[Symbol.for('lively-test-key')], Object.hasOwn(A.prototype, 'sym'), A.dyn(), A.name], ['function', false, 2, 'A'], 1],
    ['computed generator keys of a block-scoped variable', 'export let A; { const s = Symbol.iterator; A = class { *[s]() { yield 1; } }; }',
      ({A}) => [...new A()], [1], 1],
    // The function with the class runs natively and warns; the class warns about its methods with computed keys.
    ['computed keys of the this and arguments around a class', 'export function make() { class Inner {' +
      ' [this.key]() { return 2; } [arguments[0]]() { return 3; } static [this.key + 2] = 4; } return [new Inner().dyn(), new Inner().arg(), Inner.dyn2]; }',
    ({make}) => make.call({key: 'dyn'}, 'arg'), [2, 3, 4], 2],
    ['computed field keys', 'let i = 0; export class A { ["f" + i++] = 1; static ["s" + i++] = 2; } export const count = () => i;',
      ({A, count}) => [Object.keys(new A()), Object.keys(new A()), Object.hasOwn(A, 's1'), count()], [['f0'], ['f0'], true, 2]],
    ['computed super member keys', 'class B { v() { return 2; } get w() { return 3; } set w(x) { this.x = x; } }' +
      ' export class A extends B { m(k, j) { super[j] = 4; return [super[k](), super[j], super[Symbol.for("lively-test-key")], this.x]; } }',
    ({A}) => new A().m('v', 'w'), [2, 3, undefined, 4]]
  ]) {
    it(`compiles ${shape} of a module with a debugger statement`, async () => {
      await resource(dir + 'keys.js').write('export const sym = Symbol.for("lively-test-key"); export const name = "dyn";');
      const exports = await load(source + stop);
      expect([read(exports), module(S, id).debuggingEnabled, warnings.length]).deep.equals([expected, true, warned]);
    });
  }

  it('runs class methods with computed keys natively and names them in one warning', async () => {
    const {A} = await load('const k = "run"; export class A { [k](x) { if (x) debugger; return "computed " + x; }' +
      ' plain(x) { if (x) debugger; return "plain " + x; } *[Symbol.iterator]() { debugger; yield 1; } static [k + 2]() { debugger; return 2; } }');
    expect([new A().run(1), [...new A()], A.run2(), stops.length, warnings.length]).deep.equals(['computed 1', [1], 2, 0, 1]);
    expect(warnings[0][0]).includes(`class A in ${id} with computed keys run without debugger interception: [k], [Symbol.iterator], static [k + 2]`);
    await expectStop(new A().plain(1), 'plain 1');
  });

  it('keeps the static fields of a class compiled for debugging when the module of its superclass changes', async () => {
    const base = dir + 'base.js';
    await load('export class Base { value() { return 1; } }', {name: base});
    const {A} = await load('import { Base } from "./base.js"; export class A extends Base { static x = 3; }' + stop);
    await module(S, base).changeSource('export class Base { value() { return 2; } }', {doSave: false});
    expect([A.x, new A().value()]).deep.equals([3, 2]);
  });

  // The subclass module is debugged by automatic interception or by its toggle, or is not debugged.
  for (const mode of ['automatic interception', 'the module toggle', 'no interception']) {
    it(`keeps the methods of a subclass with ${mode} when the module of its superclass changes`, async () => {
      const base = dir + 'base.js', debugged = mode !== 'no interception';
      S.debuggerInterception = mode === 'automatic interception';
      await load('export class Base { value() { return 1; } }', {name: base});
      const {A} = await load('import { Base } from "./base.js"; export class A extends Base { m(pause) { if (pause) debugger; return this.value(); } }');
      if (mode === 'the module toggle') await module(S, id).setDebuggingEnabled(true);
      await module(S, base).changeSource('export class Base { value() { return 2; } }', {doSave: false});
      expect([new A().m(false), !!A.prototype.m[Symbol.for('lively-debug-interception')], module(S, id).debuggingEnabled])
        .deep.equals([2, debugged, debugged]);
      if (debugged) await expectStop(new A().m(true), 2);
    });
  }

  for (const automatic of [true, false]) {
    it(`records private methods under their lowered names with ${automatic ? 'automatic interception' : 'the module toggle'}`, async () => {
      const methods = ['m() { return this.#m() + 1; }', '#m() { debugger; return 1; }'];
      S.debuggerInterception = automatic;
      const {A} = await load(`export class A { ${methods.join(' ')} }`);
      if (!automatic) await module(S, id).setDebuggingEnabled(true);
      const location = func => { const { moduleSource, start, end } = func[Symbol.for('lively-object-meta')]; return moduleSource.slice(start, end); };
      const intercepted = func => !!func[Symbol.for('lively-debug-interception')];
      const {m, _m} = A.prototype;
      expect([[intercepted(m), location(m)], [intercepted(_m), location(_m)]]).deep.equals(methods.map(method => [true, method]));
      await expectStop(new A().m(), 2);
    });
  }

  for (const automatic of [true, false]) {
    it(`intercepts both accessors of a getter and setter pair with ${automatic ? 'automatic interception' : 'the module toggle'}`, async () => {
      S.debuggerInterception = automatic;
      const {A} = await load('export class A { get value() { debugger; return this.stored; } set value(value) { this.stored = value; } }');
      if (!automatic) await module(S, id).setDebuggingEnabled(true);
      const {get, set} = Object.getOwnPropertyDescriptor(A.prototype, 'value');
      expect([get, set].map(func => !!func[Symbol.for('lively-debug-interception')])).deep.equals([true, true]);
      const instance = new A();
      instance.value = 4;
      await expectStop(instance.value, 4);
    });
  }

  for (const [kind, closure] of [['an arrow function', 'value => { debugger; return #x in value; }'],
    ['a function expression', 'function (value) { debugger; return #x in value; }']]) {
    it(`checks private brands in ${kind} of a method that stops`, async () => {
      const {A} = await load(`export class A { #x = 1; static check() { return ${closure}; } }`), check = A.check();
      await expectStop(check(new A()), true);
      await expectStop(check({_x: 1}), false);
    });
  }

  it('compiles private fields of an edit after the module toggle', async () => {
    const {A} = await load('export class A { #x = 2; get() { return this.#x; } }'), mod = module(S, id);
    await mod.setDebuggingEnabled(true);
    await mod.changeSource('export class A { #x = 2; get() { return this.#x * 5; } }', {doSave: false});
    expect([new A().get(), S.get(id).A === A, warnings.length]).deep.equals([10, true, 0]);
  });

  /** The module source that the current node of `frame` and, with `whole`, the function of `frame` span. */
  const writtenAt = (frame, whole) => {
    const {moduleSource, start, end} = frame.func.runtimeObjectMeta, pc = frame.getPC();
    return whole ? moduleSource.slice(start, end) : moduleSource.slice(start + pc.start, start + pc.end);
  };
  // Each module has a class or object method that stops; `call` runs it and completes with `value`.
  for (const [shape, source, call, value] of [
    ['an arrow returning a closure', 'export class K { s1(xs) { const fs = xs.map(x => () => x); debugger; return fs.map(f => f()); } }',
      ({K}) => new K().s1([1, 2]), [1, 2]],
    ['super calls and getters', 'class Base { greet(x) { return "b" + x; } get prop() { return 2; } }' +
      ' export class Sub extends Base { greet(x) { debugger; const r = super.greet(x); return r + "!" + super.prop; } }', ({Sub}) => new Sub().greet(1), 'b1!2'],
    ['a static super call', 'class Base { static s() { return 1; } } export class Sub extends Base { static s() { debugger; return super.s() + 1; } }',
      ({Sub}) => Sub.s(), 2],
    ['super after an await', 'class Base { v() { return 3; } } export class Sub extends Base { async v() { await Promise.resolve(); debugger;' +
      ' return super.v() * 2; } }', ({Sub}) => new Sub().v(), 6],
    ['private names', 'export class A { #x = 4; #m() { debugger; return this.#x; } m() { return this.#m() + 1; } }', ({A}) => new A().m(), 5],
    ['an object method', 'export const o = {m(a) { const f = () => a; debugger; return f() + 1; }};', ({o}) => o.m(2), 3],
    ['a constructor calling super', 'class Base { constructor(v) { this.v = v; } } export class Sub extends Base { constructor(v) { super(v); debugger;' +
      ' this.w = v * 2; } } export function make(v) { const sub = new Sub(v); return [sub.v, sub.w, sub instanceof Sub]; }', ({make}) => make(3), [3, 6, true]]
  ]) {
    it(`stops at the written debugger statement of a method with ${shape} and completes as natively`, async () => {
      const pending = call(await load(source));
      await ticks(() => stops.length);
      expect(writtenAt(stops[0].continuation.currentFrame)).equals('debugger;');
      await expectStop(pending, value);
    });
  }

  it('locates the closures that class methods create in their written source', async () => {
    const {K} = await load('export class K { mThen() { return Promise.resolve(1).then(v => { debugger; return v + 1; }); }' +
      ' mTimer(out) { setTimeout(() => { debugger; out.done = true; }, 0); return out; }' +
      ' mThenCapture() { const base = 10; return Promise.resolve(1).then(v => { debugger; return v + base; }); } }');
    const k = new K(), out = k.mTimer({});
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(writtenAt(stops[0].continuation.currentFrame, true)).equals('() => { debugger; out.done = true; }');
    await expectStop(undefined, undefined);
    expect(out.done).equals(true);
    for (const [name, closure, result] of [['mThen', 'v => { debugger; return v + 1; }', 2], ['mThenCapture', 'v => { debugger; return v + base; }', 11]]) {
      const pending = k[name]();
      await ticks(() => stops.length);
      expect(writtenAt(stops[0].continuation.currentFrame, true)).equals(closure);
      await expectStop(pending, result);
    }
  });

  it('steps through class methods that assign module variables and into the methods that super calls', async () => {
    const exports = await load('export let total = 0; let hidden = 0;' +
      ' export class C { m(a) { debugger; this.v = a; total += a; hidden = a; return total + hidden; } }' +
      ' class Base { greet(x) { return "b" + x; } } export class Sub extends Base { greet(x) { debugger; return super.greet(x) + "!"; } }');
    const pending = new exports.C().m(3), {continuation, callbacks} = stops.shift(), names = new Set();
    let result = continuation;
    for (let i = 0; i < 20 && result?.isContinuation; i++) { names.add(result.frames().map(frame => frame.func.name()).join('<')); result = await result.stepInto(); }
    callbacks.onComplete(result);
    expect([[...names], result, await pending, exports.total]).deep.equals([['m'], 6, 6, 3]);
    const greeting = new exports.Sub().greet(1), stopped = stops.shift(), written = [];
    result = stopped.continuation;
    for (let i = 0; i < 2; i++) { result = await result.stepInto(); written.push(writtenAt(result.currentFrame)); }
    expect([written, result.frames().length]).deep.equals([['return super.greet(x) + "!";', 'return "b" + x;'], 2]);
    stopped.callbacks.onComplete(await result.resume());
    expect(await greeting).equals('b1!');
  });

  // The module recorder does not hold the class P, which make defines on each call.
  it('leaves closures of a class defined in a function out of snapshots and refuses to save a debugger stopped in it', async () => {
    const {make, hold} = await load('export function make(k, pause) { class P { m() { if (pause) debugger; return () => k; } } return new P(); }' +
      ' export function hold(k) { const closures = [make(k).m(), make(k + 1).m()]; debugger; return closures.map(f => f()); }');
    const held = hold(1);
    await ticks(() => stops.length);
    const closures = stops[0].continuation.currentFrame.lookup('closures');
    const restored = deserialize(serialize({closures, value: 3}));
    const unsaved = warnings.filter(([message]) => /closures of the class P in .* are not saved/.test(message));
    expect([restored.closures, restored.value, unsaved.length]).deep.equals([[undefined, undefined], 3, 1]);
    expect([await proceed(), await held]).deep.equals([[1, 2], [1, 2]]);
    const pending = make(4, true).m(), stopped = stops[0].continuation;
    expect(() => serialize({stopped})).throws(/declaring class P has no stable module reference/);
    expect([(await proceed())(), (await pending)()]).deep.equals([4, 4]);
  });

  it('runs a function that replaced a class method before the module toggle as it is', async () => {
    const {A} = await load('export class A { m() { return 1; } }');
    A.prototype.m = function () { return 2; };
    await module(S, id).setDebuggingEnabled(true);
    expect([new A().m(), !!A.prototype.m[Symbol.for('lively-debug-interception')], warnings.length]).deep.equals([2, false, 0]);
  });

  // task.js is debugged by its toggle, stop.js by its debugger statement; plain.js and build.js are not debugged.
  it('completes constructions after the module toggle that stop in a function a constructor calls, also with classes of other modules', async () => {
    await load('export function stopHere(pause) { if (pause) debugger; return 1; }', {name: dir + 'stop.js'});
    await load('export class Plain { constructor(value) { this.value = value; } m() { return this.value; } }', {name: dir + 'plain.js'});
    await load('import { stopHere } from "./stop.js"; import { Plain } from "./plain.js";' +
      ' export class Task { constructor(value, pause) { this.value = value + stopHere(pause); } m() { return this.value; } }' +
      ' export function make(pause) { const task = new Task(3, pause); return task.m() + 1; }' +
      ' export function makePlain(pause) { const plain = new Plain(3); stopHere(pause); return [plain.m(), plain instanceof Plain].join(); }');
    const {build} = await load('import { Task } from "./task.js"; export function build(value, pause) { return new Task(value, pause); }', {name: dir + 'build.js'});
    await module(S, id).setDebuggingEnabled(true);
    const {make, makePlain} = S.get(id);
    expect([make(false), makePlain(false), stops.length]).deep.equals([5, '3,true', 0]);
    await expectStop(make(true), 5);
    await expectStop(makePlain(true), '3,true');
    expect(['plain.js', 'build.js'].map(name => module(S, dir + name).debuggingEnabled)).deep.equals([false, false]);
    // A native caller continues with the promise of the instance.
    const pending = build(4, true), instance = stops[0].continuation.frames().at(-1).getThis();
    expect(pending).instanceOf(Promise);
    await expectStop(pending, instance);
    expect(instance.m()).equals(5);
  });

  // Each module exports a function under other names than its variable `f`, or as an anonymous default function. An
  // importer, a module that re-exports it and the module namespace call it through these exports, which are the
  // function that the module holds: it stops at its debugger statement with automatic interception and after the
  // module toggle, which also stops at its exceptions. Without interception, the exports are the plain function.
  for (const [shape, source, named = true] of [
    ['export default function f', 'export default function f(n) { if (n < 0) throw failure; debugger; return n + 1; }'],
    ['export default f', 'function f(n) { if (n < 0) throw failure; debugger; return n + 1; } export default f;'],
    ['export default function () {}', 'export default function (n) { if (n < 0) throw failure; debugger; return n + 1; }', false],
    ['export { f as default, f as alias }', 'function f(n) { if (n < 0) throw failure; debugger; return n + 1; } export { f as default, f as alias };']
  ]) for (const automatic of [true, false]) {
    it(`calls the function of ${shape} through its exports ${automatic ? 'with automatic interception' : 'after the module toggle'}`, async () => {
      if (!automatic) S.debuggerInterception = false;
      const exports = await load('export const failure = new Error("negative"); ' + source), mod = module(S, id);
      const importer = await load('import g from "./task.js"; export { default as again } from "./task.js";' +
        ' export function call(n) { return g(n); }', {name: dir + 'caller.js'});
      const intercepted = func => !!func[Symbol.for('lively-debug-interception')];
      if (!automatic) {
        expect([intercepted(exports.default), mod.debuggingEnabled]).deep.equals([false, false]);
        // As SWC compiles it, the function of `export default function f` has no location in the module source.
        if (/^export default function \w/.test(source)) delete mod.recorder.f[Symbol.for('lively-object-meta')];
        await mod.setDebuggingEnabled(true);
      }
      expect([intercepted(exports.default), !named || exports.default === mod.recorder.f, exports.alias ?? exports.default])
        .deep.equals([true, true, exports.default]);
      for (const call of [importer.call, exports.default, importer.again, exports.alias].filter(Boolean)) await expectStop(call(2), 3);
      if (automatic) return expect(() => importer.call(-1)).throws(exports.failure);
      const pending = importer.call(-1);
      expect([stops.length, stops[0]?.continuation.exception]).deep.equals([1, exports.failure]);
      stops.shift().callbacks.onCancel();
      expect(await pending).equals(undefined);
    });
  }

  // A module, loaded without interception, holds functions in top-level variables: arrow functions, function
  // expressions, also a named and an async one, an anonymous default arrow function, the method of an object
  // literal, a variable that a function of the module assigns, and a variable whose arrow function code outside the
  // module replaced. After the module toggle, the functions of the other variables and of the default export stop
  // at their debugger statements or exceptions, called directly and by an importer; the method and the functions of
  // the assigned variables run natively, named in one warning.
  for (const stop of [true, false]) {
    it(`records the functions of top-level variables and default exports with the module toggle, stopping at ${stop ? 'debugger statements' : 'exceptions'}`, async () => {
      S.debuggerInterception = false;
      const body = stop ? 'if (x) debugger; return x + 1;' : 'if (x < 0) throw failure; return x + 1;';
      const exports = await load('export const failure = new Error("negative");' +
        ` export const arrow = x => { ${body} }; export const expr = function (x) { ${body} };` +
        ` export const named = function own(x) { ${body} }; export const later = async x => { ${body} };` +
        ` export default x => { ${body} }; export const api = { load(x) { ${body} } };` +
        ` export let handler = x => { ${body} }; export function setHandler(h) { handler = h; } export const replaced = x => { ${body} };`);
      const importer = await load('import call, { arrow } from "./task.js"; export const calls = [x => call(x), x => arrow(x)];', {name: dir + 'caller.js'});
      const mod = module(S, id);
      mod.define('replaced', x => { if (x < 0) throw exports.failure; return x + 2; });
      await mod.setDebuggingEnabled(true);
      const intercepted = Object.keys(exports).filter(name => exports[name]?.[Symbol.for('lively-debug-interception')]);
      expect(intercepted.sort()).deep.equals(['arrow', 'default', 'expr', 'later', 'named', 'setHandler']);
      const recorded = [exports.arrow, exports.expr, exports.named, exports.later, exports.default, ...importer.calls];
      for (const call of recorded) {
        if (stop) { await expectStop(call(2), 3); continue; }
        const pending = call(-1);
        await ticks(() => stops.length);
        expect([stops.length, stops[0]?.continuation.exception]).deep.equals([1, exports.failure]);
        stops.shift().callbacks.onCancel();
        expect(await pending).equals(undefined);
      }
      const native = [exports.api.load, exports.handler, exports.replaced];
      if (stop) expect([...native.map(call => call(2)), stops.length]).deep.equals([3, 3, 4, 0]);
      else for (const call of native) expect(() => call(-1), call.name).throws(exports.failure);
      const named = warnings.filter(([text]) => /until the module is reloaded/.test(text));
      expect(named.length).equals(1);
      expect(named[0][0]).includes(id).and.includes('api.load, handler, replaced');
    });
  }

  // A module, loaded without interception, holds functions in an exported variable declared with an arrow function, in
  // an exported function declaration and in a function declaration that only the module calls; a workspace doit in the
  // module assigns other functions to the three. After the module toggle, they keep the doit's functions, called
  // directly and by the module, and one warning names them; the arrow function and the function declaration that the
  // doit leaves stop at their debugger statements.
  it('keeps the functions that a workspace doit assigned to top-level variables before the module toggle', async () => {
    S.debuggerInterception = false;
    const body = 'if (x) debugger; return x + 1;';
    const exports = await load(`export let assigned = x => { ${body} }; export function decl(x) { ${body} }` +
      ` function inner(x) { ${body} } export const kept = x => { ${body} }; export function plain(x) { ${body} }` +
      ' export function callAll(x) { return [assigned(x), decl(x), inner(x)]; }');
    const doit = await runEval('assigned = x => "workspace assigned " + x; decl = x => "workspace decl " + x;' +
      ' inner = function (x) { return "workspace inner " + x; }; 1', { System: S, targetModule: id });
    expect(doit.isError, String(doit.value)).equals(false);
    const mod = module(S, id), names = ['assigned', 'decl', 'inner'], assigned = names.map(name => mod.recorder[name]);
    await mod.setDebuggingEnabled(true);
    const intercepted = func => !!func[Symbol.for('lively-debug-interception')];
    expect(names.map((name, i) => mod.recorder[name] === assigned[i])).deep.equals([true, true, true]);
    expect([...assigned, exports.kept, exports.plain, exports.callAll].map(intercepted)).deep.equals([false, false, false, true, true, true]);
    expect([exports.assigned(2), exports.decl(2), exports.callAll(2), stops.length]).deep.equals(
      ['workspace assigned 2', 'workspace decl 2', ['workspace assigned 2', 'workspace decl 2', 'workspace inner 2'], 0]);
    for (const call of [exports.kept, exports.plain]) await expectStop(call(2), 3);
    const named = warnings.filter(([text]) => /until the module is reloaded/.test(text));
    expect(named.length).equals(1);
    expect(named[0][0]).includes(id).and.includes('reloaded: assigned, decl, inner');
  });

  // A module, loaded without interception, holds arrow functions in exported variables. As the System Browser saves
  // it, an edited source whose top-level code throws is evaluated in place and then loaded by a reload that keeps the
  // module's environment, and the fixed source is evaluated in place, loaded by such a reload and saved once more:
  // after each of them, no evaluation of the module's source is in progress. A workspace doit then assigns another
  // function to one variable, and code outside the module to the other. After the module toggle, the module calls the
  // functions they assigned, one warning names the two, and the arrow function that the last evaluation in place
  // created and nothing assigns stops at its debugger statement.
  it('keeps the functions that a doit or outside code assigned after evaluations of the module threw', async () => {
    S.debuggerInterception = false;
    const source = 'export let g = () => "decl g"; export let h = () => "decl h";' +
      ' export function callAll() { return [g(), h()]; } export const kept = x => { if (x) debugger; return x + 1; };';
    await load(source);
    const mod = module(S, id), errors = [], reload = () => mod.reload({ reloadDeps: false, resetEnv: false });
    await mod.changeSource(source + ' notDefinedAnywhere();').catch(error => errors.push(error));
    expect(mod.isEvaluatingOwnSource(), 'after the evaluation in place').equals(false);
    await reload().catch(error => errors.push(error));
    expect(mod.isEvaluatingOwnSource(), 'after the reload').equals(false);
    expect([errors.length, module(S, id) === mod]).deep.equals([2, true]);
    for (const error of errors) expect(String(error)).includes('notDefinedAnywhere');
    await mod.changeSource(source);
    await reload();
    const reloaded = mod.recorder.kept;
    await mod.changeSource(source);
    expect([mod.isEvaluatingOwnSource(), module(S, id) === mod, mod.recorder.kept === reloaded], 'after the fixed source')
      .deep.equals([false, true, false]);
    const doit = await runEval('g = () => "workspace g"; 1', { System: S, targetModule: id });
    expect(doit.isError, String(doit.value)).equals(false);
    mod.define('h', () => 'outside h');
    await mod.setDebuggingEnabled(true);
    const exports = S.get(id);
    expect([exports.callAll(), stops.length]).deep.equals([['workspace g', 'outside h'], 0]);
    await expectStop(exports.kept(2), 3);
    const named = warnings.filter(([text]) => /until the module is reloaded/.test(text));
    expect(named.length).equals(1);
    expect(named[0][0]).includes(id).and.includes('reloaded: g, h');
  });

  // A module, loaded without interception, holds an arrow function in an exported variable and then awaits at its top
  // level a promise that a workspace doit in the module resolves after assigning another function to the variable.
  // After the evaluation and the module toggle, the module calls the doit's function, and the warning names it.
  it('keeps the function that a doit assigned while the evaluation of the module awaited', async () => {
    S.debuggerInterception = false;
    await resource(id).write('export let g = () => "decl g"; export function callG() { return g(); }' +
      ' export let resume; await new Promise(resolve => { resume = resolve; });');
    const mod = module(S, id), loading = S.import(id);
    for (let i = 0; i < 1000 && typeof mod.recorder.resume !== 'function'; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const doit = await runEval('g = () => "workspace g"; resume(); 1', { System: S, targetModule: id });
    expect(doit.isError, String(doit.value)).equals(false);
    const exports = await loading;
    await mod.setDebuggingEnabled(true);
    expect([exports.callG(), stops.length]).deep.equals(['workspace g', 0]);
    const named = warnings.filter(([text]) => /until the module is reloaded/.test(text));
    expect(named.length).equals(1);
    expect(named[0][0]).includes(id).and.match(/reloaded: g$/);
  });

  // A module, loaded without interception, declares a function named like a global that its compiled code keeps out
  // of its recorder, and a function that calls it. After the module toggle, the caller runs natively with one warning
  // and calls the module's function: first called by a workspace doit in the module, and called by code outside the
  // module after an evaluation of the module's edited source threw.
  for (const throwing of [false, true]) {
    it(`runs a function that uses a module variable named like a global natively after the module toggle, ${throwing ? 'also after an evaluation of the module threw' : 'also in a doit in the module'}`, async () => {
      S.debuggerInterception = false;
      const source = 'export function escape(s) { return "module escape " + s; } export function f(s) { return escape(s); }';
      await load(source);
      const mod = module(S, id);
      if (throwing) {
        const threw = await mod.changeSource(source + ' notDefinedAnywhere();').then(() => false, () => true);
        expect(threw, 'the edited source throws').equals(true);
        await mod.changeSource(source);
      }
      await mod.setDebuggingEnabled(true);
      let first;
      if (throwing) first = S.get(id).f('x');
      else {
        const doit = await runEval('f("x")', { System: S, targetModule: id });
        expect(doit.isError, String(doit.value)).equals(false);
        first = doit.value;
      }
      expect([first, S.get(id).f('y'), stops.length]).deep.equals(['module escape x', 'module escape y', 0]);
      const native = warnings.filter(([text]) => /running natively/.test(text));
      expect(native.length).equals(1);
      expect([native[0][0], String(native[0][1])].join(' ')).includes(`for f in ${id}`).and.includes('The module variables escape');
    });
  }

  // A module with a debugger statement, compiled for debugging, declares a function named like a global that its
  // compiled code keeps out of its recorder and a function that calls it, exports a function as its default and under
  // another name, and exports a variable under the name of another variable, which one of its functions assigns. As
  // the System Browser saves it, its source is evaluated in place, also after an evaluation of an edited source threw;
  // as the modules of the default loader do when it notifies the change, the module then resets the source that
  // source() reads. Then the caller calls the module's function, the default and the renamed export stop at the
  // debugger statement, and the assignment leaves the export, also for an importer.
  for (const throwing of [false, true]) {
    it(`runs the functions of a module compiled for debugging with its declarations after an evaluation of its source in place${throwing ? ' that follows one that threw' : ''}`, async () => {
      const source = 'export function escape(s) { return "module escape " + s; } export function f(s) { return escape(s); }' +
        ' function g(n) { if (n) debugger; return n + 1; } export default g; export { g as alias };' +
        ' let other = "other", name = "name"; export { other as name }; export function setName(v) { name = v; return name; }';
      await load(source);
      const importer = await load('import { name } from "./task.js"; export function readName() { return name; }', {name: dir + 'reader.js'});
      const mod = module(S, id), changeSource = edited => mod.changeSource(edited).finally(() => mod.reset());
      if (throwing) {
        const threw = await changeSource(source + ' notDefinedAnywhere();').then(() => false, () => true);
        expect(threw, 'the edited source throws').equals(true);
      }
      await changeSource(source);
      const exports = S.get(id);
      expect([mod.debuggingEnabled, mod._source, exports.f('x y'), exports.setName('assigned'), exports.name, importer.readName(), stops.length])
        .deep.equals([true, null, 'module escape x y', 'assigned', 'other', 'other', 0]);
      for (const call of [exports.default, exports.alias]) await expectStop(call(2), 3);
      expect(warnings).deep.equals([]);
    });
  }

  // A module, loaded without interception, holds an arrow function in an exported variable and an exported function
  // declaration; an edited source that changes both is saved without its evaluation. After the module toggle, both
  // run the source that the module evaluated, without a warning, and stop at their debugger statements.
  it('records the functions of the evaluated source with the module toggle after a change of the source without its evaluation', async () => {
    S.debuggerInterception = false;
    const source = 'export const arrow = x => { if (x) debugger; return "arrow " + x; }; export function decl(x) { if (x) debugger; return "decl " + x; }';
    const exports = await load(source), mod = module(S, id);
    await mod.changeSource(source.replace(/"(arrow|decl) "/g, '"edited $1 "'), { doEval: false });
    await mod.setDebuggingEnabled(true);
    expect([exports.arrow(0), exports.decl(0), warnings.length]).deep.equals(['arrow 0', 'decl 0', 0]);
    for (const call of [exports.arrow, exports.decl]) await expectStop(call(1), call === exports.arrow ? 'arrow 1' : 'decl 1');
  });

  // A module with a class and a debugger statement, compiled for debugging, is edited and reloaded three times: with
  // the default options, with the options that mocha-es6 passes for a test module, and without its dependents. Each
  // reload gives the module a new interface. The replaced interfaces hold no source of the module and nothing parsed
  // from it, and the module stops at its debugger statement with the last source.
  it('keeps no source or syntax tree of a debugged module in the interfaces that its reloads replace', async () => {
    const source = n => `export class Counter { count() { return ${n}; } } export function task(pause) { if (pause) debugger; return new Counter().count(); }`;
    const fields = ['_source', '_evaluatedSource', '_ast', '_scope', '_sourceScope', '_debugClassPlans', '_evaluatedFunctions'];
    const held = mod => fields.filter(field => mod[field] != null), replaced = [];
    await load(source(0));
    expect(held(module(S, id)), 'the loaded interface').to.include.members(['_evaluatedSource', '_sourceScope', '_debugClassPlans']);
    for (const [n, options] of [[1, undefined], [2, { reloadEnv: false }], [3, { reloadDeps: false }]]) {
      replaced.push(module(S, id));
      await resource(id).write(source(n));
      await module(S, id).reload(options);
    }
    expect([replaced.includes(module(S, id)), new Set(replaced).size, ...replaced.map(held)]).deep.equals([false, 3, [], [], []]);
    await expectStop(S.get(id).task(true), 3);
  });

  // The main module of a package, compiled for debugging, imports a function and declares a constant, a counter and a
  // function. It exports a class with a getter and a method, a function, a function that counts, and a function that
  // runs natively (direct eval) and creates a closure. An instance and the functions from before a reload that gives
  // the module a new interface are used after the reload: a package reload, as lively.project runs after a save; a
  // hard reload of the imported module, as in the System Browser, which reloads its importers; a reload with the
  // default options. They run with the variables of the evaluation that created them, without a stop, also the closure
  // created after the reload, and stop at their debugger statements, where Proceed answers the same values. The new
  // module has its own variables.
  const reloads = {
    'a package reload': ({ pkg }) => reloadPackage(S, pkg),
    'a hard reload of an imported module': ({ dep }) => module(S, dep).reload({ reloadDeps: true, resetEnv: true }),
    'a reload with the default options': ({ main }) => module(S, main).reload()
  };
  for (const [reload, run] of Object.entries(reloads)) {
    it(`runs the functions and instances from before ${reload} with the variables of their evaluation`, async () => {
      const pkg = dir + 'pkg', main = pkg + '/index.js', dep = pkg + '/dep.js';
      const source = n => `import { join } from './dep.js';
        const SCALE = ${n};
        let calls = 0;
        function scaled (x) { return join(x, x * SCALE); }
        export class Shape {
          get area () { return SCALE * 10; }
          moved (pause) { if (pause) debugger; return scaled(1); }
        }
        export function helper (x, pause) { if (pause) debugger; return scaled(x); }
        export function count () { return calls += 1; }
        export function maker () { eval(''); return x => scaled(x); }`;
      await resource(pkg + '/package.json').write(JSON.stringify({ name: 'pkg', version: '0.1.0', main: 'index.js' }));
      await resource(dep).write('export function join (a, b) { return a + ":" + b; }');
      await resource(main).write(source(2));
      await registerPackage(S, pkg);
      const old = await importPackage(S, pkg), replaced = module(S, main), shape = new old.Shape();
      await resource(main).write(source(3));
      await run({ pkg, main, dep });
      const late = old.maker(), current = S.get(main);
      expect([module(S, main) !== replaced, shape.area, shape.moved(false), old.helper(1), old.count(), old.count(), late(4), stops.length])
        .deep.equals([true, 20, '1:2', '1:2', 1, 2, '4:8', 0]);
      await expectStop(old.helper(5, true), '5:10');
      await expectStop(shape.moved(true), '1:2');
      expect([new current.Shape().area, current.helper(1), current.count()]).deep.equals([30, '1:3', 1]);
      expect(warnings.map(([message]) => String(message).replace(/ in .*/, ''))).deep.equals(['Could not enable Lively debugger for maker']);
    });
  }

  // The main module of a package, compiled for debugging, imports a function and declares a constant and a variable.
  // Its function `collect` runs natively (a for…of loop and no debugger statement of its own): it assigns the variable,
  // creates a closure per item and an instance of a class that it declares. The function from before a reload that
  // gives the module a new interface runs twice after the reload. The closures and the instance answer the values of
  // the evaluation that created them, without a stop, also those created after the first assignment; the assignments
  // reach the variable of that evaluation. The replaced interface holds no recorder, and neither interface holds class
  // plans of the earlier source.
  for (const [reload, run] of Object.entries(reloads)) {
    it(`runs the closures and classes that a function from before ${reload} creates natively after assigning a module variable`, async () => {
      const pkg = dir + 'pkg', main = pkg + '/index.js', dep = pkg + '/dep.js';
      const source = n => `import { join } from './dep.js';
        const SCALE = ${n};
        let last = 0;
        export function collect (items) {
          const made = [];
          for (const x of items) { last = x; made.push(() => join(x, x * SCALE)); }
          class Local { get value () { return join(last, SCALE); } }
          made.push(new Local());
          return made;
        }
        export function stop (pause) { if (pause) debugger; return last; }`;
      await resource(pkg + '/package.json').write(JSON.stringify({ name: 'pkg', version: '0.1.0', main: 'index.js' }));
      await resource(dep).write('export function join (a, b) { return a + ":" + b; }');
      await resource(main).write(source(2));
      await registerPackage(S, pkg);
      const old = await importPackage(S, pkg), replaced = module(S, main);
      await resource(main).write(source(3));
      await run({ pkg, main, dep });
      const values = [[1], [2, 4]].map(items => old.collect(items).map(made => typeof made === 'function' ? made() : made.value));
      const plans = [replaced, module(S, main)].map(mod => mod._debugClassPlans?.moduleSource ?? null);
      expect([module(S, main) !== replaced, ...values, old.stop(false), S.get(main).stop(false), stops.length, replaced._recorder, ...plans])
        .deep.equals([true, ['1:2', '1:2'], ['2:4', '4:8', '4:2'], 4, 0, 0, null, null, null]);
      await expectStop(old.stop(true), 4);
      expect(warnings).deep.equals([]);
    });
  }

  // The main module of a package, compiled for debugging, has a function that throws, one with a debugger statement,
  // one that creates a closure with a debugger statement and a class whose method throws.
  const toggledSource = n => `import { join } from './dep.js';
    const SCALE = ${n};
    export function boom (o) { return o.missing.value * SCALE; }
    export function pause (p) { if (p) debugger; return SCALE; }
    export function maker () { return p => { if (p) debugger; return join(SCALE, p); }; }
    export class Item { area () { return this.size.w * SCALE; } }`;
  /** Writes and registers the package whose main module has `toggledSource(2)`, and answers its locations. */
  const toggledPackage = async () => {
    const pkg = dir + 'pkg', main = pkg + '/index.js', dep = pkg + '/dep.js';
    await resource(pkg + '/package.json').write(JSON.stringify({ name: 'pkg', version: '0.1.0', main: 'index.js' }));
    await resource(dep).write('export function join (a, b) { return a + ":" + b; }');
    await resource(main).write(toggledSource(2));
    await registerPackage(S, pkg);
    return { pkg, main, dep };
  };
  const outcome = call => { try { return call(); } catch (error) { return error.constructor.name; } };
  /** Expects one stop at an exception of `call`; closing the debugger resolves the native caller's promise to undefined. */
  const expectExceptionStop = async call => {
    const pending = call();
    await ticks(() => stops.length, 30);
    expect([stops.length, stops[0]?.continuation.reason]).deep.equals([1, 'exception']);
    stops.shift().callbacks.onCancel();
    expect(await pending).equals(undefined);
  };

  // The module toggle enables interception of the package's main module (toggledPackage). After one or two reloads
  // that give the module new interfaces, the module toggle of the current interface turns interception off: the
  // functions and the instance from before the reloads, a closure that a function from before them created after them
  // and one that it creates while interception is off run natively, without a stop. Turned on again, all of them stop
  // again, at exceptions as at debugger statements, except the closure created while interception was off, which runs
  // natively.
  for (const names of [['a package reload'], ['a hard reload of an imported module'], ['a reload with the default options'],
    ['a package reload', 'a reload with the default options']]) {
    it(`turns interception of the code from before ${names.join(' and ')} off and on with the module toggle`, async () => {
      const locations = await toggledPackage(), { pkg, main } = locations;
      const old = [await importPackage(S, pkg)];
      await module(S, main).setDebuggingEnabled(true);
      const items = [new old[0].Item()];
      for (const [i, name] of names.entries()) {
        if (i) { old.push(S.get(main)); items.push(new old[i].Item()); }
        await resource(main).write(toggledSource(i + 3));
        await reloads[name](locations);
      }
      const early = old.map(ns => ns.maker());
      expect([await module(S, main).setDebuggingEnabled(false), stops.length]).deep.equals([false, 0]);
      const late = old.map(ns => ns.maker());
      const natively = old.map((ns, i) => [outcome(() => ns.boom({})), ns.pause(true), outcome(() => items[i].area()),
        early[i](true), late[i](true)]);
      expect([natively, stops.length]).deep.equals([old.map((ns, i) => ['TypeError', i + 2, 'TypeError', `${i + 2}:true`, `${i + 2}:true`]), 0]);
      await module(S, main).setDebuggingEnabled(true);
      for (const [i, ns] of old.entries()) {
        await expectStop(ns.pause(true), i + 2);
        await expectStop(early[i](true), `${i + 2}:true`);
        await expectStop(ns.maker()(true), `${i + 2}:true`);
        for (const call of [() => ns.boom({}), () => items[i].area()]) await expectExceptionStop(call);
        expect([late[i](true), stops.length]).deep.equals([`${i + 2}:true`, 0]);
      }
      expect(warnings).deep.equals([]);
    });
  }

  // The module toggle enables interception of the package's main module (toggledPackage), and a reload gives the
  // module a new interface. The module toggle of that interface turns interception off; then a package reload, or an
  // unload of the module and an import, gives the module an interface without a setting. The functions and the
  // instances of both earlier evaluations, and the closures that these functions create, run natively, without a stop.
  // Turned on again, they stop again, at exceptions as at debugger statements.
  for (const [reload, later] of [['a package reload', 'package reload'], ['a reload with the default options', 'package reload'],
    ['a reload with the default options', 'unload and import']]) {
    it(`keeps the module toggle's setting for the code from before ${reload} over a later ${later}`, async () => {
      const locations = await toggledPackage(), { pkg, main } = locations;
      const old = [await importPackage(S, pkg)];
      await module(S, main).setDebuggingEnabled(true);
      await resource(main).write(toggledSource(3));
      await reloads[reload](locations);
      old.push(S.get(main));
      const items = old.map(ns => new ns.Item());
      expect([await module(S, main).setDebuggingEnabled(false), stops.length]).deep.equals([false, 0]);
      await resource(main).write(toggledSource(4));
      if (later === 'package reload') await reloadPackage(S, pkg);
      else { await module(S, main).unload(); await S.import(main); }
      const natively = old.map((ns, i) => [outcome(() => ns.boom({})), ns.pause(true), outcome(() => items[i].area()), ns.maker()(true)]);
      expect([natively, stops.length]).deep.equals([[['TypeError', 2, 'TypeError', '2:true'], ['TypeError', 3, 'TypeError', '3:true']], 0]);
      await module(S, main).setDebuggingEnabled(true);
      for (const [i, ns] of old.entries()) {
        await expectStop(ns.pause(true), i + 2);
        await expectStop(ns.maker()(true), `${i + 2}:true`);
        for (const call of [() => ns.boom({}), () => items[i].area()]) await expectExceptionStop(call);
      }
      expect(warnings).deep.equals([]);
    });
  }

  // The module toggle enables interception of a module compiled for debugging. updateBundledModules, as a frozen
  // bundle revives a changed module, reloads it and puts the interface from before the reload back into the module
  // system. The code of the reload's evaluation follows the module toggle of that interface: it runs natively, without
  // a stop, after the toggle turns interception off, and stops at its debugger statement and at an exception after the
  // toggle turns it on again.
  it('applies the module toggle of the interface that updateBundledModules keeps to the code of its reload', async () => {
    const source = n => `export function boom (o) { return o.missing.value; } export function task (pause) { if (pause) debugger; return ${n}; }`;
    await load(source(2), {debug: true});
    const kept = module(S, id), lively = globalThis.lively;
    await resource(id).write(source(3));
    globalThis.lively = {...lively, FreezerRuntime: {oldSystem: S, registry: {}}};
    try { await updateBundledModules(S, [id]); } finally { globalThis.lively = lively; }
    const reloaded = S.get(id);
    expect(await kept.setDebuggingEnabled(false)).equals(false);
    expect([module(S, id) === kept, outcome(() => reloaded.boom({})), reloaded.task(true), stops.length]).deep.equals([true, 'TypeError', 3, 0]);
    await kept.setDebuggingEnabled(true);
    await expectStop(reloaded.task(true), 3);
    await expectExceptionStop(() => reloaded.boom({}));
    expect(warnings).deep.equals([]);
  });

  /** Loads a module with a debugger statement that a preset rejects when Babel compiles it for debugging, and that SWC compiles. */
  const loadRejectedByBabel = async () => {
    const options = S.babelOptions, rejected = 'compiledByBabel';
    const reject = {plugins: [() => ({visitor: {Identifier (path) { if (path.node.name === rejected) throw path.buildCodeFrameError('rejected'); }}})]};
    // The Babel compilation of the SWC loader reads the options of the default loader.
    S.babelOptions = System.babelOptions = {...options, presets: [...options.presets, reject]};
    try { return await load(`const ${rejected} = 3; export function task(pause) { if (pause) debugger; return ${rejected}; }`); }
    finally { S.babelOptions = System.babelOptions = options; }
  };

  it('compiles a module with a debugger statement natively, with one warning, when compiling it for debugging fails', async function () {
    if (System.transpiler !== 'lively.transpiler.swc') this.skip();
    const {task} = await loadRejectedByBabel();
    expect([task(true), stops.length, module(S, id).debuggingEnabled, warnings.length]).deep.equals([3, 0, false, 1]);
    expect(warnings[0][0]).includes(id);
  });

  it('compiles such a module natively, with a warning, also in a later session with the translation cache', async function () {
    if (System.transpiler !== 'lively.transpiler.swc') this.skip();
    const stored = new Map(), cache = {
      async fetchStoredModuleSource (name) { return stored.get(name); },
      async deleteCachedData (name) { stored.delete(name); },
      async cacheModuleSource (name, hash, source) { stored.set(name, {hash, source, timestamp: Date.now()}); }
    };
    const useCache = () => { S.useModuleTranslationCache = true; S._livelyModulesTranslationCache = cache; };
    useCache();
    await loadRejectedByBabel();
    expect(stored.has(id), 'the translation is cached').equals(true);
    // A new system with the same cache loads the module like a reloaded page.
    removeSystem('debugger-interception');
    prepareInterceptingSystem();
    useCache();
    const {task} = await loadRejectedByBabel();
    expect([task(true), stops.length, module(S, id).debuggingEnabled, warnings.length]).deep.equals([3, 0, false, 2]);
  });

  it('keeps Mocha suite registration native when fixtures contain debugger statements', async () => {
    const file = resource('local://debugger-harness/test.js'), mod = module(System, file.url), automatic = System.debuggerInterception;
    await file.write("import { expect } from 'mocha-es6'; describe('fixture', function () { const { value } = {value: 3};" +
      " it('intentional stop', function () { debugger; expect(value).equals(3); }); });");
    System.debuggerInterception = true;
    try {
      await mod.load();
      expect([mod.debuggingEnabled, mod.recorder.mocha.suite.suites[0].tests.length]).deep.equals([false, 1]);
    } finally { System.debuggerInterception = automatic; await mod.unload(); await file.remove(); }
  });

  it('runs a native mixin and warns once even when the AST registry changes', async () => {
    const registry = getCurrentASTRegistry(), {Base, mixin} = await load('export class Base { value() { return 2; } }' +
      ' export const mixin = B => class extends B { value() { return super.value() + 1; } };' + stop);
    expect(module(S, id).debuggingEnabled).equals(true);
    try {
      expect([new (mixin(Base))().value(), new (mixin(Base))().value()]).deep.equals([3, 3]);
      setCurrentASTRegistry({});
      expect([new (mixin(Base))().value(), warnings.length]).deep.equals([3, 1]);
      expect(warnings[0][0]).includes('mixin').and.includes(id);
      expect(warnings[0][1]).instanceOf(Error);
    } finally { setCurrentASTRegistry(registry); }
  });

  it('preserves accessor key/value evaluation order across suspension', async () => {
    const {make} = await load('export async function make(log) { return {first: log.push("first"), get [await Promise.resolve({' +
      '[Symbol.toPrimitive]() { log.push("key"); return "value"; }})]() { return this.first; }, last: log.push("last")}; }',
    {retain: true, debug: true});
    // Exercise the Babel accessor construction, rather than interpreter suspension.
    await module(S, id).setDebuggingEnabled(false);
    const log = [], object = await make(log);
    expect(log, 'the computed accessor key is coerced once in the original order').deep.equals(['first', 'key', 'last']);
    expect(object.value, 'the accessor retains its dynamic receiver after await').equals(1);
  });

  it('reuses compiled getter functions across accesses while keeping receivers separate', async () => {
    const mod = module(S, id), original = mod.recordDebugMethod;
    let recorded = 0;
    mod.recordDebugMethod = function (...args) { recorded++; return original.apply(this, args); };
    const {first, second} = await load('export const first = {value: 1, get current() { return this.value; },' +
      ' set current(next) { this.value = next; }}; export const second = {value: 2, get current() { return this.value; }};',
    {retain: true, debug: true});
    const before = recorded;
    for (let i = 0; i < 100; i++) { first.current = i; expect([first.current, second.current]).deep.equals([i, 2]); }
    expect(recorded, 'getter/setter accesses create no new captured functions').equals(before);
  });

  describe('with the React JSX transform', function () {
    let jsx;
    beforeEach(async function () {
      let babel = await System.import('@babel/standalone');
      while (!babel.availablePlugins && babel.default) babel = babel.default;
      jsx = babel.availablePlugins?.['transform-react-jsx'];
      // In Node, the import of @babel/standalone has no exports, so there is no JSX transform.
      if (!jsx) this.skip();
    });
    /** Runs `body` while both loaders compile and parse modules with the React JSX transform. */
    const withJsx = async body => {
      const options = System.babelOptions;
      S.babelOptions = System.babelOptions = {...options, presets: [...options.presets, {plugins: [[jsx, {pragma: '__lvVarRecorder.React.createElement'}]]}]};
      try { return await body(); } finally { S.babelOptions = System.babelOptions = options; }
    };
    /** Loads `source` as module `name`, compiled with the React JSX transform. */
    const loadJsx = (source, name = dir + 'view.jsx') => withJsx(async () => ({
      exports: await load('const React = {createElement: (tag, props, ...children) => ({tag, children})};' + source, {name}),
      mod: module(S, name)
    }));

    it('loads JSX that merely mentions debugger without enabling interception', async () => {
      const {exports: {view}, mod} = await loadJsx(' export const view = <div>debugger</div>;');
      expect([view.children, mod.debuggingEnabled], 'JSX text renders and is no debugger statement').deep.equals([['debugger'], false]);
    });

    it('intercepts a debugger statement of a JSX module', async () => {
      const {exports: {tagOf}, mod} = await loadJsx(' export const view = <div>x</div>; export function tagOf() { debugger; return view.tag; }');
      expect(mod.debuggingEnabled).equals(true);
      await expectStop(tagOf(), 'div');
    });

    it('intercepts a debugger statement in a class method that contains JSX, also after the module toggle', async () => {
      const view = ' export class View { render(pause) { if (pause) debugger; return <div>x</div>; } }';
      const {exports: {View}, mod} = await loadJsx(view);
      expect([mod.debuggingEnabled, new View().render(false).tag, warnings.length]).deep.equals([true, 'div', 0]);
      await expectStop(new View().render(true), {tag: 'div', children: ['x']});
      S.debuggerInterception = false;
      const {exports: {View: Toggled}, mod: toggled} = await loadJsx(view, dir + 'toggled.jsx'), loadWarnings = warnings.length;
      expect(toggled.debuggingEnabled).equals(false);
      await withJsx(() => toggled.setDebuggingEnabled(true));
      const intercepted = !!Toggled.prototype.render[Symbol.for('lively-debug-interception')];
      expect([intercepted, new Toggled().render(false).tag, warnings.length]).deep.equals([true, 'div', loadWarnings + 1]);
      // The arrow function of the object literal `React` runs natively; the toggle names it.
      expect(warnings.at(-1)[0]).includes('React.createElement');
      await expectStop(new Toggled().render(true), {tag: 'div', children: ['x']});
    });
  });

  // Classes whose constructors stop with `pause`, functions that construct them, and the results of these functions.
  const constructions = 'export class Task { constructor(value, pause) { if (pause) debugger; this.value = value; } m() { return this.value; } }' +
    ' export class Sub extends Task { constructor(value, pause) { super(value, pause); this.sub = true; } }' +
    ' export class Inherits extends Task { n() { return "n" + this.value; } }' +
    ' export class Computes { constructor(value, pause) { this.value = this.twice(value, pause); } twice(value, pause) { if (pause) debugger; return value * 2; } }' +
    ' export function make(pause) { const task = new Task(3, pause); return task.m() + 1; }' +
    ' export function makeSub(pause) { const task = new Sub(4, pause); return [task.value, task.sub, task instanceof Sub].join(); }' +
    ' export function makeInherited(pause) { return new Inherits(5, pause).n(); }' +
    ' export function makeComputed(pause) { const computed = new Computes(6, pause); return [computed.value, computed instanceof Computes].join(); }' +
    ' export function makeAfterStop(pause) { if (pause) debugger; const task = new Task(3, pause); return task.m() + 1; }';
  const constructed = {make: 4, makeSub: '4,true,true', makeInherited: 'n5', makeComputed: '12,true'};

  // Each case loads `source` (with `options`) and runs `script` with the module exports.
  for (const [title, source, script, options] of [
    ['opens from a plain method call and resumes its callers without repeating effects',
      'export class Task { constructor() { this.visits = 0; } outer() { this.visits++; const total = this.inner(3);' +
      ' this.result = total + 1; return this.result; } inner(value) { let amount = value * 2; debugger; return amount; } }',
    async ({Task}) => {
      const task = new Task(), pending = task.outer();
      expect(pending).instanceOf(Promise);
      expect([stops.length, stops[0].continuation.frames().length, task.visits, task.result]).deep.equals([1, 2, 1, undefined]);
      stops[0].continuation.currentFrame.getScope().set('amount', 8);
      await expectStop(pending, 9);
      expect([task.visits, task.result]).deep.equals([1, 9]);
    }],
    ['keeps ordinary synchronous return values, names and arity when no stop executes',
      'export function sum(a, b) { if (a < 0) debugger; return a + b; }', ({sum}) => expect([sum(2, 3), stops.length, sum.name, sum.length])
        .deep.equals([5, 0, 'sum', 2])],
    ['captures a returned runtime closure and its live binding cells, also explicitly through runWithCapturedBindings',
      'export function make(value) { function charge(quantity) { const result = value + quantity; debugger; return result + value; }' +
      ' return {charge, read: () => value}; }', async ({make}) => {
        const account = make(2), pending = account.charge(3), explicit = make(2);
        const stopped = await runWithCapturedBindings(explicit.charge, null, [3]);
        stops[0].continuation.currentFrame.getScope().findScope('value').scope.set('value', 7);
        expect([account.read(), stopped.currentFrame.lookup('value')]).deep.equals([7, 2]);
        await expectStop(pending, 12);
        stopped.currentFrame.getScope().findScope('value').scope.set('value', 7);
        expect([explicit.read(), stopped.resume()]).deep.equals([7, 12]);
      }],
    // A retained top-level arrow function of a module without interception uses an absent global and calls an undeclared
    // function in a try statement; without the desktop reader, it runs with its recorded bindings and the globals. The
    // module also has a closure over a local variable, so the browser's loader, like Node's, compiles it with Babel,
    // which records the closures of a module that retains them (see transpileModule of swc/transpiler-setup.js in
    // lively.source-transform).
    ['runs a retained top-level closure that uses names that are no variables through runWithCapturedBindings',
      'export const probe = name => { try { return lvUndeclaredProbe(name); } catch (error) {' +
      ' return [typeof lvAbsentProbe, error.name, name].join(); } }; export function counter() { let n = 0; return () => ++n; }', async ({probe}) => {
        expect([module(S, id).debuggingEnabled, !!probe[Symbol.for('lively-debug-bindings')]]).deep.equals([false, true]);
        const result = await runWithCapturedBindings(probe, null, ['x']);
        expect([result.isContinuation, result.returnValue, probe('y')]).deep.equals([false, 'undefined,ReferenceError,x', 'undefined,ReferenceError,y']);
      }, {retain: true}],
    ['opens on exceptions only after the module toggle is enabled, including after await',
      'export const failure = new Error("expected failure"); export function task(pause) { if (pause) debugger; throw failure; }' +
      ' export async function later() { await Promise.resolve(); throw failure; }',
    async ({task, later, failure}) => {
      let rejection;
      expect(() => task(false)).throws(failure);
      try { await later(); } catch (error) { rejection = error; }
      expect([rejection, stops.length]).ordered.members([failure, 0]);
      await module(S, id).setDebuggingEnabled(true);
      const {entry} = await load('import {task} from "./task.js";' +
        ' export function entry(pause) { if (pause) debugger; return task(false); }', {name: dir + 'caller.js'});
      const pending = entry(false), {continuation} = stops[0];
      expect([continuation.frames().length, continuation.reason, continuation.exception]).ordered.members([2, 'exception', failure]);
      stops.shift().callbacks.onCancel();
      expect(await pending).equals(undefined);
      const awaiting = later();
      await ticks(() => stops.length, 30);
      expect(stops[0].continuation.exception).equals(failure);
      stops.shift().callbacks.onCancel();
      expect(await awaiting).equals(undefined);
    }],
    ['reads module variables and opens on exceptions of a module without a debugger statement after the module toggle, without a reload',
      'export const failure = new Error("toggled failure"), base = 2; export function fail() { throw failure; }' +
      ' export async function later() { await Promise.resolve(); throw failure; } export function add(value) { return base + value; }', async () => {
        await module(S, id).setDebuggingEnabled(true);
        const {fail, later, add, failure} = S.get(id);
        expect([add(3), stops.length]).deep.equals([5, 0]);
        for (const pending of [fail(), later()]) {
          await ticks(() => stops.length, 30);
          expect([stops.length, stops[0]?.continuation.exception]).deep.equals([1, failure]);
          stops.shift().callbacks.onCancel();
          expect(await pending).equals(undefined);
        }
      }],
    ['passes the exceptions of a module with the module toggle to callers in debugged code: an awaiting caller, a promise handler and a natively running loop',
      'export class Loader { async load(x) { await null; if (x === "bad") throw new Error("bad " + x); return "ok " + x; }' +
      ' async loadOne(x) { try { return await this.load(x); } catch (e) { return "caught " + e.message; } }' +
      ' loadOrDefault(x) { return this.load(x).catch(e => "default " + e.message); }' +
      ' check(x) { if (x === "bad") throw new Error("sync " + x); return x; }' +
      ' checkEach(xs) { const out = []; for (const x of xs) { try { out.push(this.check(x)); } catch (e) { out.push("caught " + e.message); } } return out; } }',
      async () => {
        await module(S, id).setDebuggingEnabled(true);
        const loader = new (S.get(id).Loader)();
        expect([await loader.loadOne('bad'), await loader.loadOrDefault('bad'), loader.checkEach(['a', 'bad']), stops.length])
          .deep.equals(['caught bad bad', 'default bad bad', ['a', 'caught sync bad'], 0]);
      }],
    ['preserves the installed debugger when the loader adopts source modules', pause, async ({task}) => {
      const runtime = S.get('@lively-env').moduleDebugger;
      expect(task(false)).equals(3);
      // A fresh loader has no public fetch hook; translation uses lively.fetch.
      delete S.fetch;
      reinitializeSystem(S);
      expect(installModuleDebugger(S)).equals(runtime);
      await expectStop(task(true), 3);
    }],
    ['recompiles cached functions when the AST registry is replaced', pause, async ({task}) => {
      const registry = getCurrentASTRegistry();
      expect(task(false)).equals(3);
      setCurrentASTRegistry({});
      try { await expectStop(task(true), 3); } finally { setCurrentASTRegistry(registry); }
    }],
    ['does not recursively intercept helpers called while preparing a function', pause, async ({task}) => {
      const source = pause.replace('export ', '');
      const get = () => { expect(task(false)).equals(3); return source; };
      Object.defineProperty(task, Symbol.for('lively-debug-function-source'), {configurable: true, get});
      await expectStop(task(true), 3);
    }],
    ['returns undefined when a resumed function has no return statement', 'export function task() { debugger; let value = 2; value++; }',
      ({task}) => expectStop(task(), undefined)],
    ['opens after an await and returns the completed result to an awaiting native caller',
      'export async function task() { const value = await Promise.resolve(4); debugger; return value + 1; }',
      ({task}) => expectStop(task(), 5)],
    ['preserves lowered super calls and getters',
      'class Base { value() { return 2; } } export class Task extends Base { get total() { debugger; return super.value() + 1; } }',
      ({Task}) => expectStop(new Task().total, 3)],
    ['keeps native object super methods valid in an intercepted module', 'export const task = {__proto__: {value: 2},' +
      ' value() { return super.value + 1; }}; export function stop() { debugger; return task.value(); }',
    async ({task, stop}) => { expect(task.value()).equals(3); await expectStop(stop(), 3); }],
    ['retains functions under numeric property names',
      'export const methods = {0: function () { return 3; }, 1: function () { return 4; }, 2() { return 5; }};',
      ({methods}) => expect([methods[0](), methods[0].name, methods[1](), methods[2]()]).deep.equals([3, '0', 4, 5])],
    ['automatically intercepts a stop added through a module edit', 'export function task() { return 2; }', async () => {
      const mod = module(S, id);
      expect(mod.debuggingEnabled).equals(false);
      await mod.changeSource('export function task() { debugger; return 3; }', {doSave: false});
      expect(mod.debuggingEnabled).equals(true);
      await expectStop(S.get(id).task(), 3);
    }],
    ['resumes construction on the original instance',
      'export class Task { constructor(value) { this.visits = 1; debugger; this.value = value; } }',
      async ({Task}) => {
        const pending = new Task(3), instance = stops[0].continuation.currentFrame.getThis();
        expect(instance).instanceOf(Task);
        await expectStop(pending, instance);
        expect([instance.value, instance.visits]).deep.equals([3, 1]);
      }],
    ['preserves prototypes in constructors that can also be called as factories', 'export function Task(value, pause) {' +
      ' if (!(this instanceof Task)) return new Task(value, pause); this.initialize(value); if (pause) debugger; }' +
      ' Task.prototype.initialize = function(value) { this.value = value; };', async ({Task}) => {
      expect(Task(3, false)).instanceOf(Task);
      expect([Task(3, false).value, new Task(4, false).value]).deep.equals([3, 4]);
      const pending = Task(5, true), instance = stops[0].continuation.currentFrame.getThis();
      await expectStop(pending, instance);
      expect(instance).instanceOf(Task);
      expect(instance.value).equals(5);
    }],
    ['captures function constructors, including construction inside an intercepted caller',
      'export function Task(value) { this.visits = 1; debugger; this.value = value; this.target = new.target; }' +
      ' export function make() { debugger; const task = new Task(3); return task.target === Task ? task.value + 1 : -1; }',
    async ({Task, make}) => {
      const pending = new Task(2), instance = stops[0].continuation.currentFrame.getThis();
      await expectStop(pending, instance);
      expect(instance).instanceOf(Task);
      expect(instance.target).equals(Task);
      const caller = make();
      expect([stops.length, (await proceed()).isContinuation, stops[0].continuation.frames().length]).deep.equals([1, true, 2]);
      expect([await proceed(), await caller]).deep.equals([4, 4]);
    }],
    ['completes the constructions of intercepted code that stop in a constructor, a superclass constructor or a method a constructor calls',
      constructions, async exports => {
        for (const [name, value] of Object.entries(constructed)) {
          expect(exports[name](false), name).equals(value);
          await expectStop(exports[name](true), value);
        }
        // The resumed frame of the caller constructs the instance.
        const pending = exports.makeAfterStop(true);
        expect([(await proceed()).isContinuation, stops.length]).deep.equals([true, 1]);
        await expectStop(pending, 4);
      }],
    // makeAfterStop stops before it constructs the instance in the stepped frame.
    ['steps over and out of a stopped constructor to the results of the native constructions', constructions, async exports => {
      for (const action of ['stepOver', 'stepOut']) {
        for (const [name, value] of [...Object.entries(constructed), ['makeAfterStop', 4]]) {
          const pending = exports[name](true), {continuation, callbacks} = stops.shift();
          let result = continuation;
          for (let i = 0; i < 40 && result?.isContinuation; i++) result = result[action]();
          callbacks.onComplete(result);
          expect([result, await pending], `${action} in ${name}`).deep.equals([value, value]);
        }
      }
    }],
    ['restores callback aliases and shared cells from an intercepted module in the existing pool',
      'export function make() { let value = 2; return {read: () => value, increment: () => ++value}; }', async () => {
        await module(S, id).setDebuggingEnabled(true);
        const callbacks = S.get(id).make(), pool = ObjectPool.withDefaultPlugins();
        const snapshot = serialize({...callbacks, alias: callbacks.increment}, {objPool: pool});
        const restored = deserialize(JSON.parse(JSON.stringify(snapshot)));
        expect(pool.ref(callbacks.increment).id).equals(snapshot.snapshot[snapshot.id].props.alias.value.id);
        expect(restored.increment).equals(restored.alias);
        expect([restored.read(), restored.increment(), restored.read(), stops.length]).deep.equals([2, 3, 3, 0]);
      }, {retain: true}],
    // Native code creates these closures: functions with a for…of loop and generators without a stop of their own,
    // and the module's top-level statements. The closures read and assign the variables of their function, block
    // or loop as natively, without writing globals.
    ['keeps every variable that a closure created by native code reads or assigns', [
      'export function assigned() { let r4n = 0; const set = () => { r4n = 5; }; for (const x of [1]) set(); return r4n; }',
      'export function compound() { let r4n = 1; const add = () => { r4n += 2; }; for (const x of [1]) add(); return r4n; }',
      'export function destructured() { let r4a = 0, r4b = 0; const swap = () => { [r4a, r4b] = [1, 2]; }; for (const x of [1]) swap(); return [r4a, r4b]; }',
      'export function* generated() { let r4n = 0; const set = () => { r4n = 7; }; set(); yield r4n; }',
      'export function settled() { let r4done = false; const done = Promise.resolve().then(() => { r4done = true; }); for (const x of [1]); return done.then(() => r4done); }',
      'export function closed() { let r4closed = false; const values = {[Symbol.iterator]() { let i = 0; return {next: () => ({value: i++, done: i > 5}),' +
      ' return: () => { r4closed = true; return {}; }}; }}; for (const v of values) if (v === 1) break; return r4closed; }',
      'export function loopValues(xs) { const fs = []; for (const v of xs) fs.push(() => v); return fs.map(f => f()); }',
      'export function countedValues() { const fs = []; for (let i = 0; i < 2; i++) fs.push(() => i); for (const x of [1]); return fs.map(f => f()); }',
      'export function caseValues(k) { for (const x of [1]); switch (k) { default: let y = 2; return [() => y].map(f => f()); } }',
      'export function* yielded(xs) { for (const v of xs) yield () => v; }',
      'export function caught() { const out = []; for (const x of [1]) { try { throw 7; } catch (e) { [1].forEach(() => out.push(e)); } } return out; }',
      'export function stopping() { const fs = []; for (const x of [1]) fs.push(v => { debugger; return v + x; }); return fs[0]; }',
      'export class Store { find(xs, wanted) { let r4found = null; for (const x of xs) [x].forEach(y => { if (y === wanted) r4found = y; }); return r4found; }' +
      ' handlers(xs) { const hs = []; for (const x of xs) hs.push(() => x * 2); return hs.map(h => h()); } }',
      'export const handlers = {}; for (const name of ["a", "b"]) handlers[name] = () => "handled " + name;',
      'export let setTo; { let r4local = 0; setTo = v => { r4local = v; }; handlers.local = () => r4local; }'
    ].join(' '), async ({assigned, compound, destructured, generated, settled, closed, loopValues, countedValues, caseValues, yielded, caught, stopping, Store, handlers, setTo}) => {
      setTo(7);
      expect([module(S, id).debuggingEnabled, assigned(), compound(), destructured(), [...generated()], await settled(), closed(),
        loopValues([1, 2]), countedValues(), caseValues(1), [...yielded([1, 2])].map(f => f()), caught(),
        new Store().find([1, 2, 3], 2), new Store().handlers([1, 2]), handlers.a(), handlers.local()])
        .deep.equals([true, 5, 3, [1, 2], [7], true, true, [1, 2], [0, 1], [2], [1, 2], [7], 2, [2, 4], 'handled a', 7]);
      expect(['r4n', 'r4a', 'r4b', 'r4done', 'r4closed', 'r4found', 'r4local'].filter(name => name in globalThis), 'no global is written').deep.equals([]);
      expect([stops.length, warnings.length]).deep.equals([0, 0]);
      await expectStop(stopping()(4), 5);
    }],
    ...[false, true].map(debug => [`saves the variables that retained closures assign or read from a loop body with debugging ${debug}`,
      'export function make() { let r4value = 1; const handlers = {}; for (const k of ["x"]) handlers[k] = () => k + r4value;' +
      ' return {set: v => { r4value = v; }, read: () => r4value, handlers}; }', ({make}) => {
        const callbacks = make();
        callbacks.set(5);
        const restored = deserialize(JSON.parse(JSON.stringify(serialize(callbacks))));
        restored.set(9);
        expect([restored.read(), restored.handlers.x(), callbacks.read(), callbacks.handlers.x(), 'r4value' in globalThis])
          .deep.equals([9, 'x9', 5, 'x5', false]);
      }, {retain: true, debug}]),
    ['intercepts callbacks created after an await or debugger resume',
      'export async function make(rate, pause) { await Promise.resolve(); if (pause) debugger;' +
      ' return value => { debugger; return rate + value; }; }', async ({make}) => {
      for (const pause of [false, true]) {
        const result = make(2, pause);
        if (pause) { await ticks(() => stops.length, 20); expect(stops).length(1); await proceed(); }
        const charge = await result, pending = charge(3);
        expect(stops[0].continuation.currentFrame.func.runtimeObjectMeta.moduleSource).contains('export async function make');
        await expectStop(pending, 5);
        await module(S, id).setDebuggingEnabled(false);
        expect(charge(4)).equals(6);
        await module(S, id).setDebuggingEnabled(true);
      }
    }],
    ['toggles an existing module without saving its source, keeps instances, and honors the setting after edits',
      'export const effects = {initializations: 0}; effects.initializations++; export class Task { value() { return 2; } }',
      async ({Task, effects}) => {
        const instance = new Task(), mod = module(S, id), source = await resource(id).read();
        expect(mod.debuggingEnabled).equals(false);
        // SWC class metadata retains source locations without a declaration kind.
        delete Task[Symbol.for('lively-object-meta')].kind;
        await mod.setDebuggingEnabled(true);
        expect([effects.initializations, S.get(id).Task]).deep.equals([1, Task]);
        await mod.changeSource('export class Task { value() { debugger; return 3; } }', {doSave: false});
        await expectStop(instance.value(), 3);
        await mod.setDebuggingEnabled(false);
        expect([instance.value(), stops.length, await resource(id).read()]).deep.equals([3, 0, source]);
      }],
    ['intercepts object methods and nested arrows with their retained receiver', 'export const task = {value: 2, run() {' +
      ' const compute = () => { debugger; return this.value; }; return compute() + 1; },' +
      ' get total() { debugger; return this.value + 3; }};',
    async ({task}) => {
      const pending = task.run();
      expect(stops[0].continuation.frames()).length(2);
      await expectStop(pending, 3);
      await expectStop(task.total, 5);
    }],
    ['opens for an async generator next request and preserves the iterator result',
      'export async function* values() { await Promise.resolve(); debugger; yield 3; return 4; }', async ({values}) => {
        const iterator = values();
        await expectStop(iterator.next(), {value: 3, done: false});
        expect(await iterator.next()).deep.equals({value: 4, done: true});
      }],
    ['keeps a single pending invocation across multiple stops and settles cancellation',
      'export function task() { debugger; debugger; return 4; }',
      async ({task}) => {
        const pending = task();
        expect([(await proceed()).isContinuation, stops.length]).deep.equals([true, 1]);
        stops.shift().callbacks.onCancel();
        expect(await pending).equals(undefined);
      }],
    // Native boundaries
    ...[false, true].map(debugging => [`keeps object-super arrows native and drops them from snapshots with debugging ${debugging}`,
      'export const task = {__proto__: {value() { return 3; }}, arrow(offset) { return () => super.value() + offset; }};' + stop,
      ({task}) => {
        const callback = task.arrow(4), hook = callback[Symbol.for('lively-serialize-closure')];
        expect([module(S, id).debuggingEnabled, callback(), hook]).deep.equals([debugging, 7, undefined]);
        expect([deserialize(serialize({callback})).callback, warnings.length]).deep.equals([undefined, 0]);
      }, {retain: true, automatic: debugging}]),
    ['runs functions containing local class declarations natively',
      'export function task(value) { class Local { constructor(value) { this.value = value; } } return new Local(value).value; }' + stop,
      ({task}) => expect([task(4), task(5), warnings.length, warnings[0][0].includes('task') && warnings[0][0].includes(id)])
        .deep.equals([4, 5, 1, true])],
    ['runs object methods returning a class natively',
      'export const task = {make() { return class Local { value() { return 5; } }; }};' + stop,
      ({task}) => expect([new (task.make())().value(), new (task.make())().value(), warnings.length,
        warnings[0][0].includes('make') && warnings[0][0].includes(id)]).deep.equals([5, 5, 1, true])],
    // As functions with such syntax, class and object methods with dynamic imports, import.meta or classes run natively.
    ['runs class and object methods natively, with one warning each, whose source has syntax that the debugger cannot run',
      'export class A { async load() { return (await import("./dep.js")).x; } meta() { return import.meta.url.split("/").pop(); }' +
      ' nested() { class B { n() { return 1; } } return new B().n(); } plain(p) { if (p) debugger; return 3; } }' +
      ' export const o = {async load() { return (await import("./dep.js")).x; }, nested() { const B = class { n() { return 2; } }; return new B().n(); }};',
    async ({A, o}) => {
      await resource(dir + 'dep.js').write('export const x = "dependency";');
      const a = new A();
      expect([await a.load(), a.meta(), a.nested(), await o.load(), o.nested(), stops.length]).deep.equals(['dependency', 'task.js', 1, 'dependency', 2, 0]);
      expect(warnings.map(([message, error]) => [message.match(/debugger for (\w+) in/)?.[1], error?.message]).sort()).deep.equals([
        ['load', 'The Lively debugger cannot run ImportExpression syntax'], ['load', 'The Lively debugger cannot run ImportExpression syntax'],
        ['meta', 'The Lively debugger cannot run import.meta syntax'], ['nested', 'The Lively debugger cannot run ClassDeclaration syntax'],
        ['nested', 'The Lively debugger cannot run ClassExpression syntax']]);
      await expectStop(a.plain(true), 3);
    }],
    // The compiled code of an assignment to a module variable defines it through the recorder of the module.
    ['assigns module variables and their exports in class and object methods',
      'export let count = 0; export class A { set(value) { count = value; return count; } add(p) { if (p) debugger; count = count + 1; return count; } }' +
      ' export const o = {set(value) { count = value * 10; return count; }};',
    async exports => {
      expect([new exports.A().set(2), exports.count, exports.o.set(3), exports.count]).deep.equals([2, 2, 30, 30]);
      await expectStop(new exports.A().add(true), 31);
      expect([exports.count, warnings.length]).deep.equals([31, 0]);
    }],
    // Each call of a function, an arrow function or a method defines its class anew, with the variables of the call.
    ['keeps the variables around classes defined in functions, arrow functions and methods, and stops in them',
      'export function make(k) { class I { m(p) { if (p) debugger; return k + I.name; } } return new I(); }' +
      ' export const arrow = k => { const J = class { m(p) { if (p) debugger; return k; } }; return new J(); };' +
      ' export class O { n(k) { class N { m(p) { if (p) debugger; return k; } } return new N(); } }' + stop,
    async ({make, arrow, O}) => {
      expect([make(1).m(), make(2).m(), arrow(3).m(), new O().n(4).m(), make(1).constructor === make(1).constructor,
        Object.hasOwn(module(S, id).recorder, 'I')]).deep.equals(['1I', '2I', 3, 4, false, false]);
      const definitionWarnings = warnings.length;
      for (let i = 0; i < 5; i++) for (const instance of [make(i), arrow(i), new O().n(i)]) instance.m();
      expect(warnings.length, 'a class defined on each call warns once').equals(definitionWarnings);
      await expectStop(make(5).m(true), '5I');
      await expectStop(arrow(6).m(true), 6);
      await expectStop(new O().n(7).m(true), 7);
    }],
    // A module compiled without debugging has no cells of the variables of blocks and functions.
    ['records the classes of a module after the module toggle whose methods use only module variables',
      'export function make(k) { class I { m() { return k; } } return new I(); }' +
      ' export let A; { let z = 7; A = class { m() { return z; } }; } export class B { m(p) { if (p) debugger; return 2; } }',
    async ({make, A, B}) => {
      await module(S, id).setDebuggingEnabled(true);
      const intercepted = func => !!func[Symbol.for('lively-debug-interception')];
      expect([make(1).m(), new A().m(), intercepted(A.prototype.m), intercepted(B.prototype.m), stops.length]).deep.equals([1, 7, false, true, 0]);
      expect(warnings.map(([message]) => message)).deep.equals([`[lively.modules] The class <anonymous> in ${id} uses variables of a block` +
        ' or a function around it; it runs without debugger interception until the module is reloaded']);
      await expectStop(new B().m(true), 2);
    }, {automatic: false}],
    ['stops in class expressions as in class declarations',
      'export const B = class { m(p) { if (p) debugger; return 2; } }; export default (class { m(p) { if (p) debugger; return 3; } });' +
      ' export const D = (() => class { m(p) { if (p) debugger; return 4; } })(); export let E; { E = class { m(p) { if (p) debugger; return 5; } }; }',
    async exports => {
      const classes = [exports.B, exports.default, exports.D, exports.E];
      expect([...classes.map(Class => new Class().m()), stops.length]).deep.equals([2, 3, 4, 5, 0]);
      for (const [i, Class] of classes.entries()) await expectStop(new Class().m(true), i + 2);
    }],
    ['preserves native constructor targets and runtime errors after compilation fails',
      'export const failure = new Error("expected failure"); export function Task(value) { class Local { value() { return 1; } }' +
      ' this.value = value; this.target = new.target; this.local = Local; }' +
      ' export function fails() { class Local { value() { return 1; } } throw failure; }' + stop, ({Task, fails, failure}) => {
      function Derived () {}
      Derived.prototype = Object.create(Task.prototype);
      const instance = Reflect.construct(Task, [7], Derived);
      expect(instance).instanceOf(Derived);
      expect([instance.value, instance.target, typeof instance.local]).deep.equals([7, Derived, 'function']);
      expect(() => fails()).throws(failure);
      expect(warnings).length(2);
    }],
    // Retained closures and error propagation
    ['captures only lexical values actually used by retained arrows', 'export function make() { return {plain: function() { return 3; },' +
      ' empty: () => 3, receiver: () => this, args: () => arguments, nested: () => () => [this, arguments],' +
      ' regular: () => function() { return [this, arguments]; }}; }', ({make}) => {
      const receiver = {secret: 'unused-receiver'}, value = {secret: 'unused-argument'}, callbacks = make.call(receiver, value);
      const retains = name => [owns(callbacks[name], '_lexicalThis'), owns(callbacks[name], '_lexicalArguments')];
      expect(['plain', 'empty', 'regular', 'receiver', 'args'].map(retains)).deep.equals([[false, false], [false, false], [false, false],
        [true, false], [false, true]]);
      expect([callbacks.receiver(), callbacks.args()[0], callbacks.nested()()[0], callbacks.nested()()[1][0]])
        .ordered.members([receiver, value, receiver, value]);
      expect(Object.keys(callbacks.nested).filter(key => key.startsWith('_lexical')), 'captures are non-enumerable').deep.equals([]);
    }, {retain: true}],
    ['does not retain unused native receivers or arguments while a callback stays live', 'export function make() { return () => 3; }',
      async ({make}) => {
        const state = (() => {
          const receiver = {secret: 'receiver'}, argument = {secret: 'argument'};
          return {callback: make.call(receiver, argument), receiver: new WeakRef(receiver), argument: new WeakRef(argument)};
        })();
        await collectGarbage();
        expect([state.callback(), state.receiver.deref(), state.argument.deref()]).deep.equals([3, undefined, undefined]);
      }, {retain: true}],
    // A function with a for…of loop and without a debugger statement of its own runs natively in an intercepted module.
    ['saves the closures that debugged code creates while a debugger holds their computation and requires runtime-closure retention otherwise',
      'export function make(token) { return () => token; } export function makeNatively(token) { for (const _ of []); return () => token; }' +
      ' export function hold(token) { const f = make(token); debugger; return f(); }' + stop,
      async ({make, makeNatively, hold}) => {
        const mod = module(S, id);
        delete mod._retainRuntimeClosures;
        const debugged = make({token: 'debugged'}), native = makeNatively({token: 'native'});
        const restored = deserialize(serialize({debugged, native}));
        expect([mod.debuggingEnabled, mod.retainRuntimeClosures, debugged().token, native().token, restored.debugged, restored.native])
          .deep.equals([true, false, 'debugged', 'native', undefined, undefined]);
        const pending = hold({token: 'held'});
        await ticks(() => stops.length);
        const held = stops[0].continuation.currentFrame.lookup('f');
        expect(deserialize(serialize({held})).held().token, 'a closure of the suspended computation').equals('held');
        expect((await proceed()).token).equals('held');
        expect([(await pending).token, deserialize(serialize({held})).held]).deep.equals(['held', undefined]);
        mod.retainRuntimeClosures = true;
        expect(deserialize(serialize({held})).held().token, 'a closure of a module that retains runtime closures').equals('held');
      }],
    ...[['string', '"plain failure"'], ['number', '23'], ['null', 'null'], ['undefined', 'undefined'],
      ['object', '{reason: "ordinary", message: "plain failure"}'],
      ['control-shaped object', '{reason: "await", toString() { return "Debugger"; }}'],
      ['frozen object', 'Object.freeze({message: "frozen"})']
    ].map(([name, value]) => ['propagates ' + name + ' throws without opening the debugger',
      failing(value), ({fail, failure}) => {
        let thrown = false, caught;
        try { fail()?.then?.(null, () => {}); } catch (error) { thrown = true; caught = error; }
        expect([thrown, caught === failure, stops.length], name + ': the original value propagates synchronously')
          .deep.equals([true, true, 0]);
      }, {retain: true, debug: true}]),
    ['preserves non-Error await rejections and catches, including null and undefined', 'export async function fail(value) {' +
      ' return await Promise.reject(value); } export async function caught(value) { try { await Promise.reject(value); }' +
      ' catch (error) { return {error}; } }', async ({fail, caught}) => {
      for (const value of [null, undefined, 23, 'failure', {reason: 'await'}]) {
        let outcome;
        fail(value).then(value => { outcome = {value}; }, error => { outcome = {error}; });
        await ticks(() => outcome || stops.length);
        expect([stops.length, outcome && owns(outcome, 'error')], 'the rejection propagates without opening the debugger')
          .deep.equals([0, true]);
        expect([outcome.error, (await caught(value)).error, stops.length]).ordered.members([value, value, 0]);
      }
    }, {retain: true, debug: true}],
    ['releases unwind attachments consumed by a compiled catch and at the debugger boundary', failing('new Error("expected")') +
      ' function inner() { throw failure; } export function caught() { try { inner(); } catch (error) { return error; } }',
    async ({caught, fail, failure}) => {
      const error = new Error('expected failure');
      new UnwindException(error);
      expect([Object.keys(error), JSON.stringify(error)], 'the attachment is non-enumerable and JSON-free').deep.equals([[], '{}']);
      expect([caught() === failure, owns(failure, 'unwindException'), JSON.stringify(failure)]).deep.equals([true, false, '{}']);
      const pending = fail();
      expect([stops.length, owns(failure, 'unwindException')], 'a handled error does not keep the captured stack').deep.equals([1, false]);
      stops.shift().callbacks.onCancel();
      await pending;
      expect(owns(failure, 'unwindException'), 'a cancelled error does not keep the captured stack').equals(false);
    }, {retain: true, debug: true}],
    ['releases unwind attachments before ordinary errors propagate', 'export const failure = new Error("expected");' +
      ' export function fail() { debugger; throw failure; }', async ({fail, failure}) => {
      const pending = fail(), {continuation, callbacks} = stops.shift();
      let thrown;
      try { continuation.resume(); } catch (error) { thrown = error; }
      // Automatic interception does not pause on exceptions; deliver the result at the native boundary.
      if (!thrown) try { installModuleDebugger(S).deliver(continuation.resume()); } catch (error) { thrown = error; }
      callbacks.onCancel();
      await pending;
      expect([thrown, owns(failure, 'unwindException')], 'the error keeps its identity without unwind frames')
        .ordered.members([failure, false]);
    }, {retain: true}]
  ]) {
    it(title, async () => {
      if (options?.automatic === false) S.debuggerInterception = false;
      await script(await load(source, options));
    });
  }

  it('wraps inline managed-property accessors on module toggle, handles numeric constraints and same-module subclasses, and warns for dynamic ones', async () => {
    S.debuggerInterception = false;
    const source = [
      'const factor = 10;',
      'function makeDynamic () { return { get () { return 42; } }; }',
      'export class Base {',
      '  static get properties () {',
      '    return {',
      '      shorthand: {',
      '        get () { if (this.boom) throw new Error("shorthand boom"); return this._state.shorthand; },',
      '        set (v) { this._state.shorthand = v * 2; }',
      '      },',
      '      funcExpr: {',
      '        get: function () { if (this.boom) throw new Error("funcExpr boom"); return this._state.funcExpr; },',
      '        set: function (v) { this._state.funcExpr = v * 2; }',
      '      },',
      '      clamped: {',
      '        enforceNumericConstraints: true, min: 0, max: 10,',
      '        set (v) { if (this.boom) throw new Error("clamped boom"); this._state.clamped = v * 2; }',
      '      },',
      '      dynamic: makeDynamic()',
      '    };',
      '  }',
      '}',
      'export class Sub extends Base {',
      '  static get properties () { return { extra: { get () { if (this.boom) throw new Error("extra boom"); return 9; } } }; }',
      '}'
    ].join('\n');
    const { Base, Sub } = await load(source);
    const mod = module(S, id);
    const intercepted = fn => !!fn?.[Symbol.for('lively-debug-interception')];
    const origSym = Symbol.for('lively-managed-property-original');
    const desc = (klass, key) => Object.getOwnPropertyDescriptor(klass.prototype, key);

    expect([
      intercepted(desc(Base, 'shorthand').get),
      intercepted(desc(Base, 'funcExpr').get),
      intercepted(desc(Base, 'clamped').set[origSym]),
      intercepted(desc(Sub, 'shorthand').get)
    ]).deep.equals([false, false, false, false]);

    await mod.setDebuggingEnabled(true);

    expect([
      intercepted(desc(Base, 'shorthand').get),
      intercepted(desc(Base, 'shorthand').set),
      intercepted(desc(Base, 'funcExpr').get),
      intercepted(desc(Base, 'funcExpr').set),
      intercepted(desc(Base, 'clamped').set[origSym]),
      intercepted(desc(Base, 'dynamic').get),
      intercepted(desc(Sub, 'shorthand').get),
      intercepted(desc(Sub, 'extra').get)
    ]).deep.equals([true, true, true, true, true, false, true, true]);

    const toggleWarnings = warnings.filter(([text]) => /until the module is reloaded/.test(text));
    expect(toggleWarnings).length(1);
    expect(toggleWarnings[0][0]).includes('Base.dynamic');

    // Stops on exception inside toggled shorthand getter and restarts with saved edit introducing module binding `factor`.
    const b = new Base();
    b._state = { shorthand: 3, clamped: 0 };
    b.boom = true;
    const pending = b.shorthand;
    expect(stops).length(1);
    const stop1 = stops.shift();
    await mod.changeSource(source.replace('if (this.boom) throw new Error("shorthand boom"); return this._state.shorthand;', 'return this._state.shorthand * factor;'), { doSave: false });
    let r1 = await stop1.continuation.restartFrame();
    while (r1?.isContinuation) r1 = await r1.resume();
    stop1.callbacks.onComplete(r1);
    expect(await pending).equals(30);

    // Constrained setter keeps numeric clamping and stops on exception when toggled.
    const c = new Base();
    c._state = { clamped: 0 };
    c.boom = true;
    c.clamped = 50;
    expect(stops).length(1);
    const stop2 = stops.shift();
    expect(stop2.continuation.currentFrame.lookup('v')).equals(10);
    stop2.callbacks.onCancel();

    // Toggling off runs natively again without stopping.
    await mod.setDebuggingEnabled(false);
    const s = new Sub();
    s.boom = true;
    expect(() => s.extra).throws('extra boom');
    expect(stops).length(0);
  });
});
