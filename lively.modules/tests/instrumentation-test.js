/* global beforeEach, afterEach, describe, it */

import { expect } from 'mocha-es6';
import { prepareSystem } from './helpers.js';

import { removeSystem } from '../src/system.js';
import module from '../src/module.js';
import { registerPackage } from '../src/packages/package.js';
import { runEval } from 'lively.vm';
import { createFiles, resource } from 'lively.resources';
import { resolveEsmImportMeta, applyKnownModuleFixups } from '../src/instrumentation.js';

describe('CDN import metadata', () => {
  it('fills missing win32 export in @jspm/core browser path shim', () => {
    const id = 'esm://ga.jspm.io/npm:@jspm/core@2.1.0/nodelibs/browser/path.js';
    const source = 'var j=a.sep;var x=a.win32;return { a, x };';
    const patched = applyKnownModuleFixups(id, source);
    const a = { sep: '/', delimiter: ':', win32: null };
    const { x } = new Function('a', patched)(a);
    expect(x).to.not.be.null;
    expect(x.sep).equals('\\');
    expect(x.delimiter).equals(';');
    expect(a.win32).equals(x);
  });
  it('resolves relative assets using either provider', () => {
    for (const provider of ['ga.jspm.io', 'esm.sh']) {
      const id = `esm://${provider}/npm:fixture@1.0.0/index.js`;
      const source = "new URL('./bindings.wasm', import.meta.url).href";
      const prepared = resolveEsmImportMeta(id, source);
      expect(new Function('return ' + prepared)()).equals(`https://${provider}/npm:fixture@1.0.0/bindings.wasm`);
    }
  });

  it('supports import.meta objects and preserves strings, comments, and computed URL access', () => {
    const id = 'esm://ga.jspm.io/npm:fixture@1.0.0/index.js';
    const source = "(function () { /* import.meta */ const text = 'import.meta.url'; const meta = import . meta; return [text, meta['url']]; })()";
    const prepared = resolveEsmImportMeta(id, source);
    expect(new Function('return ' + prepared)()).deep.equals(['import.meta.url', id.replace('esm:', 'https:')]);
    expect(prepared).includes('/* import.meta */');
  });

  it('leaves local module URLs and modules without import metadata unchanged', () => {
    const source = 'export const url = import.meta.url;';
    expect(resolveEsmImportMeta('file:///project/index.js', source)).equals(source);
    expect(resolveEsmImportMeta('https://lively.example/index.js', source)).equals(source);
    const plain = "export const text = 'import.meta.url';";
    expect(resolveEsmImportMeta('esm://ga.jspm.io/index.js', plain)).equals(plain);
  });

  it('rewrites metadata inside class static blocks without parsing their grammar', () => {
    const id = 'esm://ga.jspm.io/npm:fixture@1.0.0/modern.js';
    const source = '(function () { class A { static { this.url = import.meta.url; } } return A.url; })()';
    expect(new Function('return ' + resolveEsmImportMeta(id, source))()).equals(id.replace('esm:', 'https:'));
  });

  it('resolves CDN assets in classes with private fields and methods', () => {
    const id = 'esm://ga.jspm.io/npm:fixture@1.0.0/private.js';
    const source = "(function () { class Asset { #url = import.meta.url; #load() { return new URL('./bindings.wasm', this.#url).href; } load() { return this.#load(); } } return new Asset().load(); })()";
    const prepared = resolveEsmImportMeta(id, source);
    expect(new Function('return ' + prepared)()).equals('https://ga.jspm.io/npm:fixture@1.0.0/bindings.wasm');
  });

  it('preserves a hashbang while resolving CDN import metadata', () => {
    const id = 'esm://esm.sh/fixture@1.0.0/bin.js';
    const hashbang = '#!/usr/bin/env node\n';
    const source = hashbang + "new URL('./bindings.wasm', import.meta.url).href";
    const prepared = resolveEsmImportMeta(id, source);
    expect(prepared.startsWith(hashbang)).equals(true);
    expect(new Function('return ' + prepared.slice(hashbang.length))()).equals('https://esm.sh/fixture@1.0.0/bindings.wasm');
  });

  it('preserves import attributes and modern modules without metadata', () => {
    const id = 'esm://esm.sh/fixture@1.0.0/modern.js';
    const attributes = "import data from './data.json' with { type: 'json' };";
    const source = attributes + '\nexport const url = import.meta.url;';
    const prepared = resolveEsmImportMeta(id, source);
    expect(prepared.startsWith(attributes)).equals(true);
    expect(prepared).includes(JSON.stringify(id.replace('esm:', 'https:')));
    const plain = "export class A { static { this.text = 'import metadata'; } }";
    expect(resolveEsmImportMeta(id, plain)).equals(plain);
  });

  it('distinguishes metadata from property names, regexes, and template text', () => {
    const id = 'esm://ga.jspm.io/fixture.js';
    const source = "(function () { const obj = {import: {meta: 42}}; return [obj.import.meta, obj?.import.meta, /import.meta/.source, `import.meta ${import.meta.url}`]; })()";
    const prepared = resolveEsmImportMeta(id, source);
    expect(new Function('return ' + prepared)()).deep.equals([42, 42, 'import.meta', 'import.meta https://ga.jspm.io/fixture.js']);
  });

  it('leaves unrecognized syntax for the configured transpiler to handle', () => {
    const source = 'export const metadata = import.meta; const unfinished = "';
    expect(resolveEsmImportMeta('esm://ga.jspm.io/fixture.js', source)).equals(source);
  });
});

let dir = 'local://lively.modules-instrumentation-test/';
let testProjectDir = dir + 'test-project-dir/';
let testProjectSpec = {
  'file1.js': "import { y } from './file2.js'; export var x = y + 2;",
  'file2.js': 'export var y = 1;',
  'file3.js': 'var zzz = 4; System.global.z = zzz / 2;',
  'file4.js': 'export default class Foo { static bar() {} }; Foo.bar();',
  'file5.js': "import Foo from './file4.js'; class Bar extends Foo {}",
  'formatter.js': 'exports.format = value => `}export default ${value}`;',
  'file6.mjs': 'export let answer = 42;',
  'file7.mjs': 'export class NativeMap extends Map {}',
  'package.json': JSON.stringify({
    name: 'test-project-1',
    version: '1.2.3',
    main: 'file1.js',
    systemjs: { meta: {
      'file3.js': { format: 'global', exports: 'z' },
      'file7.mjs': { instrument: false }
    } }
  })
};

let S, module1, module3, module4, module5;

async function setup () {
  S = prepareSystem('test', dir);
  module1 = module(S, testProjectDir + 'file1.js');
  module3 = module(S, testProjectDir + 'file3.js');
  module4 = module(S, testProjectDir + 'file4.js');
  module5 = module(S, testProjectDir + 'file5.js');
  try { delete S.global.z; } catch (e) {}
  try { delete S.global.zzz; } catch (e) {}
  await createFiles(testProjectDir, testProjectSpec);
  await S.import(testProjectDir + 'file1.js');
}

function teardown () {
  removeSystem('test');
  return resource(testProjectDir).remove();
}

describe('instrumentation', () => {
  beforeEach(setup);
  afterEach(teardown);

  it('gets access to internal module state', async () => {
    expect(module1).to.have.nested.property('recorder.y', 1);
    expect(module1).to.have.nested.property('recorder.x', 3);
  });

  it('loads CommonJS formatter strings through SystemJS', async () => {
    const formatter = await S.import(testProjectDir + 'formatter.js');
    expect(formatter.format(42)).equals('}export default 42');
  });

  it('captures mjs bindings for evaluation and live source changes', async () => {
    const id = testProjectDir + 'file6.mjs';
    await S.import(id);
    const m = module(S, id);
    expect(m.recorder).to.have.property('answer', 42);
    expect((await runEval('answer', { System: S, targetModule: id })).value).equals(42);
    await m.changeSource('export let answer = 43;');
    expect((await runEval('answer', { System: S, targetModule: id })).value).equals(43);
    expect((await S.import(id)).answer).equals(43);
    expect(await resource(id).read()).equals('export let answer = 43;');
  });

  it('preserves native mjs classes when their package disables instrumentation', async () => {
    await registerPackage(S, testProjectDir);
    const { NativeMap } = await S.import(testProjectDir + 'file7.mjs');
    expect(new NativeMap([['answer', 42]]).get('answer')).equals(42);
  });

  it('modules can (re)define captures', async () => {
    module1.define('y', 2);
    expect(module1.recorder).to.have.property('y', 2);
    module1.define('newVar', 3);
    expect(module1.recorder).to.have.property('newVar', 3);
  });

  it('modules can undefine captures', async () => {
    module1.undefine('y');
    expect(module1.recorder).to.not.have.property('y');
    expect(module1.recorder).to.have.property('x', 3);
  });

  describe('definition callback', () => {
    let recorded;
    beforeEach(() => {
      let origDefine = module1.define;
      module1.define = (varName, value, exportImmediately = true, meta) => {
        recorded = { varName, value, meta };
        return origDefine.call(module1, varName, value, exportImmediately, meta);
      };
    });

    it('with function', async () => {
      await module1.changeSource('function foo() {}');
      expect(recorded.meta.evalId).match(/\d+/);
      expect(recorded).to.containSubset({
        varName: 'foo',
        value: () => module1.recorder.foo,
        meta: { end: 17, moduleSource: 'function foo() {}', start: 0, kind: 'function' }
      });
    });

    it('with class', async () => {
      await module1.changeSource('class Foo {}');
      expect(recorded).to.containSubset({
        varName: 'Foo',
        value: () => module1.recorder.Foo,
        meta: { end: 12, moduleSource: 'class Foo {}', start: 0, kind: 'class' }
      });
    });
  });

  describe('of global modules', () => {
    it('can access local state', () =>
      S.import(`${testProjectDir}file3.js`)
        .then(() => {
          expect(module3).to.have.nested.property('recorder.zzz', 4);
          expect(S.get(testProjectDir + 'file3.js').default).to.have.property('z', 2);
        }));
  });

  describe('classes', function () {
    let supersym = Symbol.for('lively-instance-superclass');

    it('class export is recorded', async () => {
      let exports = await S.import(`${testProjectDir}file4.js`);
      expect(exports.default).is.a('function');
      expect(module4).to.have.nested.property('recorder.Foo');
      expect(exports.default).to.equal(module4.recorder.Foo);
    });

    it('classes have module meta data', async () => {
      await registerPackage(S, testProjectDir);
      await S.import(`${testProjectDir}file4.js`);
      let Foo = module4.recorder.Foo;
      expect(Foo[Symbol.for('lively-instance-superclass')]).equals(Object);
      expect(Foo[Symbol.for('lively-module-meta')]).containSubset({
        package: {
          name: 'test-project-1',
          version: '1.2.3'
        },
        pathInPackage: 'file4.js'
      });
    });

    it('classes are updated when their toplevel superclasses change', async () => {
      await S.import(`${testProjectDir}file5.js`);
      module5.recorder.Bar[Symbol.for('lively-instance-superclass')];
      expect(module5.recorder.Bar[supersym]).equals(module4.recorder.Foo);
      await runEval('export default class Baz {}', { System: S, targetModule: module4.id });
      expect(module5.recorder.Bar[supersym]).equals(module4.recorder.Baz, "didn't update class");
    });
  });
});
