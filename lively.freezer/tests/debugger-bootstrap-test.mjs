// Saved-world loaders enable debugger interception before loading snapshot modules and keep an explicit opt-out.
// A bundle chunk that loads after the live module system took over registers only modules the live system does not load.
// The bundled debugger runs again over the frozen recorder of a revived module and keeps the values of that module.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { transformSync } from '@swc/core';
import { initializeClass } from 'lively.classes/runtime.js';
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

// The stack reification module of the debugger chunk, bundled for resurrection and run in sloppy mode like a chunk.
// A world that revives the module runs the chunk again, and the runtime then hands the chunk a frozen copy of the
// module recorder (see recorderFor), whose values are those of the revived module.
const debuggerId = 'lively.context/lib/stackReification.js';
const classHolder = `((lively.FreezerRuntime || lively.frozenModules).recorderFor(${JSON.stringify(debuggerId)}, __contextModule__))`;
const currentModuleAccessor = `({ pathInPackage: () => "lib/stackReification.js", package: () => ({ name: "lively.context" }),
  subscribeToToplevelDefinitionChanges: () => () => {}, unsubscribeFromToplevelDefinitionChanges: () => () => {} })`;
const bundledDebugger = new LivelySwcTransform().transform(await readFile(new URL('../../' + debuggerId, import.meta.url), 'utf8'), {
  filename: debuggerId, moduleId: debuggerId, resurrection: true, declarationWrapper: `__varRecorder__[${JSON.stringify(debuggerId + '__define__')}]`,
  classToFunction: { classHolder, functionNode: 'initializeES6ClassForLively', currentModuleAccessor }, exclude: ['System', '__contextModule__']
}).code;
const chunk = transformSync(bundledDebugger, { module: { type: 'systemjs' }, jsc: { target: 'es2022' } }).code.replace(/(['"])use strict\1;/, '');
const world = createContext({ console, document: { location: { href: 'http://fixture.test/' } }, __contextModule__: { id: 'module-debugger.js' } });
world.window = world;
runInContext(`(${runtimeDefinition})()`, world);
const imports = new Proxy({}, { get: (_, name) => name === 'initializeClass' ? initializeClass : function imported () {} });
world.System = { register (deps, declare) { const { setters, execute } = declare(() => {}, world.__contextModule__); setters.forEach(set => set(imports)); execute(); } };
runInContext(chunk, world);
const debuggerRecord = world.lively.FreezerRuntime.registry[debuggerId];
const { arrayHelpers, Continuation } = debuggerRecord.recorder;
const actionNames = ['resume', 'stepOver', 'stepInto', 'stepOut', 'runToLine', 'returnFrom', 'restartFrame', 'applySavedMethod'];
const actions = actionNames.map(name => Continuation.prototype[name]);
debuggerRecord.isRevived = true;
runInContext(chunk, world);
assert.equal(debuggerRecord.recorder.arrayHelpers, arrayHelpers);
assert.equal(typeof arrayHelpers[Symbol.for('lively-serialize-closure')], 'function');
assert.deepEqual(actionNames.map(name => Continuation.prototype[name]), actions, 'The revived Continuation keeps its actions');
console.log('debugger bootstrap: the debugger chunk runs again over the values of a revived module');
