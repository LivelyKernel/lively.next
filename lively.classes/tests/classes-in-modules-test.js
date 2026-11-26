/* global beforeEach, afterEach, describe, it */

import { expect } from 'mocha-es6';
import { initializeClass } from '../runtime.js';
import '../properties.js';
import { resource, createFiles } from 'lively.resources';
import { module } from 'lively.modules';
import { runEval } from 'lively.vm';
import { classToFunctionTransform } from '../class-to-function-transform.js';

// FIXME ???
let m = lively.modules.module('lively.classes/properties.js');
let {
  prepareClassForProperties,
  prepareInstanceForProperties,
  propertiesAndSettingsInHierarchyOf
} = m.recorder;

let spec = {
  'module1.js': "import {B} from './module2.js'; export class A { constructor() { this.x = 3; } }",
  'module2.js': "import {A} from './module1.js'; export class B extends A {}",
  'module3.js': "import {D} from './module4.js'; export class C { constructor() { this.x = 3; } }",
  'module4.js': "import {C} from './module3.js'; export class D extends C {}; export class E extends D {}"
};

let testDir = resource('local://classesinmoduletest/');

describe('circular module deps', function () {
  beforeEach(async () => {
    await createFiles(testDir, spec);
  });

  afterEach(async () => {
    await testDir.remove();
    await module(testDir.join('module1.js').url).unload();
    await module(testDir.join('module2.js').url).unload();
    await module(testDir.join('module3.js').url).unload();
    await module(testDir.join('module4.js').url).unload();
  });

  it('constructor method of superclass that gets loaded later works', async () => {
    let { A } = await module(testDir.join('module1.js').url).load();
    let { B } = await module(testDir.join('module2.js').url).load();
    expect(B.prototype[Symbol.for('lively-instance-initialize')])
      .equals(A.prototype[Symbol.for('lively-instance-initialize')]);
    expect(new B().x).equals(3);
  });

  it('two classes', async () => {
    let { C } = await module(testDir.join('module3.js').url).load();
    let { D } = await module(testDir.join('module4.js').url).load();
    expect(D.prototype[Symbol.for('lively-instance-initialize')])
      .equals(C.prototype[Symbol.for('lively-instance-initialize')]);
    expect(new D().x).equals(3);
  });
});

describe('class name binding in modules', () => {
  const file = resource('local://classnamebindingtest/module.js');

  afterEach(async () => {
    await module(file.url).unload();
    await file.parent().remove();
  });

  it('keeps the class of its methods when the module reassigns the class name', async () => {
    await file.write(`class Example { create () { return new Example(); } }
export function createAfterReassignment () { const original = new Example(); Example = null; return original.create() instanceof original.constructor; }`);
    const { createAfterReassignment } = await module(file.url).load();
    expect(createAfterReassignment()).equals(true);
  });
});

describe('private brand checks in modules', () => {
  const file = resource('local://classbrandchecktest/module.js');

  afterEach(async () => {
    await module(file.url).unload();
    await file.parent().remove();
  });

  it('answers whether an object is an instance of the class, or the class for static private names', async () => {
    await file.write('export class Foo { #brand = 1; static #count = 0; static is(o) { return #brand in o; }' +
      ' static isClass(o) { return (() => #count in o)(); } nested() { return class { #brand; static is(o) { return #brand in o; } }; } }' +
      ' class Sub extends Foo {} class Other { #brand = 2; } const Inner = new Foo().nested();' +
      ' export const checks = [Foo.is(new Foo()), Foo.is(new Sub()), Foo.is(new Other()), Foo.is({_brand: 1}), Foo.is(Foo.prototype),' +
      ' Foo.isClass(Foo), Foo.isClass(Sub), Inner.is(new Inner()), Inner.is(new Foo())];');
    const { Foo, checks } = await module(file.url).load();
    expect(checks).deep.equals([true, true, false, false, false, true, false, true, false]);
    expect(() => Foo.is(1)).throws(TypeError);
  });

  it('refuses a brand check of a private name inside a class nested in the class that declares it', async () => {
    await file.write('export class Foo { #brand; nested() { return class { is(o) { return #brand in o; } }; } }');
    let error;
    try { await module(file.url).load(); } catch (e) { error = e; }
    expect(String(error)).includes('Cannot compile the brand check `#brand in …` inside a class nested in the class that declares #brand');
  });
});

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

let modules;

async function defineModule (modName, modSource) {
  let m = module(testDir.join(modName).url);
  if (modName in modules) await m.changeSource(modSource, { doSave: true, doEval: true });
  else {
    modules[modName] = m;
    await resource(m.id).write(modSource);
    await module(testDir.join(modName).url).load();
  }
  return m;
}

async function evalIn (modName, modSource) {
  let { value } = await runEval(modSource, { targetModule: testDir.join(modName).url, classTransform: classToFunctionTransform });
  return value;
}

describe('inheritance updates', () => {
  beforeEach(async () => {
    modules = {};
    await resource(testDir).ensureExistance();
  });

  afterEach(async () => {
    for (let name in modules) await modules[name].unload();
    await resource(testDir).remove();
  });

  it('subclass gets members when superclass changes', async () => {
    await defineModule('module1.js', 'export class A {}');
    await defineModule('module2.js', "import {A} from './module1.js'; class B extends A {}");

    let obj = await evalIn('module2.js', 'new B()');
    expect(obj).not.have.key('someMethod');
    await defineModule('module1.js', 'export class A {someMethod() { return 23; }}');
    expect(obj.someMethod()).equals(23);
  });

  it('subclass updated when superclass member removed', async () => {
    await defineModule('module1.js', 'export class A {someMethod() { return 23; }}');
    await defineModule('module2.js', "import {A} from './module1.js'; class B extends A {}");
    let obj = await evalIn('module2.js', 'new B()');
    expect(obj.someMethod()).equals(23);
    await defineModule('module1.js', 'export class A {}');
    expect(obj).not.have.key('someMethod');
  });

  it('subclass updated when superclass becomes available', async () => {
    await defineModule('module1.js', 'export var A = undefined');
    await defineModule('module2.js', "import {A} from './module1.js'; class B extends A {}");
    await defineModule('module1.js', 'export class A {someMethod() { return 23; }}');
    let obj = await evalIn('module2.js', 'new B()');
    let A = await evalIn('module1.js', 'A');
    expect(obj.someMethod()).equals(23);
    expect(obj).instanceOf(A);
  });

  describe('properties', () => {
    it('properties defined later reach subclass', async () => {
      await defineModule('module1.js', 'export class A {}');
      await defineModule('module2.js', "import {A} from './module1.js'; class B extends A {}");
      let obj = await evalIn('module2.js', 'new B()');
      await defineModule('module1.js', 'export class A {static get properties() { return {test: {get() { return 3; }}} }}');
      expect(obj.test).equals(3);
    });

    it('properties removed later reach subclass', async () => {
      await defineModule('module1.js', 'export class A {static get properties() { return {test: {get() { return 3; }}} }}');
      await defineModule('module2.js', "import {A} from './module1.js'; class B extends A {}");
      let obj = await evalIn('module2.js', 'new B()');
      await defineModule('module1.js', 'export class A {static get properties() { return {} }}');
      expect(obj).not.have.property('test');
    });

    it('properties updated in subclass', async () => {
      await defineModule('module1.js', 'export class A {static get properties() { return {test: {get() { return 3; }}} }}');
      await defineModule('module2.js', "import {A} from './module1.js'; class B extends A {}");
      let obj = await evalIn('module2.js', 'new B()');
      await defineModule('module1.js', 'export class A {static get properties() { return {test: {get() { return 4; }}} }}');
      expect(obj.test).equals(4);
    });
  });
});
