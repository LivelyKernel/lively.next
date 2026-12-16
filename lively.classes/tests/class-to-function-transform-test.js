/* global beforeEach, afterEach, describe, it */

import { expect } from 'mocha-es6';

import { string } from 'lively.lang';
import { classToFunctionTransform, lowerClassMethod } from '../class-to-function-transform.js';
import { initializeClass } from '../runtime.js';
import { member } from 'lively.ast/lib/nodes.js';
import { parse } from 'lively.ast/lib/parser.js';
import stringify from 'lively.ast/lib/stringify.js';
import { withMozillaAstDo } from 'lively.ast/lib/mozilla-ast-visitor-interface.js';

function classTemplate (className, superClassName, methodString, classMethodString, classHolder, moduleMeta, useClassHolder = true, start, end, evalId) {
  if (methodString.includes('\n')) methodString = string.indent(methodString, ' ', 4).replace(/^\s+/, '');
  if (classMethodString.includes('\n')) classMethodString = string.indent(classMethodString, ' ', 4).replace(/^\s+/, '');

  if (!className) useClassHolder = false;

  let classFunctionHeader = className ? `function ${className}` : 'function ';
  if (useClassHolder) { classFunctionHeader = `__lively_classholder__.hasOwnProperty("${className}") && typeof __lively_classholder__.${className} === "function" ? __lively_classholder__.${className} : __lively_classholder__.${className} = ${classFunctionHeader}`; }

  let pos = '';
  if (start !== undefined && end !== undefined) {
    pos = `, {
    start: ${start},
    end: ${end}${evalId ? `,\n    evalId: ${evalId}` : ''}
  }`;
  }
  return `(superclass => {
  var __lively_classholder__ = ${classHolder};
  var ${useClassHolder ? '__lively_class__' : (className ? 'Foo' : '__lively_class__')} = ${classFunctionHeader}(__first_arg__) {
    if (__first_arg__ && __first_arg__[Symbol.for("lively-instance-restorer")]) {
    } else {
      return this[Symbol.for("lively-instance-initialize")].apply(this, arguments);
    }
  };${useClassHolder ? `\n  const ${className} = __lively_class__;` : !className ? '' : '\n  var __lively_class__ = Foo;'}
  if (Object.isFrozen(__lively_classholder__) || Object.isFrozen(__lively_class__.prototype)) {
    return __lively_class__;
  }
  return initializeClass(__lively_class__, superclass, ${methodString}, ${classMethodString}, ${ useClassHolder ? '__lively_classholder__' : 'null'}, ${moduleMeta}${pos});
})(${superClassName});`;
}

function classTemplateDecl (className, superClassName, methodString, classMethodString, classHolder, moduleMeta, start, end) {
  return `var ${className} = ${classTemplate(className, superClassName, methodString, classMethodString, classHolder, moduleMeta, true, start, end)}`;
}

let opts = {
  classHolder: { type: 'Identifier', name: '_rec' },
  functionNode: { type: 'Identifier', name: 'initializeClass' },
  addDeclarations: false,
  addClassNameGetter: false
};

describe('class transform', () => {
  const fields = n => `amount = ${n}; valueFromSuper = super.value(); inherited = super.doubled; callback = () => super.value() + 1;`;
  for (const [title, source, expected] of [
    ['preserves native object-method super outside classes and inside ordinary class methods', 'var object = {__proto__: {value: 2},' +
      ' value() { return super.value + 1; }, get total() { return super.value + 2; }}; class Child { value() {' +
      ' return {__proto__: {value: 4}, value() { return super.value + 1; }}.value(); } }' +
      ' [object.value(), object.total, new Child().value()];',
    [3, 4, 5]],
    ['lowers super calls and getters in field initializers and field arrows, also for classes created in object methods and getters',
      'class Base { value() { return this.amount; } get doubled() { return this.amount * 2; } }' +
      ` class Child extends Base { ${fields(3)} } var factory = {make() { return class extends Base { ${fields(3)} }; },` +
      ` get Child() { return class extends Base { ${fields(4)} }; }}; [new Child(), new (factory.make())(), new factory.Child()]` +
      '.map(object => [object.valueFromSuper, object.inherited, object.callback()]);', [[3, 6, 4], [3, 6, 4], [4, 8, 5]]],
    ['lowers private members to underscore properties and initializes static fields on the class',
      'class Base { static base() { return 1; } } class A extends Base { #x = 2; static #s = 3; static y = A.#s + 1;' +
      ' static z = this.y + super.base(); get #g() { return this.#x; } #m() { return this.#g; } m() { return this.#m(); } }' +
      ' [new A().m(), A.y, A.z, Object.hasOwn(new A(), "y")];', [2, 4, 5, false]],
    ['binds classes named like the variables of their definition function',
      'class superclass { m() { return new superclass().constructor === superclass; } }' +
      ' class __lively_class__ { m() { return 2; } } [new superclass().m(), new __lively_class__().m()];', [true, 2]],
    ['evaluates computed keys with the this and arguments around the class',
      'var factory = {key: "dyn", make() { class Inner { [this.key]() { return 2; } [arguments[0]]() { return 3; }' +
      ' static [this.key + 2] = 4; } return [new Inner().dyn(), new Inner().arg(), Inner.dyn2]; }}; factory.make("arg");', [2, 3, 4]],
    ['evaluates computed field keys once, in their order, when the class is defined',
      'var i = 0; class A { ["f" + i++] = 1; static ["s" + i++] = 2; } var a = new A(), b = new A();' +
      ' [Object.keys(a), Object.keys(b), Object.hasOwn(A, "s1"), i];', [['f0'], ['f0'], true, 2]],
    ['evaluates the computed keys of methods and fields in their order and converts each to a property key once',
      'var log = [], f = x => (log.push(x), x), conversions = 0, key = {toString() { conversions++; return "k"; }};' +
      ' class A { [f("m1")]() {} [f("f1")] = 1; static [f("s1")] = 2; [f("m2")]() {} [key] = 3; } new A(); new A();' +
      ' [log, conversions, Object.keys(new A()), typeof A.prototype.m2, A.s1];', [['m1', 'f1', 's1', 'm2'], 1, ['f1', 'k'], 'function', 2]],
    ['lowers compound, logical and update assignments to super members',
      'var keyCalls = 0, keyObj = {toString() { keyCalls++; return "x"; }};' +
      ' class Base { constructor() { this._x = 10; this._y = 0; this._z = null; } get x() { return this._x; } set x(v) { this._x = v; }' +
      ' get y() { return this._y; } set y(v) { this._y = v; } get z() { return this._z; } set z(v) { this._z = v; }' +
      ' static _s = 4; static get s() { return this._s; } static set s(v) { this._s = v; } }' +
      ' class Child extends Base { run() { var r1 = (super.x += 3); var r2 = super.x++; var r3 = ++super.x; var r4 = super.x--;' +
      ' var r5 = (super[keyObj] *= 2); var r6 = super[keyObj]++;' +
      ' var yMiss = (super.y &&= 99); var ySet = (super.y ||= 5); var yKeep = (super.y ||= 77); var zSet = (super.z ??= 8); var zKeep = (super.z ??= 9);' +
      ' return [r1, r2, r3, r4, r5, r6, this._x, yMiss, ySet, yKeep, zSet, zKeep, keyCalls]; }' +
      ' static runStatic() { var a = (super.s += 6); var b = super.s++; return [a, b, this._s]; } }' +
      ' [new Child().run(), Child.runStatic()];',
      [[13, 13, 15, 15, 28, 28, 29, 0, 5, 5, 8, 8, 2], [10, 10, 11]]],
    ['lowers compound assignments to super when the right side also reads super',
      'class Base { constructor() { this._x = 2; this._y = 5; } get x() { return this._x; } set x(v) { this._x = v; }' +
      ' get y() { return this._y; } } class Child extends Base { run() { super.x += super.y; return this._x; } }' +
      ' new Child().run();', 7]
  ]) {
    it(title, () => {
      const _rec = {};
      expect(eval(stringify(classToFunctionTransform(source, opts)))).deep.equals(expected);
    });
  }

  it('lowers computed super compound, logical and update assignments with await in async methods', async () => {
    const source = `
      class Base {
        constructor() { this._x = 10; this._y = 0; this._z = null; }
        get x() { return this._x; } set x(v) { this._x = v; }
        get y() { return this._y; } set y(v) { this._y = v; }
        get z() { return this._z; } set z(v) { this._z = v; }
      }
      class Child extends Base {
        async run() {
          let keyCalls = 0;
          const getKey = async name => { keyCalls++; return name; };
          const getVal = async v => v;
          const r1 = (super[await getKey('x')] += await getVal(5));
          const r2 = (super[await getKey('y')] ||= await getVal(7));
          const r3 = (super[await getKey('y')] ||= await getVal(99));
          const r4 = (super[await getKey('z')] ??= await getVal(11));
          const r5 = (super[await getKey('x')]++);
          const r6 = (++super[await getKey('x')]);
          return { r1, r2, r3, r4, r5, r6, keyCalls, x: this._x, y: this._y, z: this._z };
        }
      }
      new Child().run();
    `;
    const _rec = {};
    const result = await eval(stringify(classToFunctionTransform(source, opts)));
    expect(result).deep.equals({
      r1: 15, r2: 7, r3: 7, r4: 11, r5: 15, r6: 17, keyCalls: 6, x: 17, y: 7, z: 11
    });
  });

  it('lowers computed super compound, logical and update assignments with yield in generator methods', () => {
    const source = `
      class Base {
        constructor() { this._x = 10; this._y = 0; this._z = null; }
        get x() { return this._x; } set x(v) { this._x = v; }
        get y() { return this._y; } set y(v) { this._y = v; }
        get z() { return this._z; } set z(v) { this._z = v; }
      }
      class Child extends Base {
        *gen() {
          let keyCalls = 0;
          const key = name => { keyCalls++; return name; };
          const r1 = (super[key('x')] += yield 'add');
          const r2 = (super[key('y')] ||= yield 'or');
          const r3 = (super[key('y')] ||= yield 'short-circuited');
          const r4 = (super[key('z')] ??= yield 'nullish');
          const r5 = (super[yield 'post']++);
          const r6 = (++super[yield 'pre']);
          return { r1, r2, r3, r4, r5, r6, keyCalls, x: this._x, y: this._y, z: this._z };
        }
      }
      new Child().gen();
    `;
    const _rec = {};
    const g = eval(stringify(classToFunctionTransform(source, opts)));
    expect(g.next().value).equals('add');
    expect(g.next(5).value).equals('or');
    expect(g.next(7).value).equals('nullish');
    expect(g.next(11).value).equals('post');
    expect(g.next('x').value).equals('pre');
    const done = g.next('x');
    expect(done.done).equals(true);
    expect(done.value).deep.equals({
      r1: 15, r2: 7, r3: 7, r4: 11, r5: 15, r6: 17, keyCalls: 4, x: 17, y: 7, z: 11
    });
  });
  it('keeps the class of its methods when the outer class name is reassigned', () => {
    const source = 'class Example { create() { return new Example(); } } var original = new Example(); Example = null; original.create() instanceof original.constructor;';
    const transformed = stringify(classToFunctionTransform(source, opts));
    const _rec = {};
    expect(eval(transformed)).equals(true);
  });

  it('is translated into class initializer function', () =>
    expect(stringify(classToFunctionTransform('class Foo {}', opts))).to.equal(
      classTemplateDecl('Foo', 'undefined', 'undefined', 'undefined', '_rec', 'undefined', 0, 12)));

  it('with class expressions', () =>
    expect(stringify(classToFunctionTransform('var x = class Foo {}', opts))).to.equal(
        `var x = ${classTemplate('Foo', 'undefined', 'undefined', 'undefined', '_rec', 'undefined', false, 8, 20)}`));

  it('with anonymous class expressions', () =>
    expect(stringify(classToFunctionTransform('var x = class {}', opts))).to.equal(
        `var x = ${classTemplate(undefined, 'undefined', 'undefined', 'undefined', '_rec', 'undefined', undefined, 8, 16)}`));

  it('with methods', () =>
    expect(stringify(classToFunctionTransform('class Foo {m() { return 23; }}', opts))).to.equal(
      classTemplateDecl('Foo', undefined, `[{
  key: "m",
  value: function Foo_m_() {
    return 23;
  }
}]`, 'undefined', '_rec', 'undefined', 0, 30)));

  it('with class side methods', () =>
    expect(stringify(classToFunctionTransform('class Foo {static m() { return 23; }}', opts))).to.equal(
      classTemplateDecl('Foo', undefined, 'undefined', `[{
  key: "m",
  value: function Foo_m_() {
    return 23;
  }
}]`, '_rec', 'undefined', 0, 37)));

  it('with class side methods inheritance + super call', () =>
    expect(stringify(classToFunctionTransform('class Foo2 extends Foo {static m() { return super.m() + 1; }}', opts))).to.equal(
      classTemplateDecl('Foo2', 'Foo', 'undefined', `[{
  key: "m",
  value: function Foo2_m_() {
    return initializeClass._get(Object.getPrototypeOf(__lively_class__), "m", this).call(this) + 1;
  }
}]`, '_rec', 'undefined', 0, 61)));

  it('with superclass', () =>
    expect(stringify(classToFunctionTransform('class Foo extends Bar {}', opts))).to.equal(
      classTemplateDecl('Foo', 'Bar', 'undefined', 'undefined', '_rec', 'undefined', 0, 24)));

  it('with supercall', () =>
    expect(stringify(classToFunctionTransform('class Foo extends Bar {m() { super.m(a, b, c); }}', opts))).to.equal(
      classTemplateDecl('Foo', 'Bar', `[{
  key: "m",
  value: function Foo_m_() {
    initializeClass._get(Object.getPrototypeOf(__lively_class__.prototype), "m", this).call(this, a, b, c);
  }
}]`, 'undefined', '_rec', 'undefined', 0, 49)
    ));

  it('with supercall of computed prop', () =>
    expect(stringify(classToFunctionTransform('class Foo extends Bar {m() { super["f-o-o"](a, b, c); }}', opts))).to.equal(
      classTemplateDecl('Foo', 'Bar', `[{
  key: "m",
  value: function Foo_m_() {
    initializeClass._get(Object.getPrototypeOf(__lively_class__.prototype), "f-o-o", this).call(this, a, b, c);
  }
}]`, 'undefined', '_rec', 'undefined', 0, 56)
    ));

  it('super getter', () =>
    expect(stringify(classToFunctionTransform('class Foo extends Bar { get x() { return super.x; }}', opts))).to.equal(
      classTemplateDecl('Foo', 'Bar', `[{
  key: "x",
  get: function get() {
    return initializeClass._get(Object.getPrototypeOf(__lively_class__.prototype), "x", this);
  }
}]`, 'undefined', '_rec', 'undefined', 0, 52)
    ));

  it('with supercall and arguments usage', () =>
    expect(stringify(classToFunctionTransform('class Foo extends Bar {m() { super.m(a, arguments[0], c); }}', opts))).to.equal(
      classTemplateDecl('Foo', 'Bar', `[{
  key: "m",
  value: function Foo_m_() {
    initializeClass._get(Object.getPrototypeOf(__lively_class__.prototype), "m", this).call(this, a, arguments[0], c);
  }
}]`, 'undefined', '_rec', 'undefined', 0, 60)));

  it('constructor is converted to initialize', () =>
    expect(stringify(classToFunctionTransform('class Foo {constructor(arg) { this.x = arg; }}', opts))).to.equal(
      classTemplateDecl('Foo', 'undefined', `[{
  key: Symbol.for("lively-instance-initialize"),
  value: function Foo_initialize_(arg) {
    this.x = arg;
  }
}]`, 'undefined', '_rec', 'undefined', 0, 46)));

  it('super call in constructor is converted to initialize call', () =>
    expect(stringify(classToFunctionTransform('class Foo extends Object { constructor(arg) { super(arg, 23); } }', opts))).to.equal(
      classTemplateDecl('Foo', 'Object', `[{
  key: Symbol.for("lively-instance-initialize"),
  value: function Foo_initialize_(arg) {
    var _this;
    _this = initializeClass._get(Object.getPrototypeOf(__lively_class__.prototype), Symbol.for("lively-instance-initialize"), this).call(this, arg, 23);
    return _this;
  }
}]`, 'undefined', '_rec', 'undefined', 0, 65)));

  it('with export default', () =>
    expect(stringify(classToFunctionTransform('export default class Foo {}', opts))).to.equal(
        `var Foo = ${classTemplate('Foo', 'undefined', 'undefined', 'undefined', '_rec', 'undefined', true, 15, 27)}\nexport default Foo;`));

  it('with export class', () =>
    expect(stringify(classToFunctionTransform('export class Foo {}', opts))).to.equal(
        `export var Foo = ${classTemplate('Foo', 'undefined', 'undefined', 'undefined', '_rec', 'undefined', true, 7, 19)}`));

  it('adds current module accessor', () =>
    expect(
      stringify(classToFunctionTransform('class Foo {}', Object.assign({}, opts, { currentModuleAccessor: member('foo', 'bar') }))))
      .to.equal(
          `var Foo = ${classTemplate('Foo', 'undefined', 'undefined', 'undefined', '_rec', 'foo.bar', true, 0, 12)}`));

  it('add superclass ref when module accessor available and superclass in toplevel scope', () => {
    expect(
      stringify(classToFunctionTransform('var Bar; class Foo extends Bar {}', Object.assign({}, opts, { currentModuleAccessor: member('foo', 'bar') }))))
      .to.equal(`var Bar;
${classTemplateDecl('Foo', `{
  referencedAs: "Bar",
  value: Bar
}`, 'undefined', 'undefined', '_rec', 'foo.bar', 9, 33)}`);
  });

  it('doesnt add superclass ref when not in toplevel scope', () => {
    expect(
      stringify(
        classToFunctionTransform(
          'function zork() { var Bar; class Foo extends Bar {} };',
          Object.assign({}, opts, { currentModuleAccessor: member('foo', 'bar') }))))
      .to.equal(`function zork() {
  var Bar;
${string.indent(classTemplateDecl('Foo', 'Bar', 'undefined', 'undefined', '{}', 'foo.bar', 27, 51), '  ', 1)}
}
;`);
  });
});

describe('class method lowering', () => {
  const source = 'class A extends B { constructor(v) { super(v); this.#x = v; } m(k) { super.y = super[k] + super.z(this.#x); }' +
    ' static s() { return super.s(); } #x; }';

  it('lowers each method of a class as the class transform does', () => {
    const transformed = {};
    withMozillaAstDo(classToFunctionTransform(source, opts), null, (next, node) => {
      if (node.type === 'FunctionExpression' && node.id) transformed[node.id.name] = stringify(node.body);
      next();
    });
    const methods = parse(source).body[0].body.body.filter(member => member.type === 'MethodDefinition');
    expect(Object.fromEntries(methods.map(method => [method.key.name, stringify(lowerClassMethod(method, opts).body)])))
      .deep.equals({ constructor: transformed.A_initialize_, m: transformed.A_m_, s: transformed.A_s_ });
  });

  it('keeps the position of the method and of each node that a lowered node replaces', () => {
    const [constructor] = parse(source).body[0].body.body, { start, end } = constructor.value;
    const lowered = lowerClassMethod(constructor, opts), superCall = lowered.body.body[1].expression;
    expect([lowered.start, lowered.end, superCall.type, source.slice(superCall.start, superCall.end)])
      .deep.equals([start, end, 'AssignmentExpression', 'super(v)']);
  });

  it('gives the code that it generates the position of the written code that the code stands for', () => {
    const methods = parse(source, { locations: true }).body[0].body.body.filter(member => member.type === 'MethodDefinition');
    const [constructor, m] = methods.map(method => {
      const nodes = [];
      withMozillaAstDo(lowerClassMethod(method, opts).body, null, (next, node) => { nodes.push(node); next(); });
      return nodes;
    });
    const written = node => source.slice(node.start, node.end) + ' ' + node.loc.start.column + '-' + node.loc.end.column;
    expect([...constructor, ...m].filter(node => !Number.isFinite(node.start) || !node.loc), 'nodes without a position').deep.equals([]);
    const [declaration, superCall] = constructor[0].body;
    expect([declaration, superCall.expression.right, constructor[0].body.at(-1)].map(written))
      .deep.equals(['{ 35-36', 'super(v) 37-45', '} 60-61'], 'the declaration of _this, the call of super(v) and the return of _this');
    expect(m.filter(node => node.type === 'CallExpression').map(written)).deep.equals([
      'super.y = super[k] + super.z(this.#x) 69-106', 'super.y = super[k] + super.z(this.#x) 69-106', 'super[k] 79-87',
      'super[k] 79-87', 'super.z(this.#x) 90-106', 'super.z(this.#x) 90-106', 'super 90-95'], 'the calls of m');
    expect(opts.functionNode, 'the class system node of the options').deep.equals({ type: 'Identifier', name: 'initializeClass' });
  });

  it('lowers computed super compound assignments with yield and preserves positions', () => {
    const genSource = 'class Child extends Base { *gen(k) { super[k()] += yield "v"; return super[k()]++; } }';
    const [method] = parse(genSource, { locations: true }).body[0].body.body;
    const lowered = lowerClassMethod(method, opts);
    const nodes = [];
    withMozillaAstDo(lowered.body, null, (next, node) => { nodes.push(node); next(); });
    expect(nodes.filter(node => !Number.isFinite(node.start) || !node.loc)).deep.equals([]);
    class Base {
      constructor () { this._x = 10; }
      get x () { return this._x; }
      set x (v) { this._x = v; }
    }
    class Child extends Base {}
    const fn = new Function('initializeClass', '__lively_class__', `return (${stringify(lowered)});`)(initializeClass, Child);
    const inst = new Child();
    const g = fn.call(inst, () => 'x');
    expect(g.next().value).equals('v');
    const done = g.next(4);
    expect([done.done, done.value, inst._x]).deep.equals([true, 14, 15]);
  });
});
