/* global System */
// Runs the scenarios of the fixture modules in this directory natively and debugged, and describes each run by a
// normalized outcome: result or thrown error, whether the call returns a promise, effect log, debugger stops and
// debugger windows.
import { parse, query } from 'lively.ast';
import { resource } from 'lively.resources';
import { serialize, deserialize } from 'lively.serializer2';
import { runEval } from 'lively.vm';
import { installModuleDebugger } from '../../lib/module-debugger.js';
import { run } from '../../lib/stackReification.js';

/**
 * Entry paths: `module` calls the scenarios of an intercepted copy of the fixture module, `interpreted` of a copy
 * whose scenarios the debugger interprets from their start, `toggled` of a copy without debugger statements whose
 * interception `setDebuggingEnabled(true)` enables after loading, `toggledDebug` of a copy with debugger statements
 * whose interception is enabled the same way, and `run` passes the source of each self-contained scenario to `run()`.
 * Actions: `noStop` runs a copy whose stops are unreachable, `save` runs that copy and saves and restores the result,
 * the others drive every debugger window that opens with Proceed, a step, Run to Line, or a save and restore of the
 * stopped computation followed by Proceed (`roundtrip`), by a second save and restore and Proceed (`rtTwice`), or by
 * Proceed and a save and restore of the result (`roundtripSave`), with a save and restore before every Step Over or
 * Step Into (`rtStepOver`, `rtStepInto`), or with Proceed also at an exception stop, which stops there again, and a
 * close of the debugger at the next one (`retryClose`). With `openFails`, no debugger window can open, so the
 * computation runs on as without the debugger.
 */
const entries = {
  module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'stepOut', 'runToLine', 'roundtrip'],
  interpreted: ['noStop', 'proceed', 'roundtrip'],
  run: ['noStop', 'proceed', 'stepOver', 'stepInto', 'stepOut', 'roundtrip']
};
// The toggle wraps the module's functions and classes, which the scenarios of flow, forms and closures do not use.
const toggled = { ...entries, toggled: ['noStop'] };
/** `paths` whose module entry also runs `actions`, which save and restore more often and cost more time. */
const saving = (paths, ...actions) => ({ ...paths, module: [...paths.module, ...actions] });
// With interception enabled explicitly, exceptions that leave a computation to code outside debugged code stop.
const exceptionStops = { ...entries, module: [...entries.module, 'openFails'], toggledDebug: ['proceed', 'stepOver', 'stepInto', 'roundtrip', 'retryClose', 'openFails'] };
const fixtures = {
  flow: { ...entries, module: [...entries.module, 'openFails'] },
  forms: entries,
  classes: toggled,
  natives: { ...saving(toggled, 'rtStepInto'), toggledDebug: ['proceed'] },
  modules: saving(toggled, 'rtStepInto'),
  saving: { module: ['save'] },
  closures: saving(entries, 'rtStepOver', 'rtTwice', 'roundtripSave'),
  morphs: saving({ module: entries.module, interpreted: entries.interpreted, toggled: ['noStop'] }, 'rtStepInto', 'roundtripSave'),
  binds: saving({ module: entries.module, toggled: ['noStop'] }, 'rtStepInto'),
  tryfin: exceptionStops,
  tryfin2: exceptionStops,
  tryfin3: { module: ['noStop', 'proceed', 'stepOver'], interpreted: ['noStop'], run: ['noStop'], toggled: ['noStop'], toggledDebug: ['proceed', 'stepOver', 'retryClose'] },
  asyncs: { module: ['noStop'], interpreted: ['noStop'], run: ['noStop'], toggled: ['noStop'] },
  asyncstops: exceptionStops,
  ownname: { module: entries.module, interpreted: entries.interpreted, toggled: ['noStop'] },
  params: { module: ['noStop', 'proceed', 'stepOver', 'stepInto'], interpreted: ['noStop'], run: ['noStop'], toggled: ['noStop'] },
  ownnamesyntax: { module: ['noStop', 'proceed', 'stepOver'], interpreted: ['noStop'], toggled: ['noStop'] },
  globalnames: { module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'roundtrip'], interpreted: ['noStop'], toggled: ['noStop'], toggledDebug: ['proceed'] },
  globalobjects: { module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'roundtrip'], interpreted: ['noStop'], toggledDebug: ['proceed'] },
  tryfin4: { module: ['noStop', 'proceed', 'stepOver', 'roundtrip'], interpreted: ['noStop'] },
  tryfin5: { module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'roundtrip'], interpreted: ['noStop'] },
  tryfin6: { module: ['noStop', 'proceed', 'roundtrip'] },
  tryfin7: { module: ['noStop', 'proceed', 'stepOver'], toggledDebug: ['proceed'] },
  realbind: { module: entries.module, interpreted: entries.interpreted, toggledDebug: ['proceed'] },
  defaults: { module: [...entries.module, 'openFails'], interpreted: ['noStop', 'proceed'], toggled: ['noStop'], toggledDebug: ['proceed', 'roundtrip', 'openFails'] },
  varfuncs: { module: ['noStop', 'proceed', 'stepInto'], toggled: ['noStop'] },
  doits: { module: ['noStop', 'proceed'], interpreted: ['noStop'], toggled: ['noStop'], toggledDebug: ['proceed'] },
  throwndoits: { module: ['noStop'], toggled: ['noStop'], toggledDebug: ['proceed'] },
  saved: { module: ['noStop', 'proceed'], toggled: ['noStop'], toggledDebug: ['proceed'] },
  patterns: { ...saving(entries, 'rtStepOver'), interpreted: [...entries.interpreted, 'stepOver', 'stepOut'], toggled: ['noStop'],
    toggledDebug: ['proceed', 'stepOver', 'roundtrip'] },
  getters: { ...saving(exceptionStops, 'rtStepOver'), toggled: ['noStop'] },
  globalscope: { module: ['noStop', 'proceed', 'stepOver', 'roundtrip'], interpreted: ['noStop'], run: ['noStop', 'proceed'],
    toggled: ['noStop'], toggledDebug: ['proceed'] },
  innerloops: { module: ['noStop', 'proceed', 'stepOver', 'roundtrip'], interpreted: ['noStop', 'proceed', 'roundtrip'],
    toggledDebug: ['proceed', 'stepOver', 'roundtrip'] },
  loops: { module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'roundtrip', 'rtStepOver'], interpreted: ['noStop', 'proceed', 'stepOver'],
    toggledDebug: ['proceed', 'stepOver'] },
  reservednames: { module: ['noStop', 'proceed', 'roundtrip', 'rtStepOver', 'rtTwice', 'roundtripSave'], interpreted: ['roundtrip'],
    toggledDebug: ['roundtrip'] },
  patterncallbacks: { module: ['noStop', 'proceed', 'roundtrip', 'rtStepOver'], interpreted: ['roundtrip'], toggledDebug: ['roundtrip'] },
  rejections: { module: ['noStop', 'proceed', 'stepOver', 'roundtrip'], interpreted: ['noStop'], toggled: ['noStop'], toggledDebug: ['proceed', 'roundtrip'] },
  forheads: { module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'roundtrip'], interpreted: ['noStop', 'proceed', 'roundtrip'], toggled: ['noStop'],
    toggledDebug: ['proceed'] },
  recursion: { module: [...entries.module, 'rtStepOver'], interpreted: entries.interpreted, toggled: ['noStop'],
    toggledDebug: ['proceed', 'stepOver', 'stepInto', 'roundtrip'] },
  absentglobals: { module: ['noStop', 'proceed', 'stepOver', 'stepInto', 'roundtrip'], interpreted: entries.interpreted,
    toggledDebug: ['proceed', 'stepOver', 'stepInto'] },
  returnedpromises: { module: ['noStop', 'proceed', 'stepOver', 'stepOut', 'roundtrip'], interpreted: ['noStop', 'proceed'],
    toggledDebug: ['proceed'] },
  retries: { module: ['noStop', 'openFails'], toggledDebug: ['proceed', 'stepOver', 'retryClose', 'openFails'] },
  throwsites: { module: ['noStop', 'openFails'], toggledDebug: ['retryClose', 'openFails'] },
  collectionloops: { module: ['noStop', 'proceed', 'roundtrip', 'rtTwice', 'rtStepOver'], interpreted: ['noStop', 'roundtrip'] },
  readerbindings: { module: ['noStop'], interpreted: ['noStop'] },
  latecalls: { module: [...entries.module, 'rtStepOver'], interpreted: entries.interpreted, toggledDebug: ['proceed', 'stepOver', 'roundtrip'] },
  nativehooks: { module: [...entries.module, 'rtStepOver', 'openFails'], interpreted: [...entries.interpreted, 'stepOver'], toggled: ['noStop'],
    toggledDebug: ['proceed', 'stepOver', 'roundtrip', 'retryClose', 'openFails'] },
  supercalls: { module: [...entries.module, 'rtStepOver', 'rtStepInto', 'rtTwice', 'roundtripSave'],
    interpreted: [...entries.interpreted, 'stepOut', 'rtStepOver'], toggledDebug: ['proceed', 'stepOut', 'roundtrip', 'rtStepOver'] },
  nativeaccessors: { module: [...entries.module, 'openFails'], interpreted: entries.interpreted, toggled: ['noStop'],
    toggledDebug: ['proceed', 'stepOver', 'roundtrip', 'retryClose', 'openFails'] },
  assignloops: { module: [...entries.module, 'rtStepOver', 'openFails'], interpreted: entries.interpreted,
    toggledDebug: ['proceed', 'stepOver', 'stepInto', 'stepOut', 'roundtrip', 'retryClose', 'openFails'] },
  repeatedstops: { module: ['noStop', 'proceed', 'openFails'] }
};
export const plan = Object.entries(fixtures).flatMap(([fixture, paths]) => Object.entries(paths).flatMap(([entry, actions]) =>
  actions.map(action => ({ fixture, entry, action, suite: entry === 'module' ? fixture : fixture + '@' + entry }))));
/** Plain modules that the fixtures import; every copy of the fixtures imports its own copies. */
const dependencies = ['dep.js', 'reader.js'];
const STEPS = 400, WINDOWS = 8, DEADLINE = 3000, IDLE = 500;

const here = System.decanonicalize('lively.context/tests/differential/harness.js').replace(/harness\.js$/, '');
const root = 'local://lively-context-differential/';
const unreachable = 'if (globalThis.lvDiff.never) debugger;';
const variants = {
  native: source => source.replace(/\bdebugger;/g, 'globalThis.lvDiff.hits++;'),
  debug: source => source,
  noStop: source => source.replace(/\bdebugger;/g, unreachable),
  interpreted: source => interpretedSource(source),
  interpretedNoStop: source => variants.noStop(interpretedSource(source)),
  toggled: source => source.replace(/\bdebugger;/g, ';'),
  toggledDebug: source => source
};
/** The variants whose interception `setDebuggingEnabled(true)` enables after loading. */
const toggledVariants = ['toggled', 'toggledDebug'];

/**
 * A fixture source parsed with lively.ast or, for syntax that lively.ast does not read, with the parser of the module
 * system's transpiler (see parseForDebugging), whose program has the same statement and declaration nodes.
 */
function parseFixture (source) {
  try { return parse(source); } catch (error) {
    const program = System.get('@lively-env').moduleEnv(here + 'harness.js').parseForDebugging(source)?.program;
    if (!program) throw error;
    return program;
  }
}

/** The variables that the top level of the fixture `source` declares. */
function moduleVariables (source) {
  try { return query.topLevelDeclsAndRefs(parse(source)).declaredNames; } catch (error) { /* syntax that lively.ast does not read */ }
  return parseFixture(source).body.flatMap(node => {
    const declaration = node.type.startsWith('Export') ? node.declaration : node;
    if (declaration?.type === 'ImportDeclaration') return declaration.specifiers.map(specifier => specifier.local.name);
    if (declaration?.type === 'VariableDeclaration') return query.helpers.declIds(declaration.declarations.map(({ id }) => id)).map(id => id.name);
    return declaration?.id ? [declaration.id.name] : [];
  });
}

/** The scenario functions of a fixture source: name, source range and body. */
function scenarioNodes (source) {
  const declaration = parseFixture(source).body.find(node => node.declaration?.declarations?.[0].id.name === 'scenarios');
  return declaration.declaration.declarations[0].init.properties.map(({ key, value, method }) =>
    ({ name: key.name, method, start: value.start, end: value.end, body: value.body }));
}

/** Starts each scenario body with an unreachable stop and a `for…of` loop, so that the debugger interprets it. */
function interpretedSource (source) {
  const prefix = unreachable + ' for (const _ of []) {} ';
  return scenarioNodes(source).reverse().reduce((result, { start, end, body }) => {
    if (body.type === 'BlockStatement') return result.slice(0, body.start + 1) + prefix + result.slice(body.start + 1);
    const arrow = source.indexOf('=>', start) + 2;
    return result.slice(0, arrow) + ' { ' + prefix + 'return (' + result.slice(arrow, end) + '); }' + result.slice(end);
  }, source);
}

/** The effects of a scenario. It lies outside the saved state: a restored computation logs to the same log. */
class EffectLog {
  constructor () { this.entries = []; }
  push (...values) { return this.entries.push(...values); }
  get length () { return this.entries.length; }
  __serialize__ () { return { __expr__: 'System.global.lvDiff.log' }; }
}

const describeError = error => error instanceof Error ? error.name + ': ' + error.message : 'throw ' + show(error);
function show (value) {
  try {
    return JSON.stringify(value, (key, v) => v === undefined ? '<undefined>' : typeof v === 'function' ? `<fn ${v.name}>`
      : typeof v === 'bigint' ? v + 'n' : typeof v === 'symbol' ? String(v) : typeof v === 'number' && !Number.isFinite(v) ? String(v)
        : v instanceof Promise ? '<promise>' : v instanceof Error ? `<${describeError(v)}>` : v instanceof Map || v instanceof Set ? [v.constructor.name, ...v] : v);
  } catch (error) { return '<unshowable: ' + error.message + '>'; }
}

const roundTrip = value => deserialize(JSON.parse(JSON.stringify(serialize(value))));
/** Saves and restores a stopped computation; a failing save is an outcome of its own. */
function restore (continuation) {
  try { return roundTrip(continuation); } catch (error) { throw new Error('save failed: ' + error.message); }
}
const drivers = {
  proceed: c => c.resume(),
  retryClose: c => c.resume(),
  stepOver: c => c.stepOver(),
  stepInto: c => c.stepInto(),
  stepOut: c => c.stepOut(),
  roundtrip: c => restore(c).resume(),
  rtTwice: c => restore(restore(c)).resume(),
  roundtripSave: c => restore(c).resume(),
  rtStepOver: c => restore(c).stepOver(),
  rtStepInto: c => restore(c).stepInto(),
  /** Runs to the next source line of the frame, and proceeds where that line has no statement of the frame. */
  async runToLine (c) {
    try { return await c.runToLine(c.currentFrame.getPC().loc.start.line + 1); } catch (error) {
      if (error?.name !== 'DebuggerActionError') throw error;
      return c.resume();
    }
  }
};

const windows = [];
const macrotask = () => new Promise(resolve => setTimeout(resolve, 0));

/** Resolves to `value`, or to `late` if it does not settle before `deadline`. */
function beforeDeadline (value, deadline, late) {
  let timer;
  return Promise.race([value, new Promise(resolve => { timer = setTimeout(resolve, deadline - Date.now(), late); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Runs a debugger window to completion with `driver`, within the step limit and the deadline, counting windows and
 * stops. At an exception stop, which no action except `retryClose` continues, and after a failing action, the window
 * closes, as a user closes the debugger: at a stop, the pending finally blocks of the computation run (see abandon of
 * Continuation). The window of a `run()` computation answers an exception stop to its caller instead (see startRun).
 */
async function complete ({ continuation, callbacks }, driver, state, deadline) {
  state.windows++;
  let c = continuation, retried = false;
  try {
    for (let steps = 0; c?.isContinuation; steps++) {
      if (steps === STEPS) { state.limit = 'step limit'; return callbacks.onCancel(); }
      if (c.exception && callbacks.onExceptionStop) return callbacks.onExceptionStop(c.exception);
      if (c.exception && (driver !== drivers.retryClose || retried)) {
        state.limit = 'closed at the exception stop ' + describeError(c.exception);
        if (await beforeDeadline(c.abandon(), deadline, state) === state) state.limit += ', its finally blocks never complete';
        return callbacks.onCancel();
      }
      if (c.exception) retried = true;
      if (c.currentFrame.getPC()?.type === 'DebuggerStatement') state.stops++;
      c = await beforeDeadline(driver(c), deadline, state);
      if (c === state) { state.limit = 'action never completes'; return callbacks.onCancel(); }
    }
  } catch (error) { state.limit = 'action failed with ' + describeError(error); return callbacks.onCancel(); }
  callbacks.onComplete(c);
}

/**
 * Starts a `run()` computation; its stop opens a window like a stop of an intercepted module. run() answers an uncaught
 * exception with a continuation stopped at it, which the caller of run() receives as the exception, also after a stop.
 * A computation that completes without a stop or an await gives its value as it is.
 */
function startRun (func, log) {
  const settle = result => {
    if (!result?.isContinuation) return result.returnValue;
    if (result.exception) throw result.exception;
    return new Promise((resolve, reject) => windows.unshift({ continuation: result, callbacks: {
      onComplete: value => value?.isThrowCompletion ? reject(value.error) : resolve(value?.isReturnCompletion ? value.value : value),
      onCancel: () => resolve(undefined),
      onExceptionStop: reject
    } }));
  };
  const result = run(func, null, [log]);
  return isThenable(result) ? result.then(settle) : settle(result);
}

/** Evaluates `source` as a workspace doit in the module `id` and answers its value; a failing doit throws its error. */
async function doitIn (id, source) {
  const { isError, value } = await runEval(source, { System, targetModule: id });
  if (isError) throw value;
  return value;
}

/** Whether `value` is a thenable, as a promise is. */
function isThenable (value) {
  try { return typeof value?.then === 'function'; } catch (error) { return false; }
}

/**
 * The outcome of `start(log)`: its settled result and whether `start` returns a thenable; `driver` runs every debugger
 * window that opens, as a user would. A scenario evaluates source as a workspace doit in the copy of its module
 * `module` with `lvDiff.doit(source)`.
 */
async function outcome (start, driver, save, module) {
  const state = { log: new EffectLog(), stops: 0, windows: 0, limit: '' }, warnings = [], { warn, error } = console;
  globalThis.lvDiff = { hits: 0, never: false, log: state.log, doit: source => doitIn(module, source) };
  console.warn = console.error = (...args) => warnings.push(args.map(String).join(' ').slice(0, 300));
  let result, thenable = false;
  Promise.resolve().then(() => {
    const value = start(state.log);
    thenable = isThenable(value);
    return value;
  }).then(value => ({ value }), error => ({ error })).then(settled => { result = settled; });
  try {
    await macrotask();
    // Without a window to drive, the result settles within IDLE milliseconds or not at all.
    for (let deadline = Date.now() + DEADLINE, idle = Date.now(); Date.now() < deadline;) {
      if (state.windows === WINDOWS) { state.limit = 'window limit'; break; }
      if (windows.length) { await complete(windows.shift(), driver, state, deadline); idle = Date.now(); } else if (!result) {
        if (Date.now() - idle > IDLE) break;
        await macrotask();
      } else { await macrotask(); await macrotask(); if (!windows.length) break; }
    }
    if (result && save && !('error' in result)) {
      try { result = roundTrip({ value: result.value }); } catch (error) { result = { error: new Error('save failed: ' + error.message) }; }
    }
  } finally {
    Object.assign(console, { warn, error });
    for (const { callbacks } of windows.splice(0)) callbacks.onCancel();
  }
  const { log, ...counts } = state;
  const text = !result ? 'TIMEOUT' : 'error' in result ? 'threw ' + describeError(result.error) : show(result.value);
  return { result: text + ' log=' + show(log.entries) + (state.limit ? ` (${state.limit})` : ''), thenable, hits: globalThis.lvDiff.hits, ...counts, warnings };
}

/** Writes and imports every copy of the fixtures; returns the module namespaces per variant and the scenarios per fixture. */
export async function load () {
  const names = Object.keys(fixtures), sources = {}, modules = {}, scenarios = {};
  for (const file of [...dependencies, ...names.map(name => name + '.js')]) sources[file] = await resource(here + file).read();
  for (const [variant, transform] of Object.entries(variants)) {
    for (const [file, source] of Object.entries(sources)) {
      const id = root + variant + '/' + file;
      if (variant === 'native') await System.get('@lively-env').moduleEnv(id).setDebuggingEnabled(false);
      await resource(id).write(dependencies.includes(file) ? source : transform(source));
    }
    modules[variant] = {};
    for (const name of names) {
      const id = root + variant + '/' + name + '.js';
      let exports;
      try { exports = await System.import(id); } catch (error) { throw new Error(`Loading ${id} failed: ${error.message}`); }
      if (exports.throwingEdit) await evaluateThrowingEdit(id, exports.throwingEdit);
      // A fixture that exports `evaluatedInPlace` is evaluated in place with its own source, as the System Browser saves it.
      if (exports.evaluatedInPlace) {
        const mod = System.get('@lively-env').moduleEnv(id);
        await mod.changeSource(await mod.source());
      }
      modules[variant][name] = exports.scenarios;
      // The source that a fixture exports as `doit` runs in each copy of the module as a workspace doit, before its toggle.
      const doit = exports.doit && await runEval(exports.doit, { System, targetModule: id });
      if (doit?.isError) throw new Error(`The doit of ${id} failed: ${doit.value}`);
      if (toggledVariants.includes(variant)) await System.get('@lively-env').moduleEnv(id).setDebuggingEnabled(true);
    }
  }
  for (const name of names) {
    const moduleNames = moduleVariables(sources[name + '.js']);
    scenarios[name] = scenarioNodes(sources[name + '.js']).map(node => {
      const source = (node.method ? 'function ' : '') + sources[name + '.js'].slice(node.start, node.end);
      const selfContained = !query.findGlobalVarRefs(parse('(' + source + ')')).some(ref => moduleNames.includes(ref.name));
      return { name: node.name, source, selfContained };
    });
  }
  return { modules, scenarios };
}

/**
 * Evaluates the loaded module `id` in place with `statement` appended to its source, which then throws at its top
 * level, and then with its own source again.
 */
async function evaluateThrowingEdit (id, statement) {
  const mod = System.get('@lively-env').moduleEnv(id), source = await mod.source();
  const threw = await mod.changeSource(source + '\n' + statement).then(() => false, () => true);
  if (!threw) throw new Error(`The evaluation of ${id} with ${statement} did not throw`);
  await mod.changeSource(source);
}

export async function unload () {
  const env = System.get('@lively-env');
  for (const id of Object.keys(env.loadedModules).filter(id => id.startsWith(root))) await env.moduleEnv(id).unload();
  await resource(root).remove();
  delete globalThis.lvDiff;
}

const compile = source => globalThis.Function('return (' + source + ')')();

/**
 * Reports `{key, native, debugged}` for `action` of every scenario of `fixture` through `entry` whose key `only`
 * matches and that `starting(key)` accepts. Stop actions skip scenarios that reach no debugger statement natively;
 * `run` skips scenarios that use module bindings.
 */
export async function runSuite ({ modules, scenarios }, { fixture, entry, action, suite }, { report, starting, only }) {
  const save = action === 'save' || action === 'roundtripSave', stops = !['noStop', 'save'].includes(action);
  const moduleOf = copy => root + copy + '/' + fixture + '.js';
  for (const { name, source, selfContained } of scenarios[fixture]) {
    const key = suite + '/' + name + ' ' + action;
    if (only && !only.test(key) || entry === 'run' && !selfContained || !starting(key)) continue;
    const native = await outcome(entry === 'run' ? log => compile(variants.native(source))(log) : log => modules.native[fixture][name](log), null, save, moduleOf('native'));
    // `retryClose` and `openFails` also reach the exception stop of a native exception that leaves the scenario.
    if (stops && !native.hits && !(['retryClose', 'openFails'].includes(action) && thrown(native))) continue;
    const variant = entry === 'interpreted' ? (stops ? 'interpreted' : 'interpretedNoStop') : entry === 'toggled' ? 'toggled'
      : entry === 'toggledDebug' ? (stops ? 'toggledDebug' : 'toggled') : stops ? 'debug' : 'noStop';
    const start = entry === 'run' ? log => startRun(compile(stops ? source : variants.noStop(source)), log) : log => modules[variant][fixture][name](log);
    failingOpen = action === 'openFails';
    try { report({ key, native, debugged: await outcome(start, drivers[action], save, moduleOf(variant)) }); } finally { failingOpen = false; }
  }
}

/** The error and the log of the native outcome `native` of a scenario that throws, or undefined. */
function thrown (native) {
  const [, error, log] = /^threw (.*?) (log=.*)$/.exec(native.result) || [];
  return error && { error, log };
}

/**
 * Whether the debugged outcome has the result and the effect log of the native one; with `retryClose`, a scenario that
 * throws natively also has them when its debugger closes at the exception stop with the effects of the native run and
 * the call gives undefined.
 */
export function sameResult (action, { native, debugged }) {
  const exception = action === 'retryClose' && thrown(native);
  return native.result === debugged.result ||
    !!exception && debugged.result === '"<undefined>" ' + exception.log + ' (closed at the exception stop ' + exception.error + ')';
}

/**
 * Whether the debugged outcome matches the native one: the same result and log, one window for the stops of the
 * scenario (none without stops or with `openFails`), without stops a thenable exactly where the native call returns
 * one, and for Proceed, also after a restore, a stop at every debugger statement reached. A call that stops gives its
 * native caller the promise of its result (see deliver of the module debugger).
 * With `retryClose`, a scenario that throws natively also matches when its debugger closes at the exception stop with
 * the effects of the native run, the finally blocks included, and the call gives undefined.
 */
export function matches (action, { native, debugged }) {
  if (action === 'retryClose') return debugged.windows === 1 && sameResult(action, { native, debugged });
  if (native.result !== debugged.result || debugged.windows !== (['noStop', 'save', 'openFails'].includes(action) || !native.hits ? 0 : 1)) return false;
  if (['noStop', 'save'].includes(action) && native.thenable !== debugged.thenable) return false;
  return !['proceed', 'roundtrip', 'rtTwice', 'roundtripSave'].includes(action) || native.hits === debugged.stops;
}

let runtime, open, interception, failingOpen = false;
/** Collects the debugger windows that stops open instead of opening the debugger UI; with `failingOpen`, none opens. */
export function installDebugger () {
  interception = System.debuggerInterception;
  System.debuggerInterception = true;
  runtime = installModuleDebugger(System);
  open = runtime.open;
  runtime.open = async (continuation, callbacks) => {
    if (failingOpen) throw new Error('the debugger window cannot open');
    windows.push({ continuation, callbacks });
  };
}
export function uninstallDebugger () {
  runtime.open = open;
  System.debuggerInterception = interception;
}
