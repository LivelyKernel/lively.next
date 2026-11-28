/* global beforeEach, afterEach, describe, it */

import { expect } from 'mocha-es6';
import { promise, string } from 'lively.lang';
import { prepareSystem } from './helpers.js';

import module, { isModuleLoaded, doesModuleExist } from '../src/module.js';
import { removeSystem, loadedModules, whenLoaded } from '../src/system.js';
import { registerPackage, importPackage } from '../src/packages/package.js';
import { createFiles, resource } from 'lively.resources';
import { fetchResource } from '../src/resource.js';
import { translationCacheKey } from '../src/instrumentation.js';

let dir = 'local://lively.modules-module-test/';
let testDir = dir + 'test-project/';
let module1 = `${testDir}file1.js`;
let S;

describe('module source hashes', () => {
  /** A browser loader whose cache holds `translation` under the key `key` and whose server hashes the source as `hash`. */
  function fixture (baseURL, hash, translation = 'cached source', key = String(hash)) {
    const id = baseURL + 'entry.js';
    const hashes = { '/entry.js': hash };
    let reads = 0;
    const system = {
      baseURL, METADATA: { [id]: {} }, global: { indexedDB: {} }, useModuleTranslationCache: true,
      get: () => ({ browser: true, node: false }),
      _livelyModulesTranslationCache: { fetchStoredModuleSource: async () => ({ source: translation, hash: key }) },
      resource: url => url === id
        ? { isResource: true, ext: () => 'js', read: async () => 'fresh source' }
        : { join: () => ({ exists: async () => true, readJson: async () => { reads++; return hashes; } }) }
    };
    return { system, hashes, reads: () => reads,
      fetch: () => fetchResource.call(system, () => {}, { name: id, metadata: {} }) };
  }

  it('uses the fresh bootstrap hashes without another scan', async () => {
    const f = fixture('http://bootstrap.test/', 22);
    f.system._livelyModulesSourceHashes = f.hashes;
    expect(await f.fetch()).equals('cached source');
    expect(f.reads()).equals(0);
    f.system._livelyModulesSourceHashes = { '/entry.js': 23 };
    expect(await f.fetch()).equals('fresh source');
  });

  it('keeps hashes separate between loaders and reuses each scan', async () => {
    const first = fixture('http://first.test/', 22);
    const second = fixture('http://second.test/', 42);
    expect(await first.fetch()).equals('cached source');
    expect(await second.fetch()).equals('cached source');
    expect(await second.fetch()).equals('cached source');
    expect(first.reads()).equals(1);
    expect(second.reads()).equals(1);
  });

  // A loader that does not mark sources mentioning debugger in its keys stores every translation under the plain
  // source hash, also the ordinary translation of a module with a debugger statement.
  it('serves a translation under the plain source hash that has a debugger statement only while stops are not intercepted', async () => {
    const translation = 'function stop() { debugger; }', f = fixture('http://plain-key.test/', -22, translation);
    f.system._livelyModulesSourceHashes = f.hashes;
    expect(await f.fetch()).equals(translation);
    f.system.debuggerInterception = true;
    expect(await f.fetch()).equals('fresh source');
  });

  // A loader that reuses a translation whose key, read as a number, is the source hash finds no number in the keys
  // of translations with other compile options, such as translations for debugging.
  it('keys translations with other than the default options so that they do not read as the source hash', async () => {
    expect(translationCacheKey(-22, {})).equals('-22');
    const keys = [{ mentionsDebugger: true }, { mentionsDebugger: true, debuggingEnabled: true }, { debuggingEnabled: true },
      { debuggingEnabled: true, retainRuntimeClosures: true }, { embedOriginalCode: false }].map(options => translationCacheKey(-22, options));
    expect(keys.filter(key => !Number.isNaN(Number.parseInt(key)))).deep.equals([]);
    // This loader serves such a translation under its own key.
    const f = fixture('http://debug-key.test/', -22, 'debug translation', keys[1]);
    Object.assign(f.system, { _livelyModulesSourceHashes: f.hashes, debuggerInterception: true });
    f.system.get = name => name === '@lively-env' ? { loadedModules: { [f.system.baseURL + 'entry.js']: { _debuggingEnabled: true } } } : { browser: true, node: false };
    expect(await f.fetch()).equals('debug translation');
  });
});

describe('module loading', () => {
  beforeEach(async () => {
    S = prepareSystem('test', dir);
    await createFiles(testDir, {
      'file1.js': "import { y } from './file2.js'; export var x = y + 1;",
      'file2.js': "import { z } from './file3.js'; export var y = 1 + z;",
      'file3.js': 'export var z = 1;'
    });
  });

  afterEach(async () => {
    removeSystem('test');
    await resource(testDir).remove();
  });

  it('loads files', async () => {
    let exports = await S.import(testDir + 'file1.js');
    expect(exports).to.have.property('x', 3);
  });

  describe('stored translations', function () {
    let stored;
    beforeEach(function () {
      // The browser fetches a module only when its server hash differs from its stored translation.
      if (S.get('@system-env').node) this.skip();
      stored = {};
      S.useModuleTranslationCache = true;
      S._livelyModulesTranslationCache = {
        cacheModuleSource: async (id, hash, source) => { stored[id] = { hash, source, timestamp: Date.now() }; },
        fetchStoredModuleSource: async id => stored[id]
      };
    });
    const fetch = () => {
      S.METADATA[module1] = {};
      return fetchResource.call(S, () => {}, { name: module1, metadata: {} });
    };
    /** Loads `source` as file1.js, then changes the file and answers what is fetched while the server lists the hash of `source`. */
    async function fetchAfterChange (source) {
      await resource(module1).write(source);
      S._livelyModulesSourceHashes = { [module1.replace(S.baseURL, '/')]: string.hashCode(source) };
      await S.import(module1);
      await resource(module1).write('export var changed = true;');
      const fetched = await fetch();
      return fetched === stored[module1].source ? 'stored translation' : fetched;
    }

    it('serves the stored translation of a module the server hashes like its source', async () => {
      expect(await fetchAfterChange('export var x = 1;')).equals('stored translation');
    });

    it('serves a translation without debugging of a module mentioning debugger only while its stops are not intercepted', async () => {
      expect(await fetchAfterChange('export function stop() { debugger; }')).equals('stored translation');
      S.debuggerInterception = true;
      expect(await fetch()).equals('export var changed = true;');
    });

    it('stores the translation of a module compiled for debugging under a key that does not read as the hash of its source', async () => {
      S.debuggerInterception = true;
      await resource(module1).write('export function stop() { debugger; }');
      await S.import(module1);
      expect([module(S, module1).debuggingEnabled, Number.isNaN(Number.parseInt(stored[module1].hash))]).deep.equals([true, true]);
    });

    // The cache holds the translation without debugging under the plain source hash, as loaders store it that do not
    // mark sources mentioning debugger.
    it('compiles a module with a debugger statement for debugging when the cache holds its translation under the plain source hash', async () => {
      const source = 'export function stop() { debugger; }', hash = string.hashCode(source);
      await resource(module1).write(source);
      S._livelyModulesSourceHashes = { [module1.replace(S.baseURL, '/')]: hash };
      await S.import(module1);
      const { source: translation } = stored[module1];
      S._livelyModulesTranslationCache.deleteCachedData = async () => {};
      await module(S, module1).unload();
      stored[module1] = { hash: String(hash), source: translation, timestamp: Date.now() };
      S.debuggerInterception = true;
      await S.import(module1);
      expect(module(S, module1).debuggingEnabled).equals(true);
    });
  });

  it('loads anonymous default functions with runtime closure recording enabled', async () => {
    for (const [index, declaration] of ['function', 'async function', 'function*'].entries()) {
      const id = testDir + `anonymous-default-${index}.js`;
      await resource(id).write(`export default ${declaration} () { return [1].map(value => value)[0]; }`);
      module(S, id).retainRuntimeClosures = true;
      const result = (await S.import(id)).default();
      expect(declaration === 'function*' ? result.next().value : await result).equals(1);
    }
  });

  it('lowers super calls and getters in class fields and field arrows, also in classes created by object methods', async () => {
    const fields = n => `amount = ${n}; valueFromSuper = super.value(); inherited = super.doubled; callback = () => super.value() + 1;`;
    await resource(module1).write('class Base { value() { return this.amount; } get doubled() { return this.amount * 2; } }' +
      ` export class Child extends Base { ${fields(3)} } export const factory = {make() { return class extends Base { ${fields(3)} }; },` +
      ` get Child() { return class extends Base { ${fields(4)} }; }};`);
    const {Child, factory} = await S.import(module1);
    const values = object => [object.valueFromSuper, object.inherited, object.callback()];
    expect([new Child(), new (factory.make())(), new factory.Child()].map(values)).deep.equals([[3, 6, 4], [3, 6, 4], [4, 8, 5]]);
  });

  it('keeps Node polyfills primitive until debugging or source capture is enabled', async function () {
    // Enabling debugging for the first time loads the module debugger, as in the debugger tests.
    this.timeout(30000);
    const primitive = module(S, 'esm://ga.jspm.io/npm:@jspm/core@2.1.0/nodelibs/browser/crypto.js'), ordinary = module(S, module1);
    expect([primitive.embedOriginalCode, ordinary.embedOriginalCode]).deep.equals([false, true]);
    primitive.setSource('export const value = 3;');
    await primitive.setDebuggingEnabled(true);
    expect(primitive.embedOriginalCode).equals(true);
    primitive.embedOriginalCode = ordinary.embedOriginalCode = false;
    expect([primitive.embedOriginalCode, ordinary.embedOriginalCode]).deep.equals([false, false]);
  });

  it('records runtime closure source and shared native bindings without changing function identity', async () => {
    const source = 'export function make(value) { "use strict"; const ledger = {}; function charge(amount) { return value + amount; }' +
      ' return {charge, read: () => value, ledger}; }';
    await resource(module1).write(source);
    module(S, module1).retainRuntimeClosures = true;
    const {make} = await S.import(module1), decanonicalize = S.decanonicalize;
    let account;
    try {
      S.decanonicalize = () => { throw new Error('closure recording must not invoke module resolution'); };
      account = make(2);
    } finally { S.decanonicalize = decanonicalize; }
    const bindings = account.charge[Symbol.for('lively-debug-bindings')], meta = account.charge[Symbol.for('lively-object-meta')];
    expect([account.charge.name, bindings.value]).deep.equals(['charge', 2]);
    bindings.value = 7;
    expect([account.read(), account.charge(3)]).deep.equals([7, 10]);
    expect(source.slice(meta.start, meta.end)).equals('function charge(amount) { return value + amount; }');
    const cells = callback => callback[Symbol.for('lively-debug-bindings')][Symbol.for('lively-debug-binding-cells')];
    expect(cells(account.read).value).equals(cells(account.charge).value);
  });

  it('keeps ordinary and dependency closures native until retention is selected and never intercepts dependencies', async () => {
    const dependency = testDir + 'node_modules/dependency/index.js', mod = module(S, module1);
    for (const id of [module1, dependency, 'esm://example.test/dependency.js']) expect(module(S, id).retainRuntimeClosures).equals(false);
    await resource(module1).write('export function make(value) { return () => ++value; }');
    const callback = (await S.import(module1)).make(1);
    expect([callback[Symbol.for('lively-debug-bindings')], callback[Symbol.for('lively-serialize-closure')], callback()])
      .deep.equals([undefined, undefined, 2]);
    mod.retainRuntimeClosures = true;
    await mod.reload({reloadDeps: false});
    const retained = S.get(module1).make(1);
    expect([retained[Symbol.for('lively-debug-bindings')].value, retained(), mod.debuggingEnabled]).deep.equals([1, 2, false]);
    await resource(dependency).write('export function make(value) { return () => value; } export function stop() { debugger; }');
    S.debuggerInterception = true;
    const {make} = await S.import(dependency);
    expect([module(S, dependency).debuggingEnabled, make(3)[Symbol.for('lively-debug-bindings')]]).deep.equals([false, undefined]);
  });

  it('keeps a class whose source it cannot read native, with one warning, when enabling debugging', async () => {
    await resource(module1).write('export function f() { return 2; }\nexport class A { m() { return 1; } }');
    const {A} = await S.import(module1), mod = module(S, module1), meta = A[Symbol.for('lively-object-meta')], {m} = A.prototype;
    // The class location starts inside its declaration, which cannot be parsed from there.
    A[Symbol.for('lively-object-meta')] = {...meta, start: meta.start + 1};
    const warnings = [], warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try { await mod.setDebuggingEnabled(true); } finally { console.warn = warn; }
    const intercepted = !!S.get(module1).f[Symbol.for('lively-debug-interception')];
    expect([mod.debuggingEnabled, intercepted, A.prototype.m === m, new A().m(), warnings.length]).deep.equals([true, true, true, 1, 1]);
    expect(warnings[0]).includes('class A').and.includes(module1);
  });

  it('keeps the methods of a frozen class native, with one warning, when enabling debugging and evaluating the module', async () => {
    const source = 'export function f() { return 2; }\nexport class A { m() { return 1; } }\nexport class B { n() { return 3; } }';
    await resource(module1).write(source);
    const {A, B} = await S.import(module1), mod = module(S, module1), {m} = A.prototype;
    Object.freeze(A.prototype);
    const warnings = [], warn = console.warn, intercepted = func => !!func[Symbol.for('lively-debug-interception')];
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await mod.setDebuggingEnabled(true);
      expect([mod.debuggingEnabled, intercepted(S.get(module1).f), intercepted(B.prototype.n), A.prototype.m === m, warnings.length])
        .deep.equals([true, true, true, true, 1]);
      await mod.changeSource(source + '\n// evaluated again', {doSave: false});
    } finally { console.warn = warn; }
    expect([new A().m(), intercepted(B.prototype.n), warnings.length]).deep.equals([1, true, 2]);
    expect(warnings[0]).includes('class A').and.includes('interception: m');
  });

  it('enables debugging of anonymous classes and records their methods at their source locations', async () => {
    const intercepted = func => !!func?.[Symbol.for('lively-debug-interception')];
    const location = func => { const { moduleSource, start, end } = func[Symbol.for('lively-object-meta')]; return moduleSource.slice(start, end); };
    for (const [index, source] of [
      'export const A = class { m() { return 1; } };',
      'class Base {} export let A = class extends Base { m() { return 1; } };',
      'export default class { m() { return 1; } }'
    ].entries()) {
      const id = testDir + `anonymous-class-${index}.js`, mod = module(S, id);
      await resource(id).write(source);
      const exports = await S.import(id), klass = exports.A || exports.default;
      await mod.setDebuggingEnabled(true);
      const { m } = klass.prototype;
      expect([mod.debuggingEnabled, intercepted(m), location(m), new klass().m()], source).deep.equals([true, true, 'm() { return 1; }', 1]);
    }
    // Debugging is enabled for a module that default-exports a class expression.
    const id = testDir + 'anonymous-class-expression.js', mod = module(S, id);
    await resource(id).write('export default (class { m() { return 1; } });');
    const klass = (await S.import(id)).default;
    await mod.setDebuggingEnabled(true);
    expect([mod.debuggingEnabled, new klass().m()]).deep.equals([true, 1]);
  });

  it('preserves declaring-class super references in property descriptors', async () => {
    for (const [index, key] of ['properties', "'properties'"].entries()) {
      const id = testDir + `property-descriptors-${index}.js`;
      await resource(id).write('export class Parent { get value() { return 3; } } export class Child extends Parent {' +
        ` static get ${key}() { return {value: {get() { return super.prototype.value + 1; }}}; } }`);
      const {Child} = await S.import(id);
      expect(Child.properties.value.get.call(new Child()), key).equals(4);
      await module(S, id).setDebuggingEnabled(true);
      expect(Child.properties.value.get.call(new Child()), key).equals(4);
    }
  });

  it('imports cached frozen records before the live transpiler is installed', async () => {
    S.config({ transpiler: 'stub-transpiler' });
    S.set(module1, S.newModule({ x: 3 }));
    S.get('@lively-env').loadedModules[module1] = { exports: { x: 3 }, recorder: {} };
    expect(await S.import(module1)).to.have.property('x', 3);
  });

  it('has module interface objects', async () => {
    await S.import(testDir + 'file1.js');
    let m = loadedModules(S)[module1];
    expect(m.id).equals(module1);
    expect(m.record()).containSubset({ exports: { x: 3 }, importers: [], name: module1 });
    /* ... */
  });

  it("module knows it's package", async () => {
    await registerPackage(S, testDir);
    // S.packages["local://lively.modules-module-test/test-project"].configured = true
    // S.get(testDir + "package.json");
    await S.import(testDir + 'file1.js');
    let m = loadedModules(S)[module1];
    expect(m.package()).containSubset({
      address: testDir.replace(/\/$/, '')
    });
    expect(m.pathInPackage()).equals('file1.js');
  });

  it('module scope does not resolve references by default', async () => {
    await registerPackage(S, testDir);
    await S.import(testDir + 'file1.js');
    const scope = await loadedModules(S)[module1].scope();
    expect(scope).containSubset({ refs: [{ name: 'y' }] });
    expect(scope).to.not.have.property('referencesResolved');
    expect(scope.refs[0]).to.not.have.property('decl');
    expect(scope.refs[0]).to.not.have.property('declId');
  });

  it('module resolved scope resolves references', async () => {
    await registerPackage(S, testDir);
    await S.import(testDir + 'file1.js');
    const scope = await loadedModules(S)[module1].resolvedScope();
    expect(scope.resolvedRefMap.get(scope.refs[0])).containSubset({ decl: { type: 'ImportDeclaration' } });
    expect(scope).to.not.property('_referencesResolved');
  });

  it('rename module', async () => {
    await registerPackage(S, testDir);
    await S.import(module1);
    let m = await module(S, module1);
    let module1New = testDir + 'renamed-file1.js';
    await m.renameTo(module1New);
    expect().assert(!await resource(module1).exists(), `file ${module1} still exists`);
    expect().assert(await resource(module1New).exists(), `file ${module1New} does not exists`);
    expect().assert(!loadedModules(S).hasOwnProperty(module1), `${module1} still in loadedModules exists`);
    expect().assert(loadedModules(S).hasOwnProperty(module1New), `${module1New} not in loadedModules`);
    let { x } = S.get(module1New);
    expect(x).equals(3);
  });

  it('copy module', async () => {
    await registerPackage(S, testDir);
    await S.import(module1);
    let m = await module(S, module1);
    let module1New = testDir + 'copied-file1.js';
    await m.copyTo(module1New);
    expect().assert(await resource(module1).exists(), `file ${module1} does not exist anymore`);
    expect().assert(await resource(module1New).exists(), `file ${module1New} does not exists`);
    expect().assert(loadedModules(S).hasOwnProperty(module1), `${module1} not in runtime anymore`);
    expect().assert(loadedModules(S).hasOwnProperty(module1New), `${module1New} not in loadedModules`);
    let { x } = S.get(module1New);
    expect(x).equals(3);
  });

  describe('module exists', () => {
    it('when loaded', async () => {
      await registerPackage(S, testDir);
      await S.import(module1);
      expect(isModuleLoaded(S, module1)).equals(true, 'isLoaded');
      expect(await doesModuleExist(S, module1)).equals(true, 'exists');
    });

    it('when not loaded', async () => {
      await registerPackage(S, testDir);
      expect(isModuleLoaded(S, module1)).equals(false, 'isLoaded');
      expect(await doesModuleExist(S, module1)).equals(true, 'exists');
      expect(module1 in loadedModules(S)).equals(false, 'listed in loadedModules');
    });

    it('not existing', async () => {
      let uri = testDir + 'foo.js';
      await registerPackage(S, testDir);
      expect(isModuleLoaded(S, uri)).equals(false, 'isLoaded');
      expect(await doesModuleExist(S, uri)).equals(false, 'exists');
      expect(uri in loadedModules(S)).equals(false, 'listed in loadedModules');
    });

    it('without package', async () => {
      expect(isModuleLoaded(S, module1)).equals(false, 'isLoaded');
      expect(await doesModuleExist(S, module1)).equals(true, 'exists');
      expect(module1 in loadedModules(S)).equals(false, 'listed in loadedModules');
      let uri = testDir + 'foo.js';
      expect(isModuleLoaded(S, uri)).equals(false, 'isLoaded');
      expect(await doesModuleExist(S, uri)).equals(false, 'exists');
      expect(uri in loadedModules(S)).equals(false, 'listed in loadedModules');
    });
  });

  describe('imports', () => {
    it('adds import', async () => {
      await importPackage(S, testDir);
      let m = await module(S, testDir + 'file1.js');
      await m.addImports([{ exported: 'z', from: testDir + 'file3.js' }]);
      expect(await m.source()).equals("import { y } from './file2.js';\n" +
                                    'import { z } from "./file3.js";\n' +
                                    ' export var x = y + 1;');
      expect(m.recorder.z).equals(1);
    });

    it('removes import', async () => {
      await importPackage(S, testDir);
      let m = await module(S, testDir + 'file1.js');
      expect(await m.source()).equals("import { y } from './file2.js'; export var x = y + 1;");
      try {
        await m.removeImports([{ local: 'y' }]);
      } catch (err) {
        // Causes an error because the code is not longer valid
        // The error is caused by the acornjs parser throwing a syntax error
        // when the module wants to initialize the scope.
        // This used not to be the case in earlier versions of acorn.
        // Since the point of this test is not to test for this exception, we just
        // capture it here to move on with the test.
      }
      expect(await m.source()).equals(' export var x = y + 1;');
      expect().assert(!m.recorder.hasOwnProperty('y'), 'var y not removed from module internals');
    });
  });

  describe('onLoad callbacks', () => {
    it('can be registered lively.modules.whenLoaded', async () => {
      let called = 0;
      whenLoaded(S, testDir + 'file2.js', () => called++);
      await S.import(testDir + 'file1.js');
      await promise.delay(20);
      expect(called).equals(1);
    });

    it('get triggered on import', async () => {
      let called = 0;
      module(S, testDir + 'file2.js').whenLoaded(() => called++);
      await S.import(testDir + 'file1.js');
      await promise.delay(20);
      expect(called).equals(1);
    });

    it('get triggered immediately when module already loaded', async () => {
      await S.import(testDir + 'file1.js');
      let called = 0;
      module(S, testDir + 'file2.js').whenLoaded(() => called++);
      expect(called).equals(1);
    });
  });
});
