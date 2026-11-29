/* global System, describe, before, after, afterEach, it */
import { expect } from 'mocha-es6';
import { resource } from 'lively.resources';
import { serialize, deserialize } from 'lively.serializer2';
import { installModuleDebugger } from '../lib/module-debugger.js';
import { run } from '../lib/stackReification.js';
import { Closure } from 'lively.lang';
import { runEval } from 'lively.vm';

const nativeMethods = Object.fromEntries(['sort', 'filter', 'forEach', 'some', 'every', 'map', 'reduce', 'reduceRight']
  .map(name => [name, Array.prototype[name]]));
const asyncScenarios = ['nestedAwaits', 'microtaskOrder', 'finallyAfterAwait', 'finallyOverride', 'finallyReturnOverride',
  'catchRejectedAwait', 'catchRejectedNonError', 'throwAfterAwaitNonError', 'throwAfterAwaitError', 'throwNullAfterAwait',
  'rejectReturnPromise', 'returnAwaitInTry',
  'awaitInCatchAndFinally', 'finallyThrowsAfterAwait', 'forAwaitGen', 'forAwaitBreak', 'forAwaitThrow', 'agenManual', 'agenThrowInto',
  'agenDelegate', 'awaitThenable', 'awaitThenableThrowing', 'asyncMethodThis', 'asyncArrowLexical', 'concurrentAll', 'recursion',
  'loopClosures', 'defaultsAndDestructuring', 'asyncInArrayCallback', 'syncThrowInAsyncNotSync', 'awaitTimeout', 'sequentialAwaitsInLoop',
  'whileAwait', 'awaitInCondition', 'awaitInTemplateAndCall', 'promiseIdentity', 'asyncFnMeta', 'nestedTryFinallyUnwind',
  'syncFinallyCountWithAsyncCallee', 'finallyAfterRejectedAwait', 'finallyAfterRejectedNonError', 'finallyAfterThrowAfterAwait',
  'finallyOfAwaitingMethod', 'uncaughtThroughFinallyAfterAwait'];
const exportedScenarios = ['sibA', 'sibB', 'sibE', 'sibF', 'sibG', 'sibSync', 'forOfThenReturn', 'forOfBeforeAwait', 'forAwaitCatchNoAwait',
  'forOfCatch', 'asyncMethodNoAwait', 'asyncMethodFromSync', 'getterAfterAwait', 'methodInClassAfterAwait', 'nativeValueOf', 'nativeGetter',
  'nativeLength', 'methodAfterAwait', 'delayedForAwaitSibling', 'compoundAwaitInLoop', 'iterationShapes', 'reflection', 'defaultValues',
  'caughtNativeErrors', 'catchScopes', 'parameterClosures', 'patternDefaults', 'interpretedPatternDefaults'];
const limits = ['nestedAwaits', 'microtaskOrder', 'asyncFnMeta'];

/** Records Promise shape, effects, value and rejection; leaked unwind markers stay observable. */
function outcome (fn) {
  const log = [], errorValue = error => error instanceof Error ? {name: error.name, message: error.message}
    : error?.isUnwindException ? {unwind: true} : error;
  let value;
  try { value = fn(log); } catch (error) { return {synchronous: true, error: errorValue(error), log}; }
  const promise = value instanceof Promise;
  return Promise.resolve(value).then(value => ({promise, value, log}), error => ({promise, error: errorValue(error), log}));
}

/** Compares outcomes; unrelated microtasks of `limits` keep their own order, and async reflection keeps name and arity. */
function assertOutcome (name, actual, expected) {
  if (name === 'asyncFnMeta') {
    expect(actual.promise, 'async reflection still returns a Promise').equals(true);
    expect(actual.value.slice(0, 2), 'async closure name and arity are retained').deep.equals(expected.value.slice(0, 2));
    expect(actual.value.slice(2), 'rewritten async closures retain ordinary Function reflection')
      .deep.equals(['[object Function]', 'Function']);
    return;
  }
  if (limits.includes(name)) {
    const unrelated = entry => /^(tick\d+|m\d+)$/.test(entry);
    expect(actual.log.filter(unrelated), `${name}: unrelated microtasks retain their order`).deep.equals(expected.log.filter(unrelated));
    expect(actual.log.filter(entry => !unrelated(entry)), `${name}: owned effects retain their order`)
      .deep.equals(expected.log.filter(entry => !unrelated(entry)));
    [actual, expected] = [{...actual, log: []}, {...expected, log: []}];
  }
  expect(actual, `${name}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`).deep.equals(expected);
}

describe('intercepted module semantics', function () {
  this.timeout(30000);
  const id = System.decanonicalize('lively.context/tests/fixtures/intercepted.js'), controlId = 'local://intercepted-control/fixture.js';
  const moduleEnv = name => System.get('@lively-env').moduleEnv(name), stops = [];
  let control, fixture, runtime, open, automatic;
  /** Resumes until the computation completes and hands the result to the native caller. */
  const finish = async ({continuation, callbacks}) => {
    let result = continuation, pauses = 0;
    while (result?.isContinuation && pauses < 20) { pauses++; result = await result.resume(); }
    expect(result?.isContinuation, 'finishes after resuming every stop').not.equals(true);
    callbacks.onComplete(result);
    return pauses;
  };
  const nextStop = async () => {
    for (let i = 0; i < 100 && !stops.length; i++) await Promise.resolve();
    expect(stops, 'the stop opens once').length(1);
    return stops.shift();
  };

  before(async () => {
    automatic = System.debuggerInterception;
    System.debuggerInterception = true;
    runtime = installModuleDebugger(System);
    open = runtime.open;
    runtime.open = (continuation, callbacks) => { stops.push({continuation, callbacks}); };
    await resource(controlId).write(await resource(id).read());
    await moduleEnv(controlId).setDebuggingEnabled(false);
    [control, fixture] = await Promise.all([controlId, id].map(name => System.import(name)));
    expect(moduleEnv(controlId).debuggingEnabled, 'the control copy executes natively').equals(false);
    expect(moduleEnv(id).debuggingEnabled, 'the fixture takes the real interception path').equals(true);
  });
  afterEach(() => {
    for (const stop of stops.splice(0)) stop.callbacks.onCancel();
  });
  after(async () => {
    runtime.open = open;
    System.debuggerInterception = automatic;
    for (const name of [controlId, id]) await moduleEnv(name).unload();
    await resource(controlId).remove();
  });

  for (const name of [...asyncScenarios, ...exportedScenarios]) {
    const exported = exportedScenarios.includes(name);
    it(exported ? `preserves ${name} across interception`
      : `${limits.includes(name) ? 'characterizes existing async limits for' : 'matches native async'} ${name}`, async () => {
      const call = module => log => exported ? module[name](log) : module.runAsync(name, log);
      assertOutcome(name, await outcome(call(fixture)), await outcome(call(control)));
      expect(stops, `${name}: ordinary execution does not open the debugger`).length(0);
    });
  }

  for (const kind of ['valueOf', 'getter', 'length']) {
    it(`preserves original ${kind} error identity at a native boundary`, () => {
      const failure = new Error(kind + ' identity');
      let caught;
      try { fixture.nativeErrorIdentity(kind, failure); } catch (error) { caught = error; }
      expect(caught, `${kind}: native caller receives the original thrown object`).equals(failure);
      expect(caught.unwindException, `${kind}: handled error releases its continuation`).equals(undefined);
      expect(stops, `${kind}: automatic interception does not open on an ordinary error`).length(0);
    });
  }

  for (const kind of ['method', 'iterator-arrow']) {
    it(`pauses and resumes an async ${kind} after await`, async () => {
      const log = [], pending = fixture.asyncPause(kind, log);
      expect(pending, 'an async stop retains its Promise boundary').instanceOf(Promise);
      await finish(await nextStop());
      expect(await pending, 'resume retains receiver, loop binding and return value').equals(8);
      expect(log, 'resume performs each effect once').deep.equals(['before', 'after']);
    });
  }

  /** Applies `action` to the continuation of `stop` until the result is no continuation, and completes its debugger with it. */
  const completeWith = async ({continuation, callbacks}, action) => {
    let result = continuation;
    for (let actions = 0; result?.isContinuation && !result.exception && actions < 50; actions++) result = await result[action]();
    expect(result?.isThrowCompletion, `${action}: the exception completes the computation instead of stopping`).equals(true);
    callbacks.onComplete(result);
  };

  for (const action of ['resume', 'stepOver', 'stepInto']) {
    it(`passes an exception after ${action} to the caller that awaits the stopped async function`, async () => {
      const log = [], form = new fixture.Form(log), pending = form.submit({pause: true});
      await completeWith(await nextStop(), action);
      expect([await pending, form.saved, log]).deep.equals(['rejected: name missing', 0, ['validated']]);
    });

    it(`runs the finally blocks of an exception after ${action} and passes it to the native caller`, async () => {
      for (const value of [undefined, 'plain']) {
        const log = [], pending = fixture.throwAfterStop(log, value);
        await completeWith(await nextStop(), action);
        let caught;
        try { await pending; } catch (error) { caught = error; }
        expect([value ? caught : caught instanceof TypeError, caught?.unwindException, log]).deep.equals([value || true, undefined, ['read', 'finally']]);
      }
    });
  }

  for (const method of Object.keys(nativeMethods)) {
    it(`preserves native ${method} semantics in an intercepted module`, () => {
      const scenarios = ['ordinary', 'inherited', 'empty', 'null', 'invalid', 'mutating', 'no-initial', 'species'];
      for (const scenario of method === 'sort' ? [...scenarios, 'stable', 'default'] : scenarios) {
        expect(fixture.exerciseArray(method, scenario), `${method}/${scenario}: result, holes, callback arguments and mutations`)
          .deep.equals(fixture.exerciseArray(method, scenario, nativeMethods[method]));
      }
    });

    it(`resumes an intercepted ${method} callback without repeating effects`, async () => {
      const expected = fixture.pauseInArray(method, false), pending = fixture.pauseInArray(method, true);
      expect(stops, `${method} callback captures a stop`).length(1);
      expect(await finish(stops.shift()), `${method} pauses in its callback`).greaterThan(0);
      expect(await pending, `${method} preserves its result across pause/resume`).deep.equals(expected);
    });
  }

  it('passes an exception of an intercepted callback to the catch clause of its native caller', () => {
    const caught = fixture.failThroughNative(callback => { try { return callback(); } catch (error) { return error; } });
    expect([caught instanceof TypeError, caught.isUnwindException, stops.length]).deep.equals([true, undefined, 0]);
  });

  it('stops at a callback called by a native function, which continues with a promise of the result', async () => {
    const log = [];
    const helper = callback => { const value = callback(); log.push(value instanceof Promise ? 'helper got a promise' : value); return value; };
    const result = fixture.stopThroughNative(helper, log);
    expect(log, 'the native caller and its caller continue').deep.equals(['start', 'callback', 'helper got a promise', 'after']);
    const stop = await nextStop();
    expect(stop.continuation.frames(), 'the computation starts at the callback').length(1);
    await finish(stop);
    expect(await result).equals(1);
  });

  it('stops at callbacks of built-ins without debug replacements, which continue with the promise of the stopped callback', async () => {
    const log = [];
    expect(fixture.stopInBuiltinCallbacks(log), 'the caller completes synchronously').equals(5);
    expect(log, 'find takes the promise of the stopped callback as a match; forEach visits every entry')
      .deep.equals([1, 2, 'a', 'b', 'found 2']);
    for (let i = 0; i < 100 && stops.length < 2; i++) await Promise.resolve();
    expect(stops.map(stop => stop.continuation.frames().length), 'each callback stops on its own').deep.equals([1, 1]);
    for (const stop of stops.splice(0)) await finish(stop);
  });

  it('stops at a callback that a native function bound by instrumented code calls, which continues with a promise', async () => {
    const log = [];
    const helper = callback => { const value = callback(); log.push(value instanceof Promise ? 'helper got a promise' : value); return value; };
    const result = fixture.stopThroughBoundHelper(helper, log);
    expect(log, 'the bound native function and its caller continue').deep.equals(['callback', 'helper got a promise', 'after']);
    const stop = await nextStop();
    expect(stop.continuation.frames(), 'the computation starts at the callback').length(1);
    await finish(stop);
    expect(await result).equals(1);
  });

  it('visits every entry with a bound built-in method whose callback stops', async () => {
    const log = [];
    expect([fixture.stopThroughBoundForEach(log), log]).deep.equals([3, ['a', 'b', 'done']]);
    const stop = await nextStop();
    expect(stop.continuation.frames()).length(1);
    await finish(stop);
  });

  it('runs an Array method that an uninstrumented helper calls natively, whose stopping callback returns a promise', async () => {
    const log = [], result = fixture.stopInMapThroughHelper((items, callback) => items.map(callback).join('+'), log);
    expect([result, log]).deep.equals(['[object Promise]+20', ['callback 1', 'callback 2', 'after [object Promise]+20']]);
    const stop = await nextStop();
    expect(stop.continuation.frames()).length(1);
    await finish(stop);
  });

  it('runs a generator that native iteration consumes past its stop to its next yield', () => {
    const log = [], warn = console.warn, warnings = [];
    const helper = iterable => { const out = []; for (const value of iterable) out.push(value * 10); return out; };
    console.warn = (...args) => warnings.push(args);
    try {
      expect(fixture.iterateStoppingGenerator(helper, log)).deep.equals([[1, 2], [1, 2], [1, 2], [10, 20]]);
    } finally { console.warn = warn; }
    expect([log.filter(entry => entry === 'resumed').length, stops.length, warnings.length]).deep.equals([4, 0, 1]);
  });

  it('runs generators and functions with for…of loops natively until they stop, also nested in a resumed function', async () => {
    const pending = fixture.iterationShapes(true);
    await finish(await nextStop());
    expect(await pending).deep.equals(control.iterationShapes(false));
  });

  it('reports the source of closures that intercepted functions create, from which lively.bindings recreates them', () => {
    const recreate = func => Closure.fromSource(String(func), {factor: 2}).recreateFunc();
    const results = module => module.converters().map(recreate).map((func, i) => func(i === 2 ? [7] : 3));
    expect([fixture.converters().map(String)[0], results(fixture)]).deep.equals(['value => value * 2', results(control)]);
  });

  it('runs what a spread or a destructuring of a generator calls past its stops, as the iteration cannot wait', async () => {
    const log = [], nativeLog = [], result = fixture.iteratedPrices(log), expected = control.iteratedPrices(nativeLog);
    for (let i = 0; i < 100 && !stops.length; i++) await Promise.resolve();
    expect([result, log, stops.length]).deep.equals([expected, nativeLog, 0]);
  });

  it('ends a generator that native code iterates when it calls a closure whose bindings only the desktop reader supplies', () => {
    const seen = [], scale = globalThis.Function('seen', 'return function scale (x) { if (seen.never) debugger; seen.push(x); return x * 10; }')(seen);
    const values = fixture.scaledValues([1, 2], scale);
    let error;
    try { values.next(); } catch (e) { error = e; }
    expect([/^Missing closure bindings: seen of scale\b/.test(error?.message), values.next()], 'a next() of native code fails and ends the generator')
      .deep.equals([true, {value: undefined, done: true}]);
    for (const iterate of [items => [...items], items => Array.from(items), items => { const [first] = items; return first; },
      items => { const out = []; for (const item of items) out.push(item); return out; }]) {
      expect(() => iterate(fixture.scaledValues([1, 2], scale)), String(iterate)).throws(/^Missing closure bindings: seen of scale\b/);
    }
    expect([seen, stops.length]).deep.equals([[], 0]);
  });

  it('runs a generator method that an intercepted function creates natively without a warning', () => {
    const warn = console.warn, warnings = [];
    console.warn = (...args) => warnings.push(args);
    let result;
    try { result = fixture.generatorMethod(); } finally { console.warn = warn; }
    expect([result, warnings.length]).deep.equals([control.generatorMethod(), 0]);
  });

  it('captures a stop below a function with a for…of loop that runs natively at the boundary of that function', async () => {
    // The loop calls priceOf for the second item while the debugger window of the stop for the first item is open.
    expect(fixture.totalOf([1, 2], true), 'the stopped price is a promise for the loop, the next price runs past the stop').equals(104);
    for (let i = 0; i < 100 && stops.length < 2; i++) await Promise.resolve();
    expect(stops.map(stop => stop.continuation.frames().map(frame => frame.func.name()))).deep.equals([['priceOf']]);
    for (const stop of stops.splice(0)) await finish(stop);
  });

  it('runs past a stop that native callers reach again while its debugger window is open, and stops there again once it closes', async () => {
    // An uninstrumented renderer reads the stopping fill getter of a swatch in three frames, as lively.morphic reads the
    // fill of a dirty morph in each frame until it renders, and a debugged method reads the getter meanwhile.
    const swatch = new fixture.Swatch(), notify = runtime.notify, notices = [];
    const render = () => { const fill = swatch.fill; return typeof fill === 'string' ? fill : 'no color'; };
    runtime.notify = message => notices.push(message);
    try {
      expect([render(), render(), render()], 'the later frames receive the fill').deep.equals(['no color', 'green', 'green']);
      const stop = await nextStop();
      expect(stop.continuation.frames(), 'the window holds the first read').length(1);
      const shade = swatch.shade(), own = await nextStop();
      expect(own.continuation.frames().map(frame => frame.func.name()), 'a read of debugged code stops in a window of its own')
        .deep.equals(['get fill', 'shade']);
      await finish(own);
      expect([await shade, render()], 'the window of the renderer\'s read stays open').deep.equals(['shade of green', 'green']);
      await finish(stop);
      expect(render(), 'a read after the window closed stops again').equals('no color');
      await finish(await nextStop());
    } finally { runtime.notify = notify; }
    expect([swatch.reads, notices.filter(notice => notice.includes('fill runs past its stop')).length]).deep.equals([6, 1]);
  });

  it('tells when a later call of another instance or of a workspace doit runs past a stop whose window is opening or open', async () => {
    // A native reader reads the stopping fill getter of one swatch, which opens a window, and again while the window
    // opens; while it is open, it reads the fill of another swatch and of the first one. A workspace doit reads the fill
    // of a new swatch while the window of a later stop is open. Each window tells once that calls run past its stop.
    const first = new fixture.Swatch(), second = new fixture.Swatch(), notify = runtime.notify, notices = [];
    const read = swatch => { const fill = swatch.fill; return typeof fill === 'string' ? fill : 'no color'; };
    const message = state => `Lively debugger: get fill runs past its stop: the debugger window of that stop is ${state}`;
    runtime.notify = message => notices.push(message);
    try {
      expect([read(first), read(first)], 'the second read runs past while the window opens').deep.equals(['no color', 'green']);
      let stop = await nextStop();
      expect([read(second), read(first)], 'the reads of both swatches run past while the window is open').deep.equals(['green', 'green']);
      expect(notices, 'one message for the window').deep.equals([message('opening')]);
      await finish(stop);
      expect(read(second), 'a read after the window closed stops again').equals('no color');
      stop = await nextStop();
      const doit = await runEval('new Swatch().fill', { System, targetModule: id });
      expect([doit.value, notices], 'the doit runs past the stop of the open window').deep.equals(['green', [message('opening'), message('open')]]);
      await finish(stop);
    } finally { runtime.notify = notify; }
    expect([first.reads, second.reads]).deep.equals([3, 2]);
  });

  it('runs past each hit of a stop in a loop, while the window of that stop is open or in a conversion', async () => {
    // A native caller sums 20000 numbers with a stop in each iteration while the window of a first sum is open, and
    // debugged code converts an object whose valueOf stops in each of 20000 iterations.
    const notify = runtime.notify, nativeCall = (f, n) => f(n), warn = console.warn;
    runtime.notify = () => {};
    console.warn = () => {};
    try {
      const first = nativeCall(fixture.sumWithStops, 2), stop = await nextStop();
      expect([nativeCall(fixture.sumWithStops, 20000), fixture.tallied()]).deep.equals([199990000, 20000]);
      await finish(stop);
      expect(await first).equals(1);
    } finally { runtime.notify = notify; console.warn = warn; }
  });

  it('ends with an Error for its native caller a call that runs past a stop which each of its resumes reaches again', async () => {
    // A native caller resizes a size twice, as a drag handler does. Its resize assigns the width with an array pattern,
    // whose stopping setter runs and stops again at each resume: the first call opens a window, and the second call runs
    // past that stop until the debugger ends its computation after 100000 stops.
    const notify = runtime.notify, size = new fixture.Size();
    runtime.notify = () => {};
    try {
      const first = size.resize(2, 3), stop = await nextStop();
      expect(() => size.resize(3, 3)).throws(Error, 'Lively debugger: a computation ran past 100000 stops without ' +
        'completing, so the debugger ends it; it may reach its stop in set width again at every resume');
      stop.callbacks.onCancel();
      expect(await first, 'closing the window resolves the first call').equals(undefined);
    } finally { runtime.notify = notify; }
  });

  it('stops in a handler that lively.bindings calls after the method that created and called it returned, without that method\'s frame', async () => {
    // The user proceeds or steps through a stop in setup, which calls the handler; a later change of the model calls it again.
    const {connect} = await System.import('lively.bindings');
    for (const action of ['none', 'resume', 'stepOver']) {
      const panel = new fixture.BindingsPanel(), setup = panel.setup(action !== 'none', connect);
      if (action !== 'none') {
        const {continuation, callbacks} = await nextStop();
        let result = continuation;
        for (let actions = 0; result?.isContinuation && actions < 50; actions++) result = await result[action]();
        callbacks.onComplete(result);
        expect(await setup, action).equals(panel);
      }
      panel.model.value = 2;
      const stop = await nextStop();
      expect(stop.continuation.frames().map(frame => frame.func.name()), action).deep.equals(['refresh']);
      await finish(stop);
      expect([panel.label, panel.log], action).deep.equals(['value 2', ['value 0', 'shown 0', 'value 2', 'shown 2']]);
    }
  });

  it('stops in an onChange hook that the setter of an uninstrumented morph calls in a debugger of its own, while the setter informs the others', async () => {
    // A module without interception holds a morph class whose setter informs the morph, its change connections and its
    // owners as informMorph in lively.morphic/changes.js does; an intercepted module subclasses it.
    const morphId = 'local://intercepted-morph/morph.js', boxId = 'local://intercepted-morph/box.js';
    await resource(morphId).write(`import { signal } from 'lively.bindings';
function informMorph (change, morph) {
  try {
    morph.onChange(change);
    signal(morph, 'change', change);
    for (let owner = morph.owner; owner; owner = owner.owner) owner.onSubmorphChange(change, morph);
  } catch (err) { console.error('Error in informMorph: ' + err.stack); }
}
export class Morph {
  constructor (log, owner = null) { this.log = log; this.owner = owner; this._extent = 0; }
  get extent () { return this._extent; }
  set extent (value) { this._extent = value; informMorph({ prop: 'extent', value }, this); this.log.push('rendered ' + value); }
  onChange (change) { this.log.push('base onChange'); }
  onSubmorphChange (change, morph) { this.log.push('owner sees ' + change.value); }
}\n`);
    await resource(boxId).write(`import { Morph } from './morph.js';
export class Box extends Morph {
  onChange (change) { super.onChange(change); this.log.push('box onChange'); if (change.value > 1) debugger; this.log.push('box relayout'); }
  grow (value) { this.extent = value; this.log.push('grown ' + this.extent); return this.extent; }
}
export class Thrower extends Morph {
  onChange (change) { throw new RangeError('too big ' + change.value); }
  grow (value) { this.extent = value; return this.extent; }
}\n`);
    const {connect} = await System.import('lively.bindings'), errors = [], error = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const {Morph} = await System.import(morphId), {Box, Thrower} = await System.import(boxId), log = [];
      const box = new Box(log, new Morph(log));
      connect(box, 'change', {seen: change => log.push('connection ' + change.value)}, 'seen');
      expect(box.grow(2), 'the method continues after the setter').equals(2);
      const stop = await nextStop();
      expect(stop.continuation.frames().map(frame => frame.func.name()), 'the debugger of the hook holds its frame only').deep.equals(['onChange']);
      expect(log, 'the setter informs the connection and the owner').deep.equals(['base onChange', 'box onChange', 'connection 2', 'owner sees 2', 'rendered 2', 'grown 2']);
      await finish(stop);
      expect([log.slice(6), errors]).deep.equals([['box relayout'], []]);
      expect(new Thrower(log).grow(3), 'the setter catches the exception of the hook').equals(3);
      expect([errors.length, errors[0]?.startsWith('Error in informMorph: RangeError: too big 3'), stops.length]).deep.equals([1, true, 0]);
    } finally {
      console.error = error;
      for (const name of [boxId, morphId]) await moduleEnv(name).unload();
      await resource('local://intercepted-morph/').remove();
    }
  });

  it('runs a setter and a getter of debugged code that lively.bindings assigns and reads as calls of a native caller', async () => {
    // An intercepted view connects the value of an uninstrumented slider to its zoom accessors, and a method of the view
    // assigns the slider's value: lively.bindings reads the zoom and assigns it in a connection update, whose errors it
    // passes to the world of the slider. Then a connection from the zoom of the view installs the setter of
    // lively.bindings on the view, which calls the zoom setter of the class when a method of the view assigns the zoom.
    const sliderId = 'local://intercepted-bindings/slider.js', viewId = 'local://intercepted-bindings/view.js';
    await resource(sliderId).write(`export class Slider {
  constructor (log) { this.log = log; this.value = 0; }
  world () { return { logError: err => this.log.push('logged ' + (err instanceof Error ? err.name + ': ' + err.message : 'non-error ' + err)) }; }
}\n`);
    await resource(viewId).write(`import { connect } from 'lively.bindings';
import { Slider } from './slider.js';
export class ZoomView {
  constructor (log) { this.log = log; this._zoom = 1; this.slider = new Slider(log); connect(this.slider, 'value', this, 'zoom'); }
  get zoom () { if (this.stopsOnRead) debugger; return this._zoom; }
  set zoom (value) {
    this.log.push('zoom ' + value);
    if (value > 5) throw new RangeError('zoom too big ' + value);
    if (value === 2) debugger;
    this._zoom = value;
    this.log.push('zoomed ' + value);
  }
  reset (value) { this.slider.value = value; this.log.push('reset ' + value); return this._zoom; }
  zoomTo (value) { this.zoom = value; this.log.push('zoomTo ' + value); return this._zoom; }
}\n`);
    const {connect} = await System.import('lively.bindings');
    try {
      const {ZoomView} = await System.import(viewId), log = [], view = new ZoomView(log);
      expect(view.reset(2), 'the method continues while the setter waits for its debugger').equals(1);
      let stop = await nextStop();
      expect(stop.continuation.frames().length, 'the debugger of the setter holds its frame only').equals(1);
      await finish(stop);
      expect([view._zoom, log]).deep.equals([2, ['zoom 2', 'reset 2', 'zoomed 2']]);
      log.length = 0;
      expect(view.reset(9), 'lively.bindings catches the exception of the setter').equals(2);
      expect([log, stops.length]).deep.equals([['zoom 9', 'logged RangeError: zoom too big 9', 'reset 9'], 0]);
      log.length = 0;
      view.stopsOnRead = true;
      expect(view.reset(3), 'the connection assigns the zoom while the getter waits for its debugger').equals(3);
      stop = await nextStop();
      await finish(stop);
      expect(log).deep.equals(['zoom 3', 'zoomed 3', 'reset 3']);
      const zoomed = [];
      connect(view, 'zoom', {onZoom: value => zoomed.push(value)}, 'onZoom');
      log.length = 0;
      view.stopsOnRead = false;
      expect(view.zoomTo(2), 'the method continues while the setter of the class waits for its debugger').equals(3);
      stop = await nextStop();
      expect([stop.continuation.frames().length, zoomed], 'the setter of lively.bindings updates the connection').deep.equals([1, [2]]);
      await finish(stop);
      expect([view._zoom, log]).deep.equals([2, ['zoom 2', 'zoomTo 2', 'zoomed 2']]);
    } finally {
      for (const name of [viewId, sliderId]) await moduleEnv(name).unload();
      await resource('local://intercepted-bindings/').remove();
    }
  });

  it('intercepts the accessors of an object that an intercepted function created when native code uses them later', async () => {
    const account = fixture.makeAccount();
    let caught;
    try { account.checked; } catch (error) { caught = error; }
    expect([caught instanceof RangeError, caught?.isUnwindException, stops.length]).deep.equals([true, undefined, 0]);
    account.limit = 5;
    const stop = await nextStop();
    expect([stop.continuation.frames().length, account._limit]).deep.equals([1, 5]);
    await finish(stop);
  });

  it('runs a valueOf that an operator calls past its stop, and stops in a direct call of it', async () => {
    const log = [], warn = console.warn;
    console.warn = () => {};
    let pending;
    try { pending = fixture.convertStoppingValue(log); } finally { console.warn = warn; }
    const stop = await nextStop();
    expect([log, stop.continuation.frames().map(frame => frame.func.name())]).deep.equals([['valueOf', 'sum 3', 'valueOf'],
      ['valueOf', 'convertStoppingValue']]);
    await finish(stop);
    expect([await pending, log]).deep.equals([5, ['valueOf', 'sum 3', 'valueOf']]);
  });

  it('reads each object along the prototype chain of the receiver once when native code calls a method without arguments', async () => {
    const itemsId = 'local://intercepted-chain/items.js';
    await resource(itemsId).write('export class Item { count () { return 1; } }\n');
    try {
      const { Item } = await System.import(itemsId);
      await moduleEnv(itemsId).setDebuggingEnabled(true);
      // A proxy between the receiver and the class prototype logs what the call reads of it to tell a conversion.
      const log = [], between = new Proxy(Object.create(Item.prototype), {
        getOwnPropertyDescriptor (target, key) { log.push('own ' + String(key)); return Reflect.getOwnPropertyDescriptor(target, key); },
        getPrototypeOf (target) { log.push('prototype'); return Reflect.getPrototypeOf(target); }
      });
      expect([Object.create(between).count(), log, stops.length]).deep.equals([1, ['own valueOf', 'own toString', 'prototype'], 0]);
    } finally { await moduleEnv(itemsId).unload(); await resource(itemsId).remove(); }
  });

  it('continues the computation through bound methods and getters that instrumented code calls', async () => {
    const log = [], pending = fixture.stopInBoundAndGetter(log);
    const stop = await nextStop();
    expect(stop.continuation.frames(), 'the bound method stops with its caller').length(2);
    expect(await finish(stop), 'the getter stops in the same computation').equals(2);
    expect([await pending, log]).deep.equals([7, [7]]);
  });

  it('runs a function with syntax that the debugger cannot run natively and warns once', () => {
    const warn = console.warn, warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
      expect([fixture.classInLoop([1, 2]), fixture.classInLoop([3])]).deep.equals([[1, 2], [3]]);
    } finally { console.warn = warn; }
    expect([warnings.length, String(warnings[0]?.[0]).includes('classInLoop'), stops.length]).deep.equals([1, true, 0]);
  });

  it('passes the exceptions of closures created during interception to their callers as they are after it is turned off', async () => {
    const closuresId = 'local://intercepted-closures/closures.js', log = [];
    await resource(closuresId).write('export function make(log) { return {fail: () => { throw new RangeError("boom"); },' +
      ' stop: () => { log.push("stop"); debugger; return 1; }, later: async () => { await null; throw new RangeError("later"); }}; }');
    try {
      const closures = (await System.import(closuresId)).make(log);
      await moduleEnv(closuresId).setDebuggingEnabled(false);
      let caught, rejected;
      try { closures.fail(); } catch (error) { caught = error; }
      try { await closures.later(); } catch (error) { rejected = error; }
      expect([caught instanceof RangeError, caught?.isUnwindException, rejected instanceof RangeError, closures.stop(), log, stops.length])
        .deep.equals([true, undefined, true, 1, ['stop'], 0]);
    } finally { await moduleEnv(closuresId).unload(); await resource(closuresId).remove(); }
  });

  /** A class whose methods clean up in finally blocks around calls and statements that throw. */
  const workerSource = 'export class Worker {\n' +
    '  constructor () { this.active = 0; this.cleanups = 0; this.broken = true; }\n' +
    '  step (x) { if (this.broken) throw new Error("broken " + x); return x * 2; }\n' +
    '  run (x) { this.active++; try { return this.step(x); } finally { this.active--; this.cleanups++; } }\n' +
    '  outer (x) { try { return "outer " + this.run(x); } finally { this.cleanups += 10; } }\n' +
    '  after (x) { let r; try { r = this.step(x); } finally { this.cleanups++; } return "after " + r; }\n' +
    '  ownThrow (x) { this.active++; try { if (this.broken) throw new Error("own " + x); return x * 2; } finally { this.active--; this.cleanups++; } }\n' +
    '  callMissing (x) { this.active++; try { return this.convert(x); } finally { this.active--; this.cleanups++; } }\n' +
    '  caught (x) { try { return this.run(x); } catch (e) { return "caught " + e.message + " " + this.cleanups; } }\n' +
    '  replaced (x) { try { return this.run(x); } finally { return "replaced " + this.cleanups; } }\n' +
    '  promised (x) { return new Promise(resolve => resolve(this.run(x))).catch(e => "rejected " + this.cleanups); }\n' +
    '  stopThenCaught (x) { debugger; try { return this.run(x); } catch (e) { return "caught " + this.cleanups; } }\n' +
    '}\n';
  /** Runs `body` with the Worker class of a module whose interception is enabled after loading. */
  const withWorker = async body => {
    const id = 'local://intercepted-finally/worker.js';
    await resource(id).write(workerSource);
    try {
      const { Worker } = await System.import(id);
      await moduleEnv(id).setDebuggingEnabled(true);
      return await body(Worker);
    } finally { await moduleEnv(id).unload(); await resource(id).remove(); }
  };

  it('stops at an exception of a rewritten frame before the finally blocks around it run, and continues from the throw', () => withWorker(async Worker => {
    const results = {}, pcOf = continuation => continuation.frames().map(frame => frame.getPC().type);
    // Proceed evaluates the throw statement again and stops again.
    let worker = new Worker(), pending = worker.ownThrow(3), stop = await nextStop();
    const again = await stop.continuation.resume();
    results.ownThrow = [pcOf(stop.continuation), worker.active, worker.cleanups, again.exception?.message, worker.cleanups];
    stop.callbacks.onCancel();
    await pending;
    // Retry runs the failed call again once the missing method exists.
    worker = new Worker(); pending = worker.callMissing(3); stop = await nextStop();
    results.callMissing = [pcOf(stop.continuation), worker.active, worker.cleanups];
    worker.convert = x => x * 2;
    stop.callbacks.onComplete(await stop.continuation.resume());
    results.callMissing.push(await pending, worker.active, worker.cleanups);
    // Return from the throwing callee continues its callers, whose finally blocks run.
    for (const method of ['run', 'outer', 'after']) {
      worker = new Worker(); pending = worker[method](3); stop = await nextStop();
      results[method] = [pcOf(stop.continuation), worker.cleanups];
      stop.callbacks.onComplete(await (await stop.continuation.returnFrom(21)).resume());
      results[method].push(await pending, worker.active, worker.cleanups);
    }
    expect(results, JSON.stringify(results)).deep.equals({
      ownThrow: [['ThrowStatement'], 1, 0, 'own 3', 0],
      callMissing: [['CallExpression'], 1, 0, 6, 0, 1],
      run: [['ThrowStatement', 'CallExpression'], 0, 21, 0, 1],
      outer: [['ThrowStatement', 'CallExpression', 'CallExpression'], 0, 'outer 21', 0, 11],
      after: [['ThrowStatement', 'CallExpression'], 0, 'after 21', 0, 1]
    });
  }));

  it('reads the receiver of a method call that failed at its member again at Retry, in and outside of a loop', async () => {
    const labelsId = 'local://intercepted-retry/labels.js';
    await resource(labelsId).write('export function labels (items) {\n  const out = [];\n' +
      '  for (let i = 0; i < items.length; i++) out.push(items[i].label.toUpperCase());\n  return out.join(",");\n}\n' +
      'export function first (items) { return items[0].label.toUpperCase(); }\n' +
      'export function picked (items, log) { return pick(items, log).label.toUpperCase(); }\n' +
      'function pick (items, log) { log.push("pick"); return items[0]; }\n');
    try {
      const labels = await System.import(labelsId), results = {};
      await moduleEnv(labelsId).setDebuggingEnabled(true);
      // The last item, or the first, has no label until the debugger workspace assigns one at the exception stop.
      for (const [name, missing] of [['labels', 2], ['first', 0], ['picked', 0]]) {
        const items = [{label: 'a'}, {label: 'b'}, {label: 'c'}], log = [];
        delete items[missing].label;
        const pending = labels[name](items, log), {continuation, callbacks} = await nextStop();
        results[name] = [continuation.currentFrame.getPC().type];
        items[missing].label = 'z';
        const result = await continuation.resume();
        callbacks.onComplete(result);
        results[name].push(result?.isContinuation ? 'stops again' : await pending, log);
      }
      // The receiver expression runs again with the member, so a call in it runs again, as for a member read.
      expect(results).deep.equals({labels: ['MemberExpression', 'A,B,Z', []], first: ['MemberExpression', 'Z', []],
        picked: ['MemberExpression', 'Z', ['pick', 'pick']]});
    } finally { await moduleEnv(labelsId).unload(); await resource(labelsId).remove(); }
  });

  it('stops an exception of a conversion method that a module assigns at the expression that converts, and Retry converts again', async () => {
    const pointsId = 'local://intercepted-retry/points.js';
    await resource(pointsId).write('export const state = { broken: true };\n' +
      'export function Point (x) { this.x = x; }\n' +
      'Point.prototype.toString = function () { if (state.broken) throw new Error("broken point"); return "pt" + this.x; };\n' +
      'export const view = { name: "card" };\n' +
      'view.toString = () => { if (state.broken) throw new Error("broken view"); return "<" + view.name + ">"; };\n' +
      'export function show (value) { const label = "p="; return label + value; }\n' +
      'export function pause (stop) { if (stop) debugger; }\n');
    try {
      // The debugger statement compiles the module for debugging, which also records the functions that its top level
      // assigns; the toggle makes exceptions stop.
      const points = await System.import(pointsId), results = {};
      await moduleEnv(pointsId).setDebuggingEnabled(true);
      // The conversion method throws until the debugger workspace repairs the state at the exception stop.
      for (const [name, value] of [['point', new points.Point(1)], ['view', points.view]]) {
        points.state.broken = true;
        const pending = points.show(value), {continuation, callbacks} = await nextStop();
        results[name] = [continuation.frames().map(frame => frame.func.name()), continuation.exception.message];
        points.state.broken = false;
        const result = await continuation.resume();
        callbacks.onComplete(result);
        results[name].push(result?.isContinuation ? 'stops again' : await pending);
      }
      expect(results).deep.equals({point: [['show'], 'broken point', 'p=pt1'], view: [['show'], 'broken view', 'p=<card>']});
    } finally { await moduleEnv(pointsId).unload(); await resource(pointsId).remove(); }
  });

  it('stops at a destructuring or a spread of a value that cannot take it and evaluates it again at Retry', async () => {
    const shapesId = 'local://intercepted-retry/shapes.js';
    await resource(shapesId).write('export class Shape {\n  constructor (log) { this.log = log; }\n' +
      '  width () { this.log.push("measure"); const { width } = this.layout; return width; }\n' +
      '  height () { let height; this.log.push("measure"); ({ height } = this.layout); return height; }\n' +
      '  corners () { this.log.push("copy"); return [...this.points].length; }\n' +
      '  widthOf (layout) { this.log.push("measure"); const { width } = layout; return width; }\n}\n');
    try {
      const { Shape } = await System.import(shapesId), results = {};
      await moduleEnv(shapesId).setDebuggingEnabled(true);
      // The shape lacks its layout or points until they are assigned at the exception stop; a parameter stays undefined.
      for (const [name, repair] of [['width', s => { s.layout = {width: 3}; }], ['height', s => { s.layout = {height: 4}; }],
        ['corners', s => { s.points = [1, 2]; }], ['widthOf', () => {}]]) {
        const log = [], shape = new Shape(log), pending = shape[name](), {continuation, callbacks} = await nextStop();
        results[name] = [continuation.currentFrame.getPC().type, name === 'corners' || continuation.exception.message];
        repair(shape);
        const result = await continuation.resume();
        if (result?.isContinuation) { await result.abandon(); callbacks.onCancel(); } else callbacks.onComplete(result);
        results[name].push(result?.isContinuation ? 'stops again' : await pending, log);
      }
      expect(results).deep.equals({
        width: ['VariableDeclarator', "Cannot destructure property 'width' of 'this.layout' as it is undefined.", 3, ['measure']],
        height: ['AssignmentExpression', "Cannot destructure property 'height' of 'this.layout' as it is undefined.", 4, ['measure']],
        corners: ['SpreadElement', true, 2, ['copy']],
        widthOf: ['VariableDeclarator', "Cannot destructure property 'width' of 'layout' as it is undefined.", 'stops again', ['measure']]
      });
    } finally { await moduleEnv(shapesId).unload(); await resource(shapesId).remove(); }
  });

  it('runs the finally blocks of rewritten frames for exceptions that a caller receives, also an interpreted caller', () => withWorker(async Worker => {
    const results = [new Worker().caught(3), new Worker().replaced(3), await new Worker().promised(3)];
    expect(stops, 'no exception stops').length(0);
    const pending = new Worker().stopThenCaught(3);
    await finish(await nextStop());
    expect([...results, await pending]).deep.equals(['caught broken 3 1', 'replaced 1', 'rejected 1', 'caught 1']);
  }));

  it('runs the finally block of an async method stopped at an exception after an await once, on Return and on closing its debugger', async () => {
    const id = 'local://intercepted-finally/form.js';
    await resource(id).write('export class Form {\n  constructor () { this.busy = false; this.log = []; }\n' +
      '  async save (fail) { this.busy = true; try { await null; if (fail) throw new Error("offline"); this.log.push("saved"); }' +
      ' finally { this.busy = false; this.log.push("finally"); } return "done"; }\n}\n');
    try {
      const { Form } = await System.import(id), results = {};
      await moduleEnv(id).setDebuggingEnabled(true);
      for (const action of ['returnFrom', 'abandon']) {
        const form = new Form(), pending = form.save(true), { continuation, callbacks } = await nextStop();
        results[action] = [continuation.exception?.message, form.busy, form.log.length];
        if (action === 'returnFrom') callbacks.onComplete(await continuation.returnFrom('returned'));
        else { await continuation.abandon(); callbacks.onCancel(); }
        results[action].push(await pending, form.busy, form.log);
      }
      expect(results).deep.equals({returnFrom: ['offline', true, 0, 'returned', false, ['finally']], abandon: ['offline', true, 0, undefined, false, ['finally']]});
    } finally { await moduleEnv(id).unload(); await resource(id).remove(); }
  });

  it('updates the importers of the exported variables that intercepted functions assign, also after a stop and in a restored frame', async () => {
    const counterId = 'local://intercepted-exports/counter.js', readerId = 'local://intercepted-exports/reader.js';
    await resource(counterId).write('let other = 1; export let count = 0, total = 0; export { other as renamed };\n' +
      'export function assign(value) { count = value; renamed = value; return count; }\n' +
      'export function assignAfterStop(value) { debugger; total = value; return total; }\nlet renamed;');
    await resource(readerId).write('import { count, total, renamed } from "./counter.js"; export function read() { return [count, total, renamed]; }');
    try {
      const counter = await System.import(counterId), reader = await System.import(readerId);
      expect([counter.assign(5), reader.read()]).deep.equals([5, [5, 0, 1]]);
      let pending = counter.assignAfterStop(6);
      await finish(await nextStop());
      expect([await pending, reader.read()]).deep.equals([6, [5, 6, 1]]);
      pending = counter.assignAfterStop(7);
      const {continuation, callbacks} = await nextStop();
      callbacks.onComplete(deserialize(serialize(continuation)).resume());
      expect([await pending, reader.read(), counter.count, counter.total]).deep.equals([7, [5, 7, 1], 5, 7]);
    } finally {
      for (const id of [readerId, counterId]) { await moduleEnv(id).unload(); await resource(id).remove(); }
    }
  });

  it('assigns module variables in intercepted functions without looking modules up by name, and updates importers at once', async () => {
    const countsId = 'local://intercepted-writes/counts.js', readerId = 'local://intercepted-writes/reader.js';
    await resource(countsId).write('let hidden = 0; export let shown = 0, last = 0;\n' +
      'export function bump(n) { for (let i = 0; i < n; i++) { hidden++; shown += 2; } return [hidden, shown]; }\n' +
      'export function track(n, seen) { const log = []; for (let i = 1; i <= n; i++) { last = i; log.push(seen()); } return log; }\n' +
      'export function stop() { debugger; }');
    await resource(readerId).write('import { last } from "./counts.js"; export function seen() { return last; }');
    const decanonicalize = System.decanonicalize;
    try {
      // Before a module imports it, the module has no importers whose setters look modules up. The first call
      // compiles the function for debugging.
      const counts = await System.import(countsId);
      counts.bump(1);
      let lookups = 0;
      System.decanonicalize = function (...args) { lookups++; return decanonicalize.apply(this, args); };
      const bumped = counts.bump(200);
      System.decanonicalize = decanonicalize;
      expect([bumped, counts.shown, lookups]).deep.equals([[201, 402], 402, 0]);
      const reader = await System.import(readerId);
      expect([counts.track(3, reader.seen), reader.seen(), counts.last]).deep.equals([[1, 2, 3], 3, 3]);
    } finally {
      System.decanonicalize = decanonicalize;
      for (const id of [readerId, countsId]) { await moduleEnv(id).unload(); await resource(id).remove(); }
    }
  });

  it('keeps the callbacks of Array methods that a resumed or stepped frame calls in the computation', async () => {
    const arraysId = 'local://intercepted-arrays/arrays.js';
    await resource(arraysId).write('function label(i) { if (i === 2) debugger; return "L" + i; }\n' +
      'export function sum(items) { let s = 0; debugger; items.forEach(i => { if (i > 1) debugger; s += i; }); return s; }\n' +
      'export function labels(items) { debugger; return items.map(i => label(i)); }\n' +
      'export function twice(items) { const a = items.map(x => { debugger; return x; }); const b = items.map(x => { debugger; return x * 10; });' +
      ' return [a, b]; }\n' +
      'export function nested(rows) { return rows.map(r => r.map(x => { debugger; return x; })); }\n' +
      'export function filtered(items) { debugger; return items.filter(x => { debugger; return x > 1; }).reduce((s, x) => { debugger; return s + x; }, 0); }\n' +
      'export function into(items) { debugger; return items.map(x => x * 10); }\n');
    try {
      const exports = await System.import(arraysId), results = [];
      for (const [name, args] of [['sum', [[1, 2, 3]]], ['labels', [[1, 2, 3]]], ['twice', [[1, 2]]], ['nested', [[[1, 2], [3]]]], ['filtered', [[1, 2, 3]]]]) {
        const pending = exports[name](...args);
        await finish(await nextStop());
        results.push([name, await pending, stops.length]);
      }
      expect(results, 'each computation opens one debugger and completes as natively').deep.equals([['sum', 6, 0],
        ['labels', ['L1', 'L2', 'L3'], 0], ['twice', [[1, 2], [10, 20]], 0], ['nested', [[1, 2], [3]], 0], ['filtered', 5, 0]]);
      const names = continuation => continuation.frames().map(frame => frame.func.name() || frame.func.node.type);
      const label = exports.labels([1, 2, 3]), labelStop = await nextStop();
      const stepped = await (await labelStop.continuation.stepOver()).stepOver();
      expect([names(stepped), stops.length], 'Step Over stops in the function that the callback calls').deep.equals([['label', 'ArrowFunctionExpression', 'map', 'labels'], 0]);
      labelStop.callbacks.onComplete(await stepped.resume());
      const into = exports.into([1, 2]), intoStop = await nextStop();
      const entered = await (await intoStop.continuation.stepOver()).stepInto();
      expect(names(entered), 'Step Into enters the callback').deep.equals(['ArrowFunctionExpression', 'map', 'into']);
      intoStop.callbacks.onComplete(await entered.resume());
      expect([await label, await into, stops.length]).deep.equals([['L1', 'L2', 'L3'], [10, 20], 0]);
    } finally { await moduleEnv(arraysId).unload(); await resource(arraysId).remove(); }
  });

  it('keeps the calls through bound functions and Reflect.construct that a resumed or stepped frame makes in the computation', async () => {
    const forwardsId = 'local://intercepted-forwards/forwards.js';
    await resource(forwardsId).write('function scale(k) { debugger; return this.v * k; }\n' +
      'function Point(x, y) { debugger; this.sum = x + y; this.target = new.target; }\n' +
      'function Other() {}\nOther.prototype = Point.prototype;\n' +
      'export function bound() { debugger; const f = scale.bind({v: 4}); return [f(2), scale.bind({v: 3}, 5)(), f.bind(null)(3), f.call(null, 1),' +
      ' [1, 2].map(f), Reflect.apply(f, null, [3])]; }\n' +
      'export function constructed() { debugger; const p = new (Point.bind(null, 1))(2), q = Reflect.construct(Point, [3, 4]), r = Reflect.construct(Point, [5, 6], Other);' +
      ' return [p.sum, p instanceof Point, p.target === Point, q.sum, q.target === Point, r.sum, r.target === Other, r instanceof Point]; }\n' +
      'export function into() { debugger; return scale.bind({v: 2})(5); }\n');
    try {
      const exports = await System.import(forwardsId), results = [];
      for (const name of ['bound', 'constructed']) {
        const pending = exports[name](), pauses = await finish(await nextStop());
        results.push([name, await pending, pauses, stops.length]);
      }
      expect(results, 'each computation stops at every debugger statement in one debugger and completes as natively').deep.equals([
        ['bound', [8, 15, 12, 4, [4, 8], 12], 8, 0], ['constructed', [3, true, true, 7, true, 11, true, true], 4, 0]]);
      const into = exports.into(), intoStop = await nextStop();
      const entered = await (await intoStop.continuation.stepOver()).stepInto();
      expect(entered.frames().map(frame => frame.func.name()), 'Step Into enters the target of the bound function').deep.equals(['scale', 'into']);
      intoStop.callbacks.onComplete(await entered.resume());
      expect([await into, stops.length]).deep.equals([10, 0]);
    } finally { await moduleEnv(forwardsId).unload(); await resource(forwardsId).remove(); }
  });

  it('applies a saved method and restarts its frame with an edit that uses module bindings the method did not use', async () => {
    const counterId = 'local://intercepted-edits/counter.js', counter = moduleEnv(counterId);
    const source = 'export let total = 0; function helper(x) { return x * 100; } const LIMIT = 7;\n' +
      'export class Counter { constructor() { this.count = 0; } increment(amount) { debugger; this.count += amount; return this.count; } }\n' +
      'export function go() { return new Counter().increment(2); }';
    const edited = source.replace('this.count += amount;', 'this.count += helper(amount) + LIMIT; total = this.count;');
    await resource(counterId).write(source);
    try {
      const exports = await System.import(counterId), results = [];
      for (const action of ['applySavedMethod', 'restartFrame']) {
        await counter.changeSource(source, {doSave: false});
        const pending = exports.go(), {continuation, callbacks} = await nextStop();
        await counter.changeSource(edited, {doSave: false});
        let result = await continuation[action]();
        while (result?.isContinuation && !result.exception) result = await result.resume();
        callbacks.onComplete(result?.isContinuation ? undefined : result);
        results.push([action, result?.isContinuation ? String(result.exception) : result, await pending, exports.total]);
      }
      expect(results).deep.equals([['applySavedMethod', 207, 207, 207], ['restartFrame', 207, 207, 207]]);
    } finally { await counter.unload(); await resource(counterId).remove(); }
  });

  it('applies a saved top-level function and refuses to apply a saved closure, also to a restarted frame', async () => {
    const editsId = 'local://intercepted-edits/top.js', edits = moduleEnv(editsId);
    const source = 'export let total = 0; function helper(x) { return x * 100; } const LIMIT = 7;\n' +
      'export function top(amount) { var a = amount; debugger; let r = a; return r; }\n' +
      'export function make() { return amount => { var a = amount; debugger; let r = a; return r; }; }\n' +
      'export function viaClosure() { return make()(2); }\n';
    const editedTop = source.replace('let r = a; return r; }\n', 'let r = helper(a) + LIMIT; total = r; return r; }\n');
    const editedClosure = source.replace('let r = a; return r; }; }', 'let r = a * 3; return r; }; }');
    await resource(editsId).write(source);
    try {
      const exports = await System.import(editsId), results = [];
      for (const [run, edited] of [['top', editedTop], ['viaClosure', editedClosure], ['viaClosure', editedTop]]) {
        for (const action of ['applySavedMethod', 'restartFrame']) {
          await edits.changeSource(source, {doSave: false});
          const pending = run === 'top' ? exports.top(2) : exports.viaClosure(), {continuation, callbacks} = await nextStop();
          await edits.changeSource(edited, {doSave: false});
          let result;
          try { result = await continuation[action](); } catch (error) { results.push(error.message.split(':')[0]); result = continuation; }
          while (result?.isContinuation && !result.exception) result = await result.resume();
          callbacks.onComplete(result?.isContinuation ? undefined : result);
          results.push([run, action, await pending, exports.total]);
        }
      }
      const refusal = 'The debugger cannot find the saved source of the selected frame, which runs a closure or a function that its module does not hold by its name';
      expect(results).deep.equals([['top', 'applySavedMethod', 207, 207], ['top', 'restartFrame', 207, 207],
        refusal, ['viaClosure', 'applySavedMethod', 2, 0], refusal, ['viaClosure', 'restartFrame', 2, 0],
        ['viaClosure', 'applySavedMethod', 2, 0], ['viaClosure', 'restartFrame', 2, 0]]);
    } finally { await edits.unload(); await resource(editsId).remove(); }
  });

  it('steps into a top-level function of a module without interception, which reads and assigns its module variables', async () => {
    const depId = 'local://intercepted-steps/dep.js', callerId = 'local://intercepted-steps/caller.js';
    await resource(depId).write('export let count = 0; export function bump(n = 1) { count += n; return count; }');
    await resource(callerId).write('import { bump } from "./dep.js"; export function callDep() { debugger; const r = bump(2); return r * 10; }');
    try {
      const caller = await System.import(callerId), dep = await System.import(depId), pending = caller.callDep(), frames = [];
      const {continuation, callbacks} = await nextStop();
      let result = continuation;
      for (let steps = 0; result?.isContinuation && !result.exception && steps < 20; steps++) {
        frames.push(result.frames().map(frame => frame.func.name()).join('<'));
        result = await result.stepInto();
      }
      callbacks.onComplete(result?.isContinuation ? undefined : result);
      expect([moduleEnv(depId).debuggingEnabled, frames.includes('bump<callDep'), result, await pending, dep.count])
        .deep.equals([false, true, 20, 20, 2]);
    } finally {
      for (const id of [callerId, depId]) { await moduleEnv(id).unload(); await resource(id).remove(); }
    }
  });

  it('steps into the top-level functions of a bundled module with their written source, its variables and its imports, also after a save', async () => {
    const depId = 'local://intercepted-bundle/dep.js', bundledId = 'local://intercepted-bundle/bundled.js', callerId = 'local://intercepted-bundle/caller.js';
    const written = 'import { twice } from "./dep.js";\nexport let count = 0;\n' +
      'export function bump(n = 1) { count += twice(n); return count; }\nexport function plain(x) { return x + 1; }\n';
    await resource(depId).write('export function twice(n) { return 2 * n; }');
    await resource(bundledId).write(written);
    await resource(callerId).write('import { bump, plain } from "./bundled.js";\n' +
      'export function callBundled() { debugger; const r = bump(2); const p = plain(r); return [r, p]; }');
    // A freezer bundle runs a compilation of the written module: lively.modules lists the module with the bundle's
    // recorder, which holds its variables, and the bundle's own scope binds the imports. The loader has the module.
    const dep = await System.import(depId), recorder = {count: 0}, location = {package: {}, pathInPackage: bundledId};
    recorder.bump = new Function('__varRecorder__$1Z', 'twice', 'return function (n = 1) { __varRecorder__$1Z.count += twice(n); ' +
      'return __varRecorder__$1Z.count; }')(recorder, dep.twice);
    recorder.plain = function (x) { return x + 1; };
    for (const name of ['bump', 'plain']) recorder[name][Symbol.for('lively-module-meta')] = location;
    Object.assign(moduleEnv(bundledId), {_recorder: recorder, _frozenModule: true});
    System.set(System.decanonicalize(bundledId), System.newModule({...recorder}));
    try {
      const caller = await System.import(callerId), pending = caller.callBundled(), frames = new Set(), sources = {};
      const {continuation, callbacks} = await nextStop();
      let result = continuation, saved = false;
      for (let steps = 0; result?.isContinuation && !result.exception && steps < 30; steps++) {
        const [frame] = result.frames(), name = frame.func.name();
        frames.add(result.frames().map(frame => frame.func.name()).join('<'));
        if (name !== 'callBundled') sources[name] = frame.getOriginalAst().source;
        // A saved debugger restores the stop inside the bundled function with its bindings.
        if (name === 'bump' && !saved) { saved = true; result = deserialize(serialize(result)); }
        result = await result.stepInto();
      }
      callbacks.onComplete(result?.isContinuation ? undefined : result);
      expect([[...frames].filter(names => names !== 'callBundled'), sources, result, await pending, recorder.count]).deep.equals([
        ['bump<callBundled', 'twice<bump<callBundled', 'plain<callBundled'],
        {bump: 'function bump(n = 1) { count += twice(n); return count; }', twice: 'function twice(n) { return 2 * n; }',
          plain: 'function plain(x) { return x + 1; }'},
        [4, 5], [4, 5], 4]);
    } finally {
      for (const id of [callerId, bundledId, depId]) { await moduleEnv(id).unload(); await resource(id).remove(); }
    }
  });

  it('steps into the top-level functions of plain and bundled modules with the imports and module variables that are named like globals', async () => {
    const dir = 'local://intercepted-globals/', depId = dir + 'dep.js', plainId = dir + 'plain.js', bundledId = dir + 'bundled.js', callerId = dir + 'caller.js';
    // `name` and `status` are globals of the browser, `crypto` and `Event` of the browser and of Node.
    const written = 'import { Event } from "./dep.js";\nconst name = "module-name";\nlet status = "module-status", crypto = "module-crypto";\n' +
      'export function label() { return [name, status].join("/"); }\nexport function key() { return crypto; }\n' +
      'export function make(type) { return new Event(type).type; }\n';
    await resource(depId).write('export class Event { constructor (type) { this.type = "module:" + type; } }');
    await resource(plainId).write(written);
    await resource(bundledId).write(written);
    await resource(callerId).write('import * as plain from "./plain.js";\nimport * as bundled from "./bundled.js";\n' +
      'export function callBoth() { debugger; return [plain.label(), plain.key(), plain.make("p"), bundled.label(), bundled.key(), bundled.make("b")]; }');
    // A freezer bundle runs a compilation of the written module: lively.modules lists the module with the bundle's
    // recorder, which holds its variables, and the bundle's own scope binds the imports. The loader has the module.
    const dep = await System.import(depId), location = {package: {}, pathInPackage: bundledId};
    const recorder = {name: 'module-name', status: 'module-status', crypto: 'module-crypto'};
    recorder.label = new Function('__varRecorder__', 'return function () { return [__varRecorder__.name, __varRecorder__.status].join("/"); }')(recorder);
    recorder.key = new Function('__varRecorder__', 'return function () { return __varRecorder__.crypto; }')(recorder);
    recorder.make = new Function('Event', 'return function (type) { return new Event(type).type; }')(dep.Event);
    for (const name of ['label', 'key', 'make']) recorder[name][Symbol.for('lively-module-meta')] = location;
    Object.assign(moduleEnv(bundledId), {_recorder: recorder, _frozenModule: true});
    System.set(System.decanonicalize(bundledId), System.newModule({...recorder}));
    try {
      const caller = await System.import(callerId), entered = new Set(), results = {};
      const native = ['module-name/module-status', 'module-crypto', 'module:p', 'module-name/module-status', 'module-crypto', 'module:b'];
      for (const action of ['resume', 'stepInto']) {
        const pending = caller.callBoth(), {continuation, callbacks} = await nextStop();
        let result = continuation;
        for (let steps = 0; result?.isContinuation && !result.exception && steps < 40; steps++) {
          entered.add(result.frames().map(frame => frame.func.name()).join('<'));
          result = await result[action]();
        }
        callbacks.onComplete(result?.isContinuation ? undefined : result);
        results[action] = [result, await pending];
      }
      expect(results, JSON.stringify(results)).deep.equals({resume: [native, native], stepInto: [native, native]});
      expect([...entered].filter(names => names !== 'callBoth').sort()).deep.equals(['key<callBoth', 'label<callBoth', 'make<callBoth']);
    } finally {
      for (const id of [callerId, plainId, bundledId, depId]) { await moduleEnv(id).unload(); await resource(id).remove(); }
    }
  });

  it('runs functions with a direct eval or with arguments that alias their parameters natively and warns once', () => {
    const warn = console.warn, warnings = [];
    console.warn = (...args) => warnings.push(String(args[0]));
    let results;
    try { results = [fixture.evalLocals(), fixture.aliasedArguments(1), fixture.evalLocals(), fixture.aliasedArguments(1)]; }
    finally { console.warn = warn; }
    expect([results, warnings.map(warning => warning.split(' ')[6]), stops.length]).deep.equals([
      [control.evalLocals(), control.aliasedArguments(1), control.evalLocals(), control.aliasedArguments(1)], ['evalLocals', 'aliasedArguments'], 0]);
  });

  it('reads the module bindings of pattern defaults after a stop', async () => {
    const pending = fixture.interpretedPatternDefaults('pause');
    await finish(await nextStop());
    expect(await pending).deep.equals(control.interpretedPatternDefaults('pause'));
  });

  it('returns the continuation of a stop to the run call of intercepted code', () => {
    expect([fixture.captureWithRun(run), stops.length]).deep.equals([3, 0]);
  });

  it('keeps async boundaries when resuming a synchronous caller', async () => {
    let resolve;
    const log = [], pendingCaller = fixture.resumedSyncCaller(new Promise(done => { resolve = done; }), log);
    expect(stops).length(1);
    const {continuation, callbacks} = stops.shift(), result = continuation.resume();
    expect(result instanceof Promise, 'resumed synchronous caller finishes before its child await').equals(false);
    callbacks.onComplete(result);
    const completed = await pendingCaller;
    expect(completed.caught, 'resumed caller never catches an await marker').equals(undefined);
    expect(completed.pending).instanceOf(Promise);
    expect(log).deep.equals(['start', 'caller returned']);
    resolve(2);
    expect(await completed.pending).equals(3);
  });

  it('returns and rejects Promises from async functions without await, including arrows and expressions', async () => {
    const failure = new Error('async failure'), {arrow, expression} = fixture.asyncClosures();
    let rejection, pending;
    try { pending = fixture.fails(failure); } catch (error) { throw new Error('async throw escaped synchronously: ' + error.message); }
    for (const [value, expected] of [[fixture.cached(), 1], [arrow(), 2], [expression(), 3], [pending]]) {
      expect(value, 'async return is a Promise').instanceOf(Promise);
      if (expected) expect(await value).equals(expected);
    }
    try { await pending; } catch (error) { rejection = error; }
    expect(rejection, 'async rejection preserves the original error').equals(failure);
  });

  it('keeps a synchronous caller running while its async callee awaits', async () => {
    let resolve;
    const log = [], result = fixture.syncCaller(new Promise(done => { resolve = done; }), log);
    expect(result instanceof Promise, 'sync caller does not suspend at a callee await').equals(false);
    expect(result.caught, 'caller catch never receives an internal await marker').equals(undefined);
    expect(result.pending, 'callee result is a Promise').instanceOf(Promise);
    expect(log, 'caller continues before the await settles').deep.equals(['start', 'caller returned']);
    resolve(4);
    expect(await result.pending).equals(5);
    expect(log).deep.equals(['start', 'caller returned', 'awaited']);
  });

  it('pauses and resumes inside async functions after await', async () => {
    const log = [], pending = fixture.later(Promise.resolve(7), log, true);
    expect(pending, 'paused async function retains its Promise').instanceOf(Promise);
    const stop = await nextStop();
    expect(stop.continuation.frames(), 'async stop does not capture a completed synchronous caller').length(1);
    await finish(stop);
    expect(await pending).equals(8);
    expect(log).deep.equals(['start', 'awaited']);
  });
});
