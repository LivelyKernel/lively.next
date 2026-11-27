// Saved-world loaders enable debugger interception before loading snapshot modules and keep an explicit opt-out.
// A bundle chunk that loads after the live module system took over registers only modules the live system does not load.
// The bundled debugger works after a world revives its modules from source and runs the debugger chunk again.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext, runInThisContext } from 'node:vm';
import { rollup } from '@rollup/wasm-node';
import { transformSync } from '@swc/core';
import { parse, query } from 'lively.ast';
import { GlobalInjector } from 'lively.modules/src/import-modification.js';
import { LivelySwcTransform } from '../src/bundler-swc.js';
import { runtimeDefinition } from '../src/util/runtime.js';

const source = await readFile(new URL('../src/util/bootstrap.js', import.meta.url), 'utf8');
const bootstrapSource = source.slice(source.indexOf('export async function bootstrap')).replace('export ', '');
for (const initialSetting of [undefined, false]) {
  for (const options of [{snapshot: 'http://fixture.test/snapshot.json'}, {commit: {name: 'saved'}}, {worldName: 'saved'},
    {filePath: 'saved.json'}]) {
    const settings = [], System = {debuggerInterception: initialSetting, baseURL: 'http://fixture.test/'};
    const load = async () => { settings.push(System.debuggerInterception); };
    const recorder = {World: class {}, loadMorphFromSnapshot: load, loadWorld: async () => ({addMorph () {}, onWindowResize () {}})};
    const context = {
      System, query: {}, window: {addEventListener () {}}, document: {location: {}}, $world: {env: {renderer: {bodyNode: {}}}},
      lively: {modules: {registerPackage: async () => {}, module: () => ({recorder})},
        morphic: {World: {loadFromCommit: load, loadFromDB: load, loadFromResource: load}}},
      polyfills: async () => {}, doBootstrap: false, fastPrepLivelySystem: async () => {}, askBeforeQuit: false,
      resource: () => ({readJson: async () => ({}), join: () => ({})})
    };
    await runInNewContext(`(${bootstrapSource})`, context)({...options, fastLoad: true, logError: err => { throw new Error(err); }});
    assert.deepEqual(settings, [initialSetting ?? true], 'Snapshot modules see the setting before studio initialization');
    assert.equal(context.window.__loadError__, undefined);
  }
}
console.log('debugger bootstrap: interception precedes saved-world loading');

const registerSource = source.match(/\nfunction registerFrozenChunkModules [\s\S]*?\n}\n/)[0];
const loading = 'lively.context/lib/interpreter.js', late = 'lively.context/lib/rewriter.js', url = id => 'http://fixture.test/' + id;
const loaded = {}, liveRecorder = {}, modules = {[loading]: {_recorder: liveRecorder}};
const System = {decanonicalize: url, get: id => loaded[id], set: (id, m) => { loaded[id] = m; }, newModule: exports => ({...exports}),
  REGISTER_INTERNAL: {records: {[url(loading)]: {}}}};
const R = {registry: {[loading]: {recorder: {}}, [late]: {recorder: {}}}, exportsOf: id => ({id})};
const register = runInNewContext(`(${registerSource})`, {lively: {modules: {module: id => modules[id] ||= {}}}});
assert.deepEqual(register(System, R, [loading, late]), [late]);
assert.equal(modules[loading]._recorder, liveRecorder, 'A module that loads from source keeps its recorder');
assert.equal(loaded[url(loading)], undefined, 'A module that loads from source keeps its source module');
assert.deepEqual(loaded[url(late)], {id: late});
assert.equal(modules[late]._recorder, R.registry[late].recorder);
assert.equal(modules[late]._frozenModule, true);
console.log('debugger bootstrap: late bundle chunks keep modules that load from source');

// The debugger chunk of a fast-loaded world: the lively.context modules, bundled for resurrection into one chunk that
// imports the packages they use. A world revives a module whose source differs from its bundle: it runs the module
// from source, puts the exports of the source module into the recorder of the bundled module (see refreshFrozenRecord
// of lively.modules) and runs the chunk again, which then runs the module over a frozen copy of that recorder (see
// recorderFor) and the other modules over their recorders. After each run, also after the revival of every debugger
// module, the debugger works: Array replacements run the native methods for native callers, a debugged function runs,
// stops and proceeds, and so do the functions that debugged code created before.
const contextDir = fileURLToPath(new URL('../../lively.context/', import.meta.url));
/** The transform of the module `moduleId` in a resurrection build (see LivelyRollup), with the recorder of `recorderId`. */
function bundledModule (code, moduleId, recorderId = moduleId) {
  const classHolder = `((lively.FreezerRuntime || lively.frozenModules).recorderFor(${JSON.stringify(recorderId)}, __contextModule__))`;
  const currentModuleAccessor = `({ pathInPackage: () => ${JSON.stringify(moduleId.replace('lively.context/', ''))}, package: () => ({ name: "lively.context" }),
    subscribeToToplevelDefinitionChanges: () => () => {}, unsubscribeFromToplevelDefinitionChanges: () => () => {} })`;
  return new LivelySwcTransform().transform(code, {
    filename: moduleId, moduleId: recorderId, resurrection: true, captureImports: false, sourceMap: false,
    declarationWrapper: `__varRecorder__[${JSON.stringify(recorderId + '__define__')}]`,
    classToFunction: { classHolder, functionNode: 'initializeES6ClassForLively', currentModuleAccessor },
    exclude: ['System', '__contextModule__', ...query.knownGlobals, ...GlobalInjector.getGlobals(null, parse(code))]
  }).code;
}
const packageModule = (id, importer) => import.meta.resolve(id === 'livelyClassesRuntime.js' ? 'lively.classes/runtime.js' : id, pathToFileURL(importer).href);
const build = await rollup({
  input: 'debugger',
  onLog () {},
  plugins: [{
    resolveId (id, importer) {
      if (id === 'debugger') return id;
      const file = id === 'lively.context' ? contextDir + 'index.js' : id.startsWith('.') ? fileURLToPath(new URL(id, pathToFileURL(importer))) : id;
      return file.startsWith(contextDir) ? file : { id: packageModule(id, importer), external: true };
    },
    load: id => id === 'debugger' ? `import '${contextDir}index.js'; export * from '${contextDir}lib/stackReification.js';` +
      `export { installModuleDebugger } from '${contextDir}lib/module-debugger.js';` : null,
    transform: (code, id) => id === 'debugger' ? null : { code: bundledModule(code, 'lively.context/' + id.slice(contextDir.length)), map: null }
  }]
});
const chunk = (await build.generate({ format: 'system' })).output[0].code.replace("'use strict';", 'var __contextModule__ = arguments[1];');
await build.close();

/** Run the System.register module `code`, whose dependencies `load` returns, in sloppy mode like a chunk; answers its exports. */
async function runModule (code, load) {
  let registered;
  runInThisContext(`(function (System, __contextModule__) {\n${code}\n})`)({ register (deps, declare) { registered = { deps, declare }; } }, { id: 'module-debugger.js' });
  const exports = {}, { setters, execute } = registered.declare((name, value) => {
    if (typeof name === 'object') Object.assign(exports, name); else exports[name] = value;
    return value;
  }, { id: 'module-debugger.js' });
  const modules = await Promise.all(registered.deps.map(load));
  setters.forEach((set, i) => set?.(modules[i]));
  execute();
  return exports;
}
runInThisContext(`(${runtimeDefinition})()`);
const runtime = lively.FreezerRuntime, runChunk = () => runModule(chunk, dep => import(dep));
/** Revive the module `id` of the chunk from its source, whose imports of modules of the chunk are their exports. */
async function revive (id) {
  const file = contextDir + id.slice('lively.context/'.length), record = runtime.registry[id];
  const code = transformSync(bundledModule(await readFile(file, 'utf8'), id, 'source:' + id), { module: { type: 'systemjs' }, jsc: { target: 'es2022' } }).code;
  const source = await runModule(code.replace(/(['"])use strict\1;/, ''), dep => {
    const internal = dep === 'lively.context' ? 'lively.context/index.js' : dep.startsWith('.') ? new URL(dep, 'file:///' + id).pathname.slice(1) : '';
    return internal.startsWith('lively.context/') ? runtime.exportsOf(internal) : import(packageModule(dep, file));
  });
  for (const name of record.recorder.__module_exports__) if (name in source) record.recorder[name] = source[name];
  record.isRevived = record.recorder.__revived__ = true;
}

const arrayMethods = () => ['filter', 'map', 'reduce'].map(name => Array.prototype[name]);
const natives = arrayMethods(), debuggedModule = { id: 'fixture.js', debuggingEnabled: true }, env = {}, stops = [];
debuggedModule.System = { get: id => id === '@lively-env' ? env : undefined };
function helper (items) { return items.filter(x => x > 1).map(x => x * 10).reduce((sum, x) => sum + x, 0); }
const compute = (0, eval)('(function compute (items, helper, stop) { const doubled = items.map(x => x * 2).filter(x => x > 2);' +
  ' const total = helper(items); if (stop) debugger; return [doubled, total, items.reduce((sum, x) => sum + x, 0)]; })');
const makeIncrement = (0, eval)('(function makeIncrement () { return x => [x].map(y => y + 1); })');
const debuggedBefore = [], closuresBefore = [];
/** Check the debugger after a run of the chunk, whose exports are `exports`. */
async function check (exports, label) {
  const { enableDebugSupport, disableDebugSupport, installModuleDebugger, run } = exports;
  const state = globalThis[Symbol.for('lively-debugger-state')];
  enableDebugSupport();
  const caller = state.nativeCaller;
  state.nativeCaller = helper;
  try {
    assert.deepEqual([[1, 2].filter(x => x > 1), [1, 2].map(x => x * 2), [1, 2].reduce((a, b) => a + b)], [[2], [2, 4], 3],
      label + ': a native caller of the Array replacements runs the native methods');
  } finally { state.nativeCaller = caller; disableDebugSupport(); }
  assert.deepEqual(arrayMethods(), natives, label + ': disabling debug support restores the native methods');
  const moduleDebugger = installModuleDebugger(debuggedModule.System, { open (continuation, callbacks) { stops.push({ continuation, callbacks }); } });
  const debugged = moduleDebugger.wrapFunction(compute, debuggedModule);
  for (const call of [debugged, ...debuggedBefore]) assert.deepEqual(call([1, 2, 3], helper, false), [[4, 6], 50, 6], label + ': a debugged function runs');
  const pending = debugged([1, 2, 3], helper, true);
  assert.equal(stops.length, 1, label + ': debugger; stops');
  const { continuation, callbacks } = stops.pop();
  callbacks.onComplete(continuation.resume());
  assert.deepEqual(await pending, [[4, 6], 50, 6], label + ': Proceed completes the computation');
  debuggedBefore.push(debugged);
  closuresBefore.push(run(makeIncrement).returnValue);
  for (const increment of closuresBefore) assert.deepEqual(increment(1), [2], label + ': a closure of debugged code runs');
}

await check(await runChunk(), 'bundled');
const actionNames = ['resume', 'stepOver', 'stepInto', 'stepOut', 'runToLine', 'returnFrom', 'restartFrame', 'applySavedMethod'];
const revived = [];
for (const id of ['stackReification.js', 'exception.js', 'interpreter.js', 'module-debugger.js'].map(name => 'lively.context/lib/' + name)) {
  await revive(id);
  revived.push(id.slice('lively.context/lib/'.length));
  const { recorder } = runtime.registry['lively.context/lib/stackReification.js'], { arrayHelpers, Continuation } = recorder;
  const actions = actionNames.map(name => Continuation.prototype[name]);
  const exports = await runChunk();
  assert.equal(recorder.arrayHelpers, arrayHelpers);
  assert.equal(typeof arrayHelpers[Symbol.for('lively-serialize-closure')], 'function');
  assert.deepEqual(actionNames.map(name => Continuation.prototype[name]), actions, 'The revived Continuation keeps its actions');
  await check(exports, 'revived ' + revived.join(', '));
}
console.log('debugger bootstrap: the debugger chunk runs again over the values of revived modules');
