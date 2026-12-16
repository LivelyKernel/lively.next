/* global before, after, describe, it, System */
import { expect } from 'mocha-es6';
import { parse } from 'lively.ast';
import { fun } from 'lively.lang';
import { resource } from 'lively.resources';
import { getSystem, removeSystem, registerPackage, removePackage } from 'lively.modules';
import { serialize, deserialize } from 'lively.serializer2';
import module from 'lively.modules/src/module.js';
import { initializeClass } from 'lively.classes/runtime.js';
import { setNativeBoundaryRuntime } from 'lively.context/lib/stackReification.js';
import { initWasm, isAvailable, swcTransform } from '../swc/browser-transform.js';
import { setupSwcTranspiler, SwcBrowserTranspiler } from '../swc/transpiler-setup.js';
import { setupBabelTranspiler } from '../babel/plugin.js';

const moduleId = 'lively.source-transform/tests/wasm-test-input.js';

/**
 * Calls `test` with a new loader named `name` and removes the loader afterwards. A module debugger that the loader
 * installs handles the stops at native callers of every loader (see installModuleDebugger) until the one from before
 * is restored.
 */
async function withLoader (name, options, test) {
  const boundary = setNativeBoundaryRuntime(undefined);
  setNativeBoundaryRuntime(boundary);
  try { return await test(getSystem(name, options)); } finally {
    setNativeBoundaryRuntime(boundary);
    removeSystem(name);
  }
}

function wasmConfig (overrides = {}) {
  return {
    captureObj: '_rec',
    moduleId,
    exclude: [
      '_rec',
      'System',
      '__contextModule__',
      'lively',
      'undefined'
    ],
    captureImports: true,
    enableExportSplit: true,
    enableComponentTransform: false,
    enableNamespaceTransform: false,
    enableDynamicImportTransform: false,
    enableSystemjsTransform: false,
    enableScopeCapture: true,
    ...overrides
  };
}

function transformWithWasm (source, config = {}) {
  const result = swcTransform(source, wasmConfig(config));
  if (!result) throw new Error('WASM transform did not return a result');
  parse(result.code);
  return result.code;
}

function expectIncludes (code, expected) {
  expect(code.includes(expected)).equals(
    true,
    `Expected transformed code to include:\n${expected}\n\nActual:\n${code}`
  );
}

describe('wasm transform', function () {
  before(async function () {
    if (
      typeof WebAssembly === 'undefined' ||
      typeof fetch === 'undefined' ||
      typeof document === 'undefined'
    ) this.skip();

    const baseURL = typeof System !== 'undefined' ? System.baseURL : location.origin;
    await initWasm(baseURL);
    expect(isAvailable()).equals(true);
  });

  it('keeps the class of its methods when the outer class name is reassigned', async function () {
    const source = 'class Example { create() { return new Example(); } } const original = new Example(); Example = null; export const result = original.create() instanceof original.constructor;';
    const code = transformWithWasm(source, {
      enableScopeCapture: false,
      classToFunction: { classHolder: '_rec', functionNode: 'initializeES6ClassForLively', currentModuleAccessor: 'undefined' }
    });
    let declaration, result;
    const testSystem = {
      register (dependencies, declare) {
        declaration = declare((name, value) => { result = value; return value; }, { id: moduleId });
      }
    };
    new Function('System', 'initializeES6ClassForLively', '_rec', code)(testSystem, initializeClass, {});
    await declaration.execute();
    expect(result).equals(true);
  });

  it('emits parseable System.register output', function () {
    const code = transformWithWasm('var x = 23;');
    expectIncludes(code, 'System.register([], function');
    expectIncludes(code, `_rec = (lively.FreezerRuntime || lively.frozenModules).recorderFor("${moduleId}", __contextModule__);`);
    expectIncludes(code, `_rec.x = 23;`);
  });

  it('registers SWC under its own transpiler id', async function () {
    const modules = new Map();
    const testSystem = {
      baseURL: System.baseURL,
      _loader: {},
      newModule: module => module,
      set: (id, module) => modules.set(id, module),
      get: id => modules.get(id),
      config (config) { Object.assign(this, config); }
    };

    await setupSwcTranspiler(testSystem);
    expect(testSystem.transpiler).equals('lively.transpiler.swc');
    expect(modules.get('lively.transpiler.swc').default.name).equals('SwcBrowserTranspiler');
  });

  it('captures top-level var declarations and references', function () {
    const code = transformWithWasm('var y, z = foo + bar; baz.foo(z, 3);');
    expectIncludes(code, '_rec.y = Object.prototype.hasOwnProperty.call(_rec, "y") ? _rec.y : undefined;');
    expectIncludes(code, '_rec.z = _rec.foo + _rec.bar;');
    expectIncludes(code, '_rec.baz.foo(_rec.z, 3);');
  });

  it('uses the Babel fallback for retained runtime closures', function () {
    const module = {id: moduleId, recorderName: '_rec', sourceAccessorName: '_source'};
    const transpiler = new SwcBrowserTranspiler(System, moduleId, {});
    const transpile = source => transpiler.transpileModule(source, {module}), make = 'export function make(value) { return () => value; }';
    expect(!!transpile(make)).equals(true);
    module.retainRuntimeClosures = true;
    expect([transpile(make), !!transpile('export const value = 2;'), !!transpile('export const read = () => 2;')]).deep.equals([null, true, true]);
    // Closures over the variables of a top-level loop, block or catch clause.
    expect(['export const fs = []; for (const k of ["a"]) fs.push(() => k);', 'export let set; { let n = 0; set = v => { n = v; }; }',
      'try { throw 1; } catch (e) { globalThis.read = () => e; }'].map(transpile)).deep.equals([null, null, null]);
  });

  it('captures iterable references inside generator yield delegation', function () {
    const code = transformWithWasm('function* values() { yield* items; }\nexport var result = [...values()];');
    expectIncludes(code, 'function* values()');
    expectIncludes(code, 'yield* _rec.items;');
    expectIncludes(code, '_rec.values = values;');
    expectIncludes(code, '_export("result", result = _rec.result =');
  });

  it('propagates captured mutations and dependency updates to live exports', async function () {
    const recorder = {};
    const exports = {};
    let declaration;
    const context = { id: moduleId };
    const testSystem = {
      get: () => ({ evaluationStart () {}, evaluationEnd () {} }),
      register (dependencies, factory) {
        declaration = factory((name, value) => {
          if (typeof name === 'object') Object.assign(exports, name);
          else exports[name] = value;
          return value;
        }, context);
      }
    };
    const code = transformWithWasm(`
      import { value } from 'dep';
      export { value as alias };
      let count = 0;
      export { count, count as default };
      export function next() { return count++; }
    `);
    const runtime = { FreezerRuntime: { recorderFor: () => recorder } };
    new Function('System', 'lively', '__contextModule__', code)(testSystem, runtime, context);
    declaration.setters[0]({ value: 3 });
    await declaration.execute();
    expect(exports.alias).equals(3);
    expect(exports.next()).equals(0);
    expect(exports.count).equals(1);
    expect(exports.default).equals(1);
    expect(recorder.count).equals(1);
    declaration.setters[0]({ value: 9 });
    expect(exports.alias).equals(9);
  });
});

describe('classes in modules compiled by SWC and by Babel', function () {
  const dir = 'local://lively.source-transform-class-engines/';
  // Each engine prepares a loader with one transpiler. SWC compiles every module, without the Babel fallback.
  const engines = {
    Babel: S => setupBabelTranspiler(S),
    SWC (S) {
      setupBabelTranspiler(S);
      const translate = async load => {
        const result = new SwcBrowserTranspiler(S, load.name, {}).transpileModule(load.source, { module: load.metadata.module });
        if (!result) throw new Error(`SWC did not compile ${load.name}`);
        return result.code;
      };
      S.translate = translate;
      S._loader.transpilerPromise = Promise.resolve({ translate });
      S.set('lively.transpiler.swc', S.newModule({ default: SwcBrowserTranspiler, translate }));
      S.config({ transpiler: 'lively.transpiler.swc' });
    }
  };
  let count = 0;
  /** Loads `source` with `engine` and answers what `check` answers for its exports and module. */
  async function withModule (engine, source, check) {
    const id = dir + `module${count++}.js`;
    return withLoader('class-engines-' + engine, { baseURL: dir }, async S => {
      S.useModuleTranslationCache = false;
      await engines[engine](S);
      await resource(id).write(source);
      return await check(await S.import(id), module(S, id));
    });
  }

  before(async function () {
    if (typeof WebAssembly === 'undefined' || typeof document === 'undefined') this.skip();
    await initWasm(System.baseURL);
    expect(isAvailable()).equals(true);
  });

  after(() => resource(dir).remove());

  const reassign = 'export function reassign() { const original = new Example(); Example = null; return original.create() instanceof original.constructor; }' +
    ' export const result = reassign();';
  for (const [title, source, expected] of [
    ['keeps the class of its methods when the module reassigns the class name',
      'class Example { create() { return new Example(); } } ' + reassign, true],
    ['keeps the class of its methods when the module reassigns the name of an exported class',
      'export class Example { create() { return new Example(); } } ' + reassign, true],
    ['keeps the class of its methods when the module reassigns the name of a class it exports later',
      'class Example { create() { return new Example(); } } export { Example }; ' + reassign, true],
    ['keeps super native in object literal methods and lowers it in the descriptors of static get properties',
      'class Base { get value() { return 3; } } export class Child extends Base { value() { return {__proto__: {value: 4},' +
      ' value() { return super.value + 1; }, get total() { return (() => super.value + 2)(); }}; }' +
      ' static get properties() { return {inherited: {get() { return super.prototype.value * 10; }}}; } }' +
      ' const object = new Child().value(); export const result = [object.value(), object.total, Child.properties.inherited.get.call(new Child())];',
    [5, 6, 30]],
    ['binds a class named superclass in its methods',
      'export class superclass { m() { return new superclass().constructor === superclass; } } export const result = new superclass().m();', true]
  ]) {
    for (const engine of Object.keys(engines)) {
      it(`${title} (${engine})`, async () => expect(await withModule(engine, source, ({ result }) => result)).deep.equals(expected));
    }
  }

  for (const engine of Object.keys(engines)) {
    it(`locates declarations that follow non-ASCII characters, also to enable debugging (${engine})`, () =>
      withModule(engine, '// λ → 😀\nexport class A { m() { return 1; } }\nexport function f(a) { return a + 1; }', async ({ A, f }, mod) => {
        const meta = A[Symbol.for('lively-object-meta')];
        expect([meta.moduleSource.slice(meta.start, meta.end), fun.extractBody(f)]).deep.equals(['class A { m() { return 1; } }', 'return a + 1;']);
        await mod.setDebuggingEnabled(true);
        const { m } = A.prototype, written = m[Symbol.for('lively-object-meta')];
        expect([new A().m(), !!m[Symbol.for('lively-debug-interception')], written.moduleSource.slice(written.start, written.end)])
          .deep.equals([1, true, 'm() { return 1; }']);
      }));
  }
});

describe('component modules compiled by the loader', function () {
  const dir = 'local://lively.source-transform-component-origin/', id = dir + 'example.cp.js';
  before(async function () {
    if (typeof document === 'undefined') this.skip();
    await resource(dir + 'package.json').write(JSON.stringify({ name: 'component-origin-test', version: '0.1.0' }));
    await resource(id).write("import { component } from 'lively.morphic'; export const Example = component({ name: 'example' });");
    await registerPackage(dir);
  });
  after(async () => {
    await module(System, id).unload();
    await removePackage(dir);
    await resource(dir).remove();
  });

  it('names the module of a component by its package, so that its snapshots do not depend on the loading origin', async () => {
    const { Example } = await System.import(id);
    const json = JSON.stringify(serialize({ Example }));
    expect([Example[Symbol.for('lively-module-meta')].moduleId, json.includes(dir), json.includes('{Example}:component-origin-test/example.cp.js:')])
      .deep.equals(['component-origin-test/example.cp.js', false, true]);
    expect(deserialize(JSON.parse(json)).Example).equals(Example);
  });
});

describe('component definitions of modules that Babel compiles for the debugger', function () {
  const dir = 'local://lively.source-transform-debugged-components/', id = dir + 'panel.js';
  // The module defines a component, evaluates one as a statement and defines one in a function; it has a debugger
  // statement and a closure over a local variable. Its `component` records the descriptors that the module defines.
  const stub = 'export const descriptors = [];\nexport function component (spec) { return { spec }; }\n' +
    'component.for = (generator, meta, system, recorder, name) => {\n' +
    '  const descriptor = { spec: generator().spec, meta: { module: meta.module, export: meta.export }, recorded: recorder ? name : undefined };\n' +
    '  descriptors.push(descriptor);\n  return descriptor;\n};\n';
  const source = "import { component } from './stub.js';\nexport const A = component({ name: 'a' });\ncomponent({ name: 'statement' });\n" +
    "export function make () { const Inner = component({ name: 'inner' }); return Inner; }\n" +
    'export function counter () { let n = 0; return () => ++n; }\nexport function pause (x) { if (x) debugger; return x; }\n';
  // Each loader compiles the module with its transpiler: the SWC loader without debugger interception compiles it with
  // SWC, with interception or for retained closures with Babel.
  const loaders = {
    SWC: S => setupSwcTranspiler(S),
    debugging: async S => { await setupSwcTranspiler(S); S.debuggerInterception = true; },
    retained: async (S, mod) => { await setupSwcTranspiler(S); mod.retainRuntimeClosures = true; },
    Babel: S => setupBabelTranspiler(S)
  };
  /** The descriptors and components that the module defines in `loader`, and how the loader compiled it. */
  function definitions (loader) {
    return withLoader('debugged-components-' + loader, { baseURL: dir }, async S => {
      const mod = module(S, id);
      S.useModuleTranslationCache = false;
      await loaders[loader](S, mod);
      const { A, make } = await S.import(id), { descriptors } = await S.import(dir + 'stub.js');
      return { compiled: [mod.debuggingEnabled, mod.retainRuntimeClosures], A, inner: make(), descriptors };
    });
  }

  before(async function () {
    if (typeof WebAssembly === 'undefined' || typeof document === 'undefined') this.skip();
    await initWasm(System.baseURL);
    await resource(dir + 'stub.js').write(stub);
    await resource(id).write(source);
  });
  after(() => resource(dir).remove());

  it('defines the components that SWC defines, where the module stops at debugger statements or retains closures', async () => {
    const swc = await definitions('SWC');
    expect([swc.descriptors.map(({ spec, meta, recorded }) => [spec.name, meta.export, recorded]), swc.A === swc.descriptors[0], swc.inner])
      .deep.equals([[['a', 'A', 'A'], ['statement', undefined, undefined]], true, { spec: { name: 'inner' } }]);
    for (const [loader, compiled] of [['debugging', [true, false]], ['retained', [false, true]]]) {
      const { A, inner, descriptors, ...result } = await definitions(loader);
      expect([result.compiled, descriptors, A === descriptors[0], inner], loader).deep.equals([compiled, swc.descriptors, true, swc.inner]);
    }
  });

  it('keeps component descriptors of a non-.cp.js module after a source save under the SWC loader', async () => {
    const swc = await definitions('SWC');
    const saved = await withLoader('saved-components-SWC', { baseURL: dir }, async S => {
      const mod = module(S, id);
      S.useModuleTranslationCache = false;
      await setupSwcTranspiler(S);
      await S.import(id);
      const stubMod = await S.import(dir + 'stub.js');
      stubMod.descriptors.length = 0;
      await mod.changeSource(source, { doSave: false });
      const { A, make } = await S.import(id);
      return { A, inner: make(), descriptors: stubMod.descriptors.slice() };
    });
    expect([saved.descriptors, saved.A === saved.descriptors[0], saved.inner])
      .deep.equals([swc.descriptors, true, swc.inner]);
  });

  it('evaluates export default expressions once under SWC and matches the recorder slot', async () => {
    const defaultId = dir + 'default-expr.js';
    await resource(defaultId).write('export let calls = 0;\nclass Box { constructor() { calls++; } }\nexport default new Box();\n');
    try {
      const res = await withLoader('default-expr-SWC', { baseURL: dir }, async S => {
        S.useModuleTranslationCache = false;
        await setupSwcTranspiler(S);
        const mod = await S.import(defaultId);
        const rec = module(S, defaultId).recorder;
        return { calls: mod.calls, sameRef: mod.default === rec.default };
      });
      expect(res).deep.equals({ calls: 1, sameRef: true });
    } finally {
      await resource(defaultId).remove();
    }
  });

  it('keeps the component definitions of a module that is no component module where Babel compiles it as the loader\'s transpiler', async () => {
    const { A, descriptors } = await definitions('Babel');
    expect([A, descriptors]).deep.equals([{ spec: { name: 'a' } }, []]);
  });
});
