/* global describe, it */
import { expect } from 'mocha-es6';
import babel from '@babel/core';
import t from '@babel/types';
import { string, fun } from 'lively.lang';
import { parse, query, transform, nodes, stringify } from 'lively.ast';
import { rewriteToCaptureTopLevelVariables, rewriteToRegisterModuleToCaptureSetters } from '../capturing.js';
import { classToFunctionTransform } from 'lively.classes';
import { defaultClassToFunctionConverterName } from 'lively.vm';
import { objectSpreadTransform } from 'lively.source-transform';
import { livelyPreTranspile, livelyPostTranspile } from '../babel/plugin.js';
import { classToFunctionTransformBabel } from 'lively.classes/class-to-function-transform.js';
import { initializeClass } from 'lively.classes/runtime.js';

function _testVarTfm (descr, options, code, expected, only) {
  // options = 'var y, z = foo + bar; baz.foo(z, 3)';
  // code = '_rec.y = _rec.y || undefined;\n_rec.z = _rec.foo + _rec.bar;\n_rec.baz.foo(_rec.z, 3);'
  if (typeof options === 'string') {
    only = expected;
    expected = code;
    code = options;
    options = {
      recordGlobals: true,
      captureObj: t.Identifier('_rec'),
      varRecorderName: '_rec',
      topLevelVarRecorder: t.Identifier('_rec'),
      topLevelVarRecorderName: '_rec',
      plugin: livelyPreTranspile,
      classToFunction: {
        classHolder: t.Identifier('_rec'),
        functionNode: t.Identifier('_createOrExtendClass')
      }
    };
  } else {
    options = {
      recordGlobals: true,
      captureObj: t.Identifier('_rec'),
      varRecorderName: '_rec',
      topLevelVarRecorder: t.Identifier('_rec'),
      topLevelVarRecorderName: '_rec',
      classToFunction: {
        classHolder: t.Identifier('_rec'),
        functionNode: t.Identifier('_createOrExtendClass')
      },
      plugin: livelyPreTranspile,
      ...options
    };
  }
  return (only ? it.only : it)(descr, () => {
    let { code: result } = babel.transform(code, {
      plugins: [[options.plugin, options]]
    });
    expect(stringify(parse(result))).equals(stringify(parse(expected)));
  });
}

function ignoreFormatCompare (result, expected) {
  return expect(stringify(parse(result))).equals(stringify(parse(expected)));
}

function testVarTfm (descr, options, code, expected) { return _testVarTfm(descr, options, code, expected, false); }
function only_testVarTfm (descr, options, code, expected) { return _testVarTfm(descr, options, code, expected, true); }

function classTemplate (className, superClassName, methodString, classMethodString, classHolder, moduleMeta, useClassHolder = true, start, end, evalId) {
  if (methodString.includes('\n')) methodString = string.indent(methodString, ' ', 2).replace(/^\s+/, '');
  if (classMethodString.includes('\n')) classMethodString = string.indent(classMethodString, ' ', 2).replace(/^\s+/, '');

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
  var ${useClassHolder ? '__lively_class__' : 'Foo'} = ${classFunctionHeader}(__first_arg__) {
    if (__first_arg__ && __first_arg__[Symbol.for("lively-instance-restorer")])
      {} else {
      return this[Symbol.for("lively-instance-initialize")].apply(this, arguments);
    }
  };${useClassHolder ? `\nconst ${className} = __lively_class__;` : '\nvar __lively_class__ = Foo;'}
  if (Object.isFrozen(__lively_classholder__) || Object.isFrozen(__lively_class__.prototype)) {
    return __lively_class__;
  }
  return _createOrExtendClass(__lively_class__, superclass, ${methodString}, ${classMethodString}, ${ useClassHolder ? '__lively_classholder__' : 'null'}, ${moduleMeta}${pos});
})(${superClassName})`;
}

function classTemplateDecl (className, superClassName, methodString, classMethodString, classHolder, moduleMeta, start, end, evalId) {
  return `var ${className} = ${classTemplate(className, superClassName, methodString, classMethodString, classHolder, moduleMeta, true, start, end, evalId)};`;
}

describe('ast.capturing', function () {
  testVarTfm('transformTopLevelVarDeclsForCapturing',
    'var y, z = foo + bar; baz.foo(z, 3)',
    '_rec.y = _rec.y || undefined;\n_rec.z = _rec.foo + _rec.bar;\n_rec.baz.foo(_rec.z, 3);');

  testVarTfm('transformTopLevelVarAndFuncDeclsForCapturing',
    'var z = 3, y = 4; function foo() { var x = 5; }',
    'function foo() {\n  var x = 5;\n}\n\n_rec.foo = foo;\n_rec.z = 3;\n_rec.y = 4;\nfoo;');

  testVarTfm('transformTopLevelVarDeclsAndVarUsageForCapturing',
    'var z = 3, y = 42, obj = {a: "123", b: function b(n) { return 23 + n; }};\n' +
           'function foo(y) { var x = 5 + y.b(z); }\n',
    'function foo(y) {\n  var x = 5 + y.b(_rec.z);\n}\n\n' +
           '_rec.foo = foo;\n' +
           '_rec.z = 3;\n' +
           '_rec.y = 42;\n\n' +
           '_rec.obj = {\n' +
           '  a: "123",\n\n' +
           '  b: function b(n) {\n' +
           '    return 23 + n;\n' +
           '  }\n\n' +
           '};\nfoo;');

  testVarTfm('dont capture excludes / globals',
    { varRecorderName: 'foo', dontTransform: ['baz', 'z'] },
    'var x = 2; y = 3; z = 4; baz(x, y, z)',
    'foo.x = 2;\nfoo.y = 3;\nz = 4;\nbaz(foo.x, foo.y, z);');

  testVarTfm('keep var decls when requested',
    { varRecorderName: 'foo', keepTopLevelVarDecls: true },
    'var x = 2, y = 3; baz(x, y)',
    'foo.x = 2;\n' +
                 'var x = foo.x;\n' +
                 'foo.y = 3;\n' +
                 'var y = foo.y;\n' +
                 'foo.baz(foo.x, foo.y);');

  testVarTfm('properly captures global vars even if redefined in sub-scopes',
    { varRecorderName: 'foo', keepTopLevelVarDecls: true },
    'const baz = 42; function bar(y) { const x = baz + 10; if (y > 10) { const baz = 33; return baz + 10 } return x; }',
            `function bar(y) {
  const x = foo.baz + 10;

  if (y > 10) {
    const baz = 33;
    return baz + 10;
  }

  return x;
}

foo.bar = bar;
foo.baz = 42;
var baz = foo.baz;
bar;`);

  testVarTfm('captures top-level vars referenced outside plain block shadowing scopes',
    { varRecorderName: 'foo' },
    'const p = x => x + 1; function f() { { const p = 3; } return p(2); }',
    `function f() {
  {
    const p = 3;
  }

  return foo.p(2);
}

foo.f = f;
foo.p = x => x + 1;
f;`);

  describe('try-catch', () => {
    testVarTfm("isn't transformed",
      'try { throw {} } catch (e) { e }\n',
      'try {\n  throw {};\n} catch (e) {\n  e;\n}');
  });

  describe('for statement', function () {
    testVarTfm("standard for won't get rewritten",
      'for (var i = 0; i < 5; i ++) { i; }',
      'for (var i = 0; i < 5; i++) {\n  i;\n}');

    testVarTfm("for-in won't get rewritten",
      'for (var x in {}) { x; }',
      'for (var x in {}) {\n  x;\n}');

    testVarTfm("for-of won't get rewritten",
      'for (let x of foo) { x; }',
      'for (let x of _rec.foo) {\n  x;\n}');

    testVarTfm('for-of wont get rewritten 2',
      'for (let [x, y] of foo) { x + y; }',
      'for (let [x, y] of _rec.foo) {\n  x + y;\n}');
  });

  describe('labels', function () {
    testVarTfm('ignores continue',
      'loop1:\nfor (var i = 0; i < 3; i++) continue loop1;',
      'loop1:\nfor (var i = 0; i < 3; i++)\n  continue loop1;');

    testVarTfm('ignores break',
      'loop1:\nfor (var i = 0; i < 3; i++) break loop1;',
      'loop1:\nfor (var i = 0; i < 3; i++)\n  break loop1;');
  });

  describe('es6', () => {
    describe('let + const', () => {
      testVarTfm('captures let as var (...for now)',
        'let x = 23, y = x + 1;',
        '_rec.x = 23;\n_rec.y = _rec.x + 1;');

      testVarTfm('captures const as var (...for now)',
        'const x = 23, y = x + 1;',
        '_rec.x = 23;\n_rec.y = _rec.x + 1;');
    });

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

    describe('enhanced object literals', () => {
      testVarTfm('captures shorthand properties',
        'var x = 23, y = {x};',
        '_rec.x = 23;\n\n_rec.y = {\n  x: _rec.x\n};');
    });

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

    describe('default args', () => {
      testVarTfm('captures default arg',
        'function x(arg = foo) {}',
        'function x(arg = _rec.foo) {}\n_rec.x = x;\nx;');
    });

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

    describe('class', () => {
      describe('with class-to-func transform', () => {
        testVarTfm('normal def',
          'class Foo {\n  a() {\n  return 23;\n  }\n}',
          classTemplateDecl('Foo', 'undefined', '[{\n' +
           '  key: "a",\n' +
           '  value: function Foo_a_() {\n' +
           '    return 23;\n' +
           '  }\n' +
           '}]', '[{\n' +
           '  key: Symbol.for("__LivelyClassName__"),\n' +
           '  get: function get() {\n' +
           '    return "Foo";\n' +
           '  }\n' +
           '}]', '_rec', 'undefined', 0, 38));

        testVarTfm('exported def',
          'export class Foo {}',
                   `export ${classTemplateDecl('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 7, 19)}\n_rec.Foo = Foo;`);

        testVarTfm('exported default def',
          'export default class Foo {}',
                   `${classTemplateDecl('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 15, 27)}\nexport default Foo;`);

        testVarTfm('does not capture class expr',
          'var bar = class Foo {}',
                   `_rec.bar = ${classTemplate('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', false, 10, 22)};`);

        testVarTfm('captures var that has same name as class expr',
          'var Foo = class Foo {}; new Foo();',
                   `_rec.Foo = ${classTemplate('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', false, 10, 22)};\nnew _rec.Foo();`);
      });

      describe('without class-to-func transform', () => {
        let opts = { transformES6Classes: false, captureObj: nodes.id('_rec') };

        testVarTfm('class def',
          opts,
          'class Foo {\n  a() {\n  return 23;\n  }\n}',
          'class Foo {\n  a() {\n    return 23;\n  }\n}\n_rec.Foo = Foo;');

        testVarTfm('exported def',
          opts,
          'export class Foo {}',
          'export class Foo {\n}\n_rec.Foo = Foo;');

        testVarTfm('exported default def',
          opts,
          'export default class Foo {}',
          'export default class Foo {\n}\n_rec.Foo = Foo;');

        testVarTfm('does not capture class expr',
          opts,
          'var bar = class Foo {}',
          '_rec.bar = class Foo {\n};');

        testVarTfm('captures var that has same name as class expr',
          opts,
          'var Foo = class Foo {}; new Foo();',
          '_rec.Foo = class Foo {\n};\nnew _rec.Foo();');
      });
    });

    describe('template strings', () => {
      testVarTfm('ref inside',
        '`${foo}`',
        '`${ _rec.foo }`;');
    });

    describe('computed prop in object literal', () => {
      testVarTfm('is dereferenced via var recorder',
        'var x = {[x]: y};',
        '_rec.x = { [_rec.x]: _rec.y };');
    });

    describe('patterns', () => {
      testVarTfm('captures destructured obj var',
        'var {x} = {x: 3};',
        'var destructured_1 = { x: 3 };\n' +
               '_rec.x = destructured_1.x;');

      testVarTfm('captures destructured obj var with init',
        'var {x = 4} = {x: 3};',
        'var destructured_1 = { x: 3 };\n' +
               '_rec.x = destructured_1.x === undefined ? 4 : destructured_1.x;');

      testVarTfm('captures destructured obj var with list',
        'var {x: [y]} = foo, z = 23;',
        'var destructured_1 = _rec.foo;\n' +
               'var destructured_1$x = destructured_1.x;\n' +
               '_rec.y = destructured_1$x[0];\n' +
               '_rec.z = 23;');

      testVarTfm('captures destructured var with alias',
        'var {x: y} = foo;',
        'var destructured_1 = _rec.foo;\n' +
               '_rec.y = destructured_1.x;');

      testVarTfm('captures destructured deep',
        'var {x: {x: {x}}, y: {y: x}} = foo;',
        'var destructured_1 = _rec.foo;\n' +
               'var destructured_1$x = destructured_1.x;\n' +
               'var destructured_1$x$x = destructured_1$x.x;\n' +
               '_rec.x = destructured_1$x$x.x;\n' +
               'var destructured_1$y = destructured_1.y;\n' +
               '_rec.x = destructured_1$y.y;');

      testVarTfm('captures destructured list with spread',
        'var [a, b, ...rest] = foo;',
        'var destructured_1 = _rec.foo;\n' +
               '_rec.a = destructured_1[0];\n' +
               '_rec.b = destructured_1[1];\n' +
               '_rec.rest = destructured_1.slice(2);');

      testVarTfm('captures destructured list with obj',
        'var [{b}] = foo;',
        'var destructured_1 = _rec.foo;\n' +
               'var destructured_1$0 = destructured_1[0];\n' +
               '_rec.b = destructured_1$0.b;');

      testVarTfm('captures destructured list nested',
        'var [[b]] = foo;',
        'var destructured_1 = _rec.foo;\n' +
               'var destructured_1$0 = destructured_1[0];\n' +
               '_rec.b = destructured_1$0[0];');

      testVarTfm('captures destructured list with obj with default',
        'var [a = 3] = foo;',
        'var destructured_1 = _rec.foo;\n' +
               '_rec.a = destructured_1[0] === undefined ? 3 : destructured_1[0];');

      testVarTfm('captures destructured list with obj with nested default',
        'var [[a = 3]] = foo;',
        'var destructured_1 = _rec.foo;\n' +
               'var destructured_1$0 = destructured_1[0];\n' +
               '_rec.a = destructured_1$0[0] === undefined ? 3 : destructured_1$0[0];');

      testVarTfm('captures destructured list with obj deep',
        'var [{b: {c: [a]}}] = foo;',
        'var destructured_1 = _rec.foo;\n' +
               'var destructured_1$0 = destructured_1[0];\n' +
               'var destructured_1$0$b = destructured_1$0.b;\n' +
               'var destructured_1$0$b$c = destructured_1$0$b.c;\n' +
               '_rec.a = destructured_1$0$b$c[0];');

      testVarTfm('captures rest prop',
        'var {a, b, ...rest} = foo;',
        'var destructured_1 = _rec.foo;\n' +
               '_rec.a = destructured_1.a;\n' +
               '_rec.b = destructured_1.b;\n' +
               'var rest = {};\n' +
               '_rec.rest = rest;\n' +
               '(function () {\n' +
               '  for (var __key in destructured_1) {\n' +
               '    if (__key === "a")\n' +
               '      continue;\n' +
               '    if (__key === "b")\n' +
               '      continue;\n' +
               '    rest[__key] = destructured_1[__key];\n' +
               '  }\n' +
               '}());');
    });

    describe('async', () => {
      testVarTfm('function',
        'async function foo() { return 23 }',
        'async function foo() {\n  return 23;\n}\n_rec.foo = foo;\nfoo;');

      testVarTfm('await',
        'var x = await foo();',
        '_rec.x = await _rec.foo();');

      testVarTfm('exported function',
        'export async function foo() { return 23; }',
        'async function foo() {\n  return 23;\n}\n_rec.foo = foo;\nexport {\n  foo\n};');

      testVarTfm('exported default',
        'export default async function foo() { return 23; }',
        'async function foo() {\n  return 23;\n}\n_rec.foo = foo;\n\nexport default foo;');

      // testVarTfm("export default async function foo() { return 23; }",
      //           "_rec.foo = foo;\nexport default async function foo() {\n    return 23;\n}");
    });

    describe('import', () => {
      testVarTfm('default',
        'import x from "./some-es6-module.js";',
        'import x from "./some-es6-module.js";\n_rec.x = x;');

      testVarTfm('*',
        'import * as name from "module-name";',
        'import * as name from "module-name";\n_rec.name = name;');

      testVarTfm('member',
        'import { member } from "module-name";',
        'import { member } from "module-name";\n_rec.member = member;');

      testVarTfm('member with alias',
        'import { member as alias } from "module-name";',
        'import { member as alias } from "module-name";\n_rec.alias = alias;');

      testVarTfm('multiple members',
        'import { member1 , member2 } from "module-name";',
        'import {\n  member1,\n  member2\n} from "module-name";\n_rec.member1 = member1;\n_rec.member2 = member2;');

      testVarTfm('multiple members with alias',
        'import { member1 , member2 as alias} from "module-name";',
        'import {\n  member1,\n  member2 as alias\n} from "module-name";\n_rec.member1 = member1;\n_rec.alias = alias;');

      testVarTfm('default and member',
        'import defaultMember, { member } from "module-name";',
        'import defaultMember, { member } from "module-name";\n_rec.defaultMember = defaultMember;\n_rec.member = member;');

      testVarTfm('default and *',
        'import defaultMember, * as name from "module-name";',
        'import defaultMember, * as name from "module-name";\n_rec.defaultMember = defaultMember;\n_rec.name = name;');

      testVarTfm('without binding',
        'import "module-name";',
        'import "module-name";');
    });

    describe('manual import', () => {
      let opts = { es6ExportFuncId: '_moduleExport', es6ImportFuncId: '_moduleImport', captureObj: nodes.id('_rec') };

      testVarTfm('default',
        opts,
        'import x from "./some-es6-module.js";',
        '_rec.x = _moduleImport("./some-es6-module.js", "default");');

      testVarTfm('default, declarationWrapper',
        Object.assign({}, opts, { declarationWrapper: { name: '_define', type: 'Identifier' } }),
        'import x from "./some-es6-module.js";',
        '_rec.x = _define("x", "var", _moduleImport("./some-es6-module.js", "default"), _rec);');

      testVarTfm('*',
        opts,
        'import * as name from "module-name";',
        '_rec.name = _moduleImport("module-name");');

      testVarTfm('member',
        opts,
        'import { member } from "module-name";',
        '_rec.member = _moduleImport("module-name", "member");');

      testVarTfm('member with alias',
        opts,
        'import { member as alias } from "module-name";',
        '_rec.alias = _moduleImport("module-name", "member");');

      testVarTfm('multiple members',
        opts,
        'import { member1 , member2 } from "module-name";',
        '_rec.member1 = _moduleImport("module-name", "member1");\n_rec.member2 = _moduleImport("module-name", "member2");');

      testVarTfm('multiple members with alias',
        opts,
        'import { member1 , member2 as alias} from "module-name";',
        '_rec.member1 = _moduleImport("module-name", "member1");\n_rec.alias = _moduleImport("module-name", "member2");');

      testVarTfm('default and member',
        opts,
        'import defaultMember, { member } from "module-name";',
        '_rec.defaultMember = _moduleImport("module-name", "default");\n_rec.member = _moduleImport("module-name", "member");');

      testVarTfm('default and *',
        opts,
        'import defaultMember, * as name from "module-name";',
        '_rec.defaultMember = _moduleImport("module-name", "default");\n_rec.name = _moduleImport("module-name");');

      testVarTfm('without binding',
        opts,
        'import "module-name";',
        '_moduleImport("module-name");');
    });

    describe('export', () => {
      testVarTfm('default named',
        { keepTopLevelVarDecls: true },
        'var x = {x: 23}; export default x;',
        '_rec.x = { x: 23 };\nvar x = _rec.x;\nexport default x;');

      testVarTfm('does not rewrite exports but adds capturing statement',
        'var a = 23;\n' +
               'export var x = a + 1, y = x + 2;' +
               'export default function f() {}\n',
        'function f() {\n}\n' +
               '_rec.f = f;\n' +
               '_rec.a = 23;\n' +
               'export var x = _rec.a + 1;\n' +
               '_rec.x = x;\n' +
               'export var y = _rec.x + 2;\n' +
               '_rec.y = y;\nexport default f;');

      testVarTfm('var',
        { keepTopLevelVarDecls: true },
        'var x = 23; export { x };',
        '_rec.x = 23;\nvar x = _rec.x;\nexport {\n  x\n};');

      testVarTfm('aliased var',
        { keepTopLevelVarDecls: true },
        'var x = 23; export { x as y };',
        '_rec.x = 23;\nvar x = _rec.x;\nexport {\n  x as y\n};');

      testVarTfm('const',
        'export const x = 23;',
        'export const x = 23;\n_rec.x = x;');

      testVarTfm('function decl',
        'export function x() {};',
        'function x() {\n}\n_rec.x = x;\nexport {\n  x\n};\n;');

      testVarTfm('default function decl',
        'export default function x() {};',
        'function x() {\n}\n_rec.x = x;\nexport default x;\n;');

      testVarTfm('class decl',
        'export class Foo {};',
                 `export ${classTemplateDecl('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 7, 19)}\n_rec.Foo = Foo;\n;`);

      testVarTfm('default class decl',
        'export default class Foo {};',
                 `${classTemplateDecl('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 15, 27)}\nexport default Foo;\n;`);

      testVarTfm('class decl without classToFunction',
        { transformES6Classes: false, captureObj: nodes.id('_rec') },
        'export class Foo {};',
        'export class Foo {\n}\n_rec.Foo = Foo;\n;');

      testVarTfm('default class decl without classToFunction',
        { transformES6Classes: false, captureObj: nodes.id('_rec') },
        'export default class Foo {};',
        'export default class Foo {\n}\n_rec.Foo = Foo;\n;');

      testVarTfm('export default expression',
        'export default foo(1, 2, 3);',
        'export default _rec.foo(1, 2, 3);');

      testVarTfm('re-export * import',
        'import * as completions from "./lib/completions.js";\n' +
               'export { completions }',
        'import * as completions from "./lib/completions.js";\n' +
               '_rec.completions = completions;\n' +
               'export {\n  completions\n};');

      testVarTfm('re-export named',
        'export { name1, name2 } from "foo";',
        `import { name1 as __name1__, name2 as __name2__ } from "foo";
_rec.name2 = __name2__;
_rec.name1 = __name1__;
export { __name1__ as name1, __name2__ as name2 };`);

      testVarTfm('export from named',
        'export { name1 as foo1, name2 as bar2 } from "foo";',
        `import { name1 as foo1, name2 as bar2 } from "foo";
_rec.bar2 = bar2;
_rec.foo1 = foo1;
export { foo1, bar2 };`);

      testVarTfm('export bug 1',
        'foo();\nexport function a() {}\nexport function b() {}',
        'function a() {\n}\n_rec.a = a;\nfunction b() {\n}\n_rec.b = b;\n_rec.foo();\nexport {\n  a\n};\nexport {\n  b\n};');

      testVarTfm('export bug 2',
        'export { a } from "./package-commands.js";\n' +
               'export function b() {}\n' +
               'export function c() {}\n',
        'function b() {\n}\n' +
               '_rec.b = b;\n' +
               'function c() {\n}\n' +
               '_rec.c = c;\n' +
               'import {\n  a as __a__\n} from "./package-commands.js";\n' +
               '_rec.a = __a__;\n' +
               'export {\n  __a__ as a\n};\n' +
               'export {\n  b\n};\n' +
               'export {\n  c\n};');
    });

    describe('export obj', () => {
      let opts = {
        es6ExportFuncId: '_moduleExport',
        es6ImportFuncId: '_moduleImport',
        captureObj: nodes.id('_rec'),
        classToFunction: {
          classHolder: nodes.id('_rec'),
          functionNode: nodes.id('_createOrExtendClass'),
          transform: classToFunctionTransform
        }
      };

      testVarTfm('func decl',
        opts,
        'export function foo(a) { return a + 3; };',
        'function foo(a) {\n  return a + 3;\n}\n_rec.foo = foo;\n_moduleExport("foo", _rec.foo);\n;');

      testVarTfm('default anonym func decl',
        opts,
        'export default function () {};',
        '_moduleExport("default", function () {\n});\n;');

      testVarTfm('default func* decl',
        opts,
        'export default function* () {};',
        '_moduleExport("default", function* () {\n});\n;');

      testVarTfm('default function',
        opts,
        'export default function foo() {};',
        'function foo() {\n}\n_rec.foo = foo;\n_moduleExport("default", _rec.foo);\n;');

      testVarTfm('default async func decl',
        opts,
        'export default async function foo() {};',
        'async function foo() {\n}\n_rec.foo = foo;\n_moduleExport("default", _rec.foo);\n;');

      testVarTfm('default class decl',
        opts,
        'export default class Foo {a() { return 23; }};',
        classTemplateDecl('Foo', 'undefined', '[{\n' +
                                                    '  key: "a",\n' +
                                                    '  value: function Foo_a_() {\n' +
                                                    '    return 23;\n' +
                                                    '  }\n' +
                                                    '}]', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 15, 45) +
              '\n_moduleExport("default", _rec.Foo);\n;');

      testVarTfm('class decl, declarationWrapper',
        {
          ...opts,
          classToFunction: {
            classHolder: nodes.id('_rec'),
            functionNode: nodes.id('_createOrExtendClass'),
            declarationWrapper: { name: '_define', type: 'Identifier' },
            transform: classToFunctionTransform
          }
        },
        'export class Foo {a() { return 23; }};',
        'var Foo = _define("Foo", "class", ' +
                classTemplate('Foo', 'undefined', '[{\n' +
                                                  '  key: "a",\n' +
                                                  '  value: function Foo_a_() {\n' +
                                                  '    return 23;\n' +
                                                  '  }\n' +
                                                  '}]', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 'undefined', 7, 37) +
                ', _rec, {\n' +
                '  start: 7,\n' +
                '  end: 37\n' +
                '});\n' +
                '_moduleExport("Foo", _rec.Foo);\n;'

      );

      testVarTfm('named',
        opts,
        'let name1, name2; export { name1, name2 };',
        '_rec.name1 = _rec.name1 || undefined;\n_rec.name2 = _rec.name2 || undefined;\n_moduleExport("name1", _rec.name1);\n_moduleExport("name2", _rec.name2);');

      testVarTfm('var decl, double',
        opts,
        'export var x = 34, y = x + 3;',
        'var x = _rec.x = 34;\nvar y = _rec.y = _rec.x + 3;\n_moduleExport("x", _rec.x);\n_moduleExport("y", _rec.y);');

      testVarTfm('let decl',
        opts,
        'export let x = 34;',
        'let x = _rec.x = 34;\n_moduleExport("x", _rec.x);');

      testVarTfm('let decl, declarationWrapper',
        Object.assign({}, opts, { declarationWrapper: { name: '_define', type: 'Identifier' } }),
        'export let x = 34;',
        'let x = _rec.x = _rec._define("x", "let", 34, _rec, { start: 11, end: 17 });\n_moduleExport("x", _rec.x);');

      testVarTfm('name aliased',
        opts,
        'let name1; export { name1 as default };',
        '_rec.name1 = _rec.name1 || undefined;\n_moduleExport("default", _rec.name1);');

      testVarTfm('* from',
        opts,
        'export * from "foo";',
        'for (var _moduleExport__iterator__ in _moduleImport("foo"))\n' +
              '  _moduleExport(_moduleExport__iterator__, _moduleImport("foo", _moduleExport__iterator__));');

      testVarTfm('named from',
        opts,
        'export { name1, name2 } from "foo"',
        '_moduleExport("name1", _moduleImport("foo", "name1"));\n_moduleExport("name2", _moduleImport("foo", "name2"));');

      testVarTfm('named from aliased',
        opts,
        'export { name1 as foo1, name2 as bar2 } from "foo";',
        '_moduleExport("foo1", _moduleImport("foo", "name1"));\n_moduleExport("bar2", _moduleImport("foo", "name2"));');
    });
  });
});

describe('declarations', () => {
  let opts = {
    // es6ExportFuncId: '_moduleExport',
    // es6ImportFuncId: '_moduleImport',
    keepTopLevelVarDecls: true,
    declarationWrapper: t.Identifier('_define'),
    captureObj: nodes.id('_rec'),
    addSourceMeta: false,
    classToFunction: {
      classHolder: nodes.id('_rec'),
      functionNode: nodes.id('_createOrExtendClass')
    }
  };

  testVarTfm(
    'wraps literals that are exported as defaults',
    opts,
    'export default 32',
    '_rec.$exportedLiteral = 32;\nvar $exportedLiteral = _rec.$exportedLiteral;\nexport default $exportedLiteral;');

  testVarTfm(
    'can be wrapped in define call',
    { ...opts, keepTopLevelVarDecls: false },
    'var x = 23;',
    '_rec.x = _define("x", "var", 23, _rec);');

  testVarTfm(
    'assignments are wrapped in define call',
    opts,
    'x = 23;',
    '_rec.x = _define("x", "assignment", 23, _rec);'
  );

  it('wraps compound, logical and update assignments with computed values', () => {
    const src = 'let count = 0; function inc(k) { const a = count++; const b = ++count; const c = (count += k); const d = (count ||= 10); const e = (count &&= 12); return [a, b, c, d, e]; }';
    const { code } = babel.transform(src, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: true, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), ...opts
      }]]
    });
    const _rec = {}, events = [];
    const _define = (name, kind, value) => { events.push([name, kind, value]); return value; };
    new Function('_rec', '_define', code)(_rec, _define);
    expect(_rec.inc(3)).deep.equals([0, 2, 5, 5, 12]);
    expect(_rec.count).equals(12);
    expect(events.filter(([n]) => n === 'count')).deep.equals([
      ['count', 'let', 0],
      ['count', 'assignment', 1],
      ['count', 'assignment', 2],
      ['count', 'assignment', 5],
      ['count', 'assignment', 12]
    ]);
  });

  it('preserves destructuring assignment defaults, member targets and await expressions', async () => {
    const src = 'let topA; async function run(o, g) { let a, b; const d = 1; ({ a, b = d } = o); const t = {}; ({ a: t.x, b: t.y = d } = o); let c; ({ a: c, b: topA = await g() } = o); return [a, b, t, c, topA]; }';
    const { code } = babel.transform(src, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: true, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), ...opts
      }]]
    });
    const _rec = {}, events = [];
    const _define = (name, kind, value) => { events.push([name, kind, value]); return value; };
    new Function('_rec', '_define', code)(_rec, _define);
    expect(await _rec.run({ a: 5 }, async () => 9)).deep.equals([5, 1, { x: 5, y: 1 }, 5, 9]);
    expect(_rec.topA).equals(9);
    expect(events.some(([n, k, v]) => n === 'topA' && k === 'assignment' && v === 9)).equals(true);
  });

  testVarTfm(
    'define call works for destructured exports',
    opts,
    'export const { a, b: renamedB } = { a: 1, b: 2 };',
    'export const { a, b: renamedB } = { a: 1, b: 2 };\n_rec.a = _define("a", "assignment", a, _rec);\n_rec.renamedB = _define("renamedB", "assignment", renamedB, _rec);'
  );

  it('does not pollute local bindings named like a free variable in a nested function', () => {
    const src = 'const f = function (a) { return a + k; }; function run() { const results = { a: 1, b: 2 }; const seen = []; for (const [k, v] of Object.entries(results)) seen.push(k + "=" + v); const keys = Object.keys(results).filter(k => k.startsWith("a")); const t = (k, g) => k + g; return [seen, keys, t("x", "y")]; }';
    const { code } = babel.transform(src, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: true, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'),
        dontTransform: ['Object'], ...opts
      }]]
    });
    const _rec = { k: 100 };
    const _define = (name, kind, value) => value;
    new Function('_rec', '_define', code)(_rec, _define);
    expect(_rec.run()).deep.equals([['a=1', 'b=2'], ['a'], 'xy']);
    expect(_rec.f(5)).equals(105);
  });

  it('captures free variables in default parameters even when shadowed by body declarations', () => {
    const src =
      'const p = (a = k) => { let k = 100; return [a, k]; };' +
      ' function q(a = k) { var k = 200; return [a, k]; }' +
      ' const s = (a = k, b = a) => { let k = 300; return [a, b, k]; };' +
      ' const c = ({ [k]: x = k } = obj) => { let k = 400; return [x, k]; };';
    const { code } = babel.transform(src, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: true, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), ...opts
      }]]
    });
    const _rec = { k: 'key7', obj: { key7: undefined } };
    const _define = (name, kind, value) => value;
    new Function('_rec', '_define', '"use strict";\n' + code)(_rec, _define);
    expect(_rec.p()).deep.equals(['key7', 100]);
    expect(_rec.q()).deep.equals(['key7', 200]);
    expect(_rec.s()).deep.equals(['key7', 'key7', 300]);
    expect(_rec.c()).deep.equals(['key7', 400]);
  });

  it('rewrites and notifies non-declaring for-of and for-in heads in strict mode', () => {
    const src =
      'let a = 0, b = 0;' +
      ' function run(items, obj) {' +
      '   const seen = [];' +
      '   for (a of [1, 2]) seen.push(a);' +
      '   for ({ a, b = 9 } of items) seen.push([a, b]);' +
      '   for ([a, b] of [[4, 5]]) seen.push([a, b]);' +
      '   for (a in obj) seen.push(a);' +
      '   return seen;' +
      ' }';
    const { code } = babel.transform(src, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: false, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), ...opts
      }]]
    });
    const _rec = {};
    const events = [];
    const _define = (name, kind, value) => { events.push([name, kind, value]); return value; };
    new Function('_rec', '_define', '"use strict";\n' + code)(_rec, _define);
    expect(_rec.run([{ a: 3 }], { x: 1 })).deep.equals([1, 2, [3, 9], [4, 5], 'x']);
    expect([_rec.a, _rec.b]).deep.equals(['x', 5]);
    expect(events.filter(([n, k]) => n === 'a' && k === 'assignment').map(([, , v]) => v)).deep.equals([1, 2, 3, 4, 'x']);
  });

  it('captures computed and numeric keys in top-level destructured declarations', () => {
    const src =
      'let calls = 0; const getKey = () => { calls++; return "foo"; }; const def = 42;' +
      ' const obj = { foo: undefined, 0: "zero", extra: 9 };' +
      ' const { [getKey()]: val = def, 0: z, ...rest } = obj;';
    const { code } = babel.transform(src, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: false, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), ...opts
      }]]
    });
    const _rec = {};
    const _define = (name, kind, value) => value;
    new Function('_rec', '_define', '"use strict";\n' + code)(_rec, _define);
    expect([_rec.calls, _rec.val, _rec.z, _rec.rest]).deep.equals([1, 42, 'zero', { extra: 9 }]);
  });

  testVarTfm('define call works for exports 1', opts, 'export var x = 23;',
    'export var x = 23;\n_rec.x = _define("x", "assignment", x, _rec);');

  testVarTfm('define call works for exports 2', opts, 'export function foo() {}',
    'function foo() {}\n_rec.foo = _define(\"foo\", \"function\", foo, _rec);\nexport { foo };');

  testVarTfm(
    'define call works for exports 3',
    opts,
    'export class Foo {}',
    `export var Foo = _define(\"Foo\", \"class\", ${classTemplate('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 'undefined', 7, 19)}, _rec, {\n  start: 7,\n  end: 19\n});\n_rec.Foo = Foo;`);

  testVarTfm(
    'define call works for exports 4',
    opts,
    'var x, y; x = 23; export { x, y };', `_rec.x = _define("x", "var", _rec.x || undefined, _rec);
var x = _rec.x;
_rec.y = _define("y", "var", _rec.y || undefined, _rec);
var y = _rec.y;
_rec.x = _define("x", "assignment", 23, _rec);
export { x, y };`);

  testVarTfm('wraps class decls',
    opts,
    'class Foo {}',
             `var Foo = _define(\"Foo\", \"class\", ${classTemplate('Foo', 'undefined', 'undefined', '[{\n' +
                                                       '  key: Symbol.for("__LivelyClassName__"),\n' +
                                                       '  get: function get() {\n' +
                                                       '    return "Foo";\n' +
                                                       '  }\n' +
                                                       '}]', '_rec', 'undefined', 'undefined', 0, 12)}, _rec, {\n  start: 0,\n  end: 12\n});`);

  // A module defines a class in a function that calls of the function create, each with its own value of `k`.
  it('defines a class of a function on each call in a class holder of its own', () => {
    const { code } = babel.transform('class Top {} function make(k) { class Inner extends Top { m() { return k; } } return new Inner(); }', {
      plugins: [[livelyPreTranspile, {
        recordGlobals: true, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), ...opts, currentModuleAccessor: t.Identifier('_module')
      }]]
    });
    const _rec = {}, defined = [], subscriptions = new Set();
    const _module = {
      package () {},
      subscribeToToplevelDefinitionChanges (observer) { subscriptions.add(observer); return observer; },
      unsubscribeFromToplevelDefinitionChanges (observer) { subscriptions.delete(observer); }
    };
    new Function('_rec', '_define', '_createOrExtendClass', '_module', code)(
      _rec, (name, kind, value) => { defined.push(name); return value; }, initializeClass, _module);
    const [first, second] = [_rec.make(1), _rec.make(2)];
    expect([first.m(), second.m(), first.constructor === second.constructor, first instanceof _rec.Top]).deep.equals([1, 2, false, true]);
    expect([defined, Object.hasOwn(_rec, 'Inner'), subscriptions.size], 'the class is no module definition').deep.equals([['make', 'Top'], false, 0]);
  });

  testVarTfm('wraps function decls', opts, 'function bar() {}',
    'function bar() {\n}\n_rec.bar = _define("bar", "function", bar, _rec);\nbar;');

  testVarTfm('wraps destructuring', opts, 'var [{x}, y] = foo',
`var destructured_1 = _rec.foo;
var destructured_1$0 = destructured_1[0];
_rec.x = _define(\"x\", \"var\", destructured_1$0.x, _rec);
_rec.y = _define(\"y\", \"var\", destructured_1[1], _rec);`);

  testVarTfm('evalId and sourceAccessorName', {
    ...opts, evalId: 1, sourceAccessorName: '__source'
  },
  'function foo() {}',
  'function foo() {\n' +
              '}\n' +
              '_rec.foo = _define(\"foo\", \"function\", foo, _rec, {\n' +
              '  evalId: 1,\n' +
              '  moduleSource: __source\n' +
              '});\n' +
              'foo;');
});

describe('System.register', () => {
  describe('setters', () => {
    let input =
`System.register(["foo:a.js", "http://zork/b.js"], function (_export, _context) {
"use strict";
var x, y, z, _rec;
return {
  setters: [
    function(foo_a_js) { x = foo_a_js.x },
    function (_zork_b_js) { y = _zork_b_js.default; z = _zork_b_js.z; }],
  execute: function () {
    _rec = System.get("@lively-env").moduleEnv("c.js").recorder;
    _rec.x = 23;
  }
};
});`;

    testVarTfm(
      'captures setters of registered module',
      { varRecorderName: '_rec', dontTransform: ['z'], plugin: livelyPostTranspile },
      input,
        `System.register([
  \"foo:a.js\",
  \"http://zork/b.js\"
], function (_export, _context) {
  var x, y, z, _rec;
  _rec = System.get(\"@lively-env\").moduleEnv(\"c.js\").recorder;
  return {
    setters: [
      function (foo_a_js = {}) {
        _rec.x = x = (__modNS => {
          if (!__modNS || !__modNS.__useDefault || !__modNS.default || typeof __modNS.default !== \"object\" && typeof __modNS.default !== \"function\") return __modNS;
          var __modDefault = __modNS.default;
          var __normalizedNS = Object.create(__modNS);
          for (var __modKey of Object.getOwnPropertyNames(__modDefault)) {
            if (__modKey === \"default\" || __modKey === \"__useDefault\" || __modKey === \"__esModule\") continue;
            if (__modKey in __normalizedNS) continue;
            __normalizedNS[__modKey] = __modDefault[__modKey];
          }
          return __normalizedNS;
        })(foo_a_js.x);
      },
      function (_zork_b_js = {}) {
        _rec.y = y = (__modNS => {
          if (!__modNS || !__modNS.__useDefault || !__modNS.default || typeof __modNS.default !== \"object\" && typeof __modNS.default !== \"function\") return __modNS;
          var __modDefault = __modNS.default;
          var __normalizedNS = Object.create(__modNS);
          for (var __modKey of Object.getOwnPropertyNames(__modDefault)) {
            if (__modKey === \"default\" || __modKey === \"__useDefault\" || __modKey === \"__esModule\") continue;
            if (__modKey in __normalizedNS) continue;
            __normalizedNS[__modKey] = __modDefault[__modKey];
          }
          return __normalizedNS;
        })(_zork_b_js.default);
        z = _zork_b_js.z;
      }
    ],
    execute: function () {
      _rec.x = 23;
    }
  };
});`);

    testVarTfm(
      'captures setters of registered module with declarationWrapper',
      { plugin: livelyPostTranspile, varRecorderName: '_rec', declarationWrapper: t.Identifier('_define') },
      input,
        `System.register([
  \"foo:a.js\",
  \"http://zork/b.js\"
], function (_export, _context) {
  var x, y, z, _rec;
  _rec = System.get(\"@lively-env\").moduleEnv(\"c.js\").recorder;
  return {
    setters: [
      function (foo_a_js = {}) {
        _rec.x = _define(\"x\", \"var\", x = (__modNS => {
          if (!__modNS || !__modNS.__useDefault || !__modNS.default || typeof __modNS.default !== \"object\" && typeof __modNS.default !== \"function\") return __modNS;
          var __modDefault = __modNS.default;
          var __normalizedNS = Object.create(__modNS);
          for (var __modKey of Object.getOwnPropertyNames(__modDefault)) {
            if (__modKey === \"default\" || __modKey === \"__useDefault\" || __modKey === \"__esModule\") continue;
            if (__modKey in __normalizedNS) continue;
            __normalizedNS[__modKey] = __modDefault[__modKey];
          }
          return __normalizedNS;
        })(foo_a_js.x), _rec);
      },
      function (_zork_b_js = {}) {
        _rec.y = _define(\"y\", \"var\", y = (__modNS => {
          if (!__modNS || !__modNS.__useDefault || !__modNS.default || typeof __modNS.default !== \"object\" && typeof __modNS.default !== \"function\") return __modNS;
          var __modDefault = __modNS.default;
          var __normalizedNS = Object.create(__modNS);
          for (var __modKey of Object.getOwnPropertyNames(__modDefault)) {
            if (__modKey === \"default\" || __modKey === \"__useDefault\" || __modKey === \"__esModule\") continue;
            if (__modKey in __normalizedNS) continue;
            __normalizedNS[__modKey] = __modDefault[__modKey];
          }
          return __normalizedNS;
        })(_zork_b_js.default), _rec);
        _rec.z = _define(\"z\", \"var\", z = (__modNS => {
          if (!__modNS || !__modNS.__useDefault || !__modNS.default || typeof __modNS.default !== \"object\" && typeof __modNS.default !== \"function\") return __modNS;
          var __modDefault = __modNS.default;
          var __normalizedNS = Object.create(__modNS);
          for (var __modKey of Object.getOwnPropertyNames(__modDefault)) {
            if (__modKey === \"default\" || __modKey === \"__useDefault\" || __modKey === \"__esModule\") continue;
            if (__modKey in __normalizedNS) continue;
            __normalizedNS[__modKey] = __modDefault[__modKey];
          }
          return __normalizedNS;
        })(_zork_b_js.z), _rec);
      }
    ],
    execute: function () {
      _rec.x = 23;
    }
  };
});`);
  });
});

describe('component definitions', () => {
  // A module that is no component module defines a component, evaluates one as a statement and defines one in a function.
  const source = "const A = component({ name: 'a' });\ncomponent({ name: 'statement' });\n" +
    "function make () { const Inner = component({ name: 'inner' }); return Inner; }";

  /** Compiles `source` as module `panel.js` with `options` and runs it with a `component` that records its descriptors. */
  function definitions (options = {}) {
    const { code } = babel.transform(source, {
      plugins: [[livelyPreTranspile, {
        recordGlobals: true, varRecorderName: '_rec', topLevelVarRecorder: t.Identifier('_rec'), moduleName: 'panel.js',
        dontTransform: ['component', 'System'], ...options
      }]]
    });
    const _rec = {}, System = {}, descriptors = [];
    const component = spec => ({ spec });
    component.for = (generator, meta, system, recorder, name) => {
      const descriptor = { spec: generator().spec, meta, system: system === System, recorded: recorder === _rec ? name : undefined };
      descriptors.push(descriptor);
      return descriptor;
    };
    new Function('_rec', 'component', 'System', code)(_rec, component, System);
    return { A: _rec.A, inner: _rec.make(), descriptors };
  }

  it('wraps the definitions outside of functions of any module in component descriptors, as SWC does, in a compile that stands in for SWC\'s', () => {
    const { A, inner, descriptors } = definitions({ topLevelComponentDescriptors: true });
    const { module, export: exported, range } = A.meta;
    expect([descriptors[0] === A, A.spec, module, exported, source.slice(range.start, range.end), A.system, A.recorded])
      .deep.equals([true, { name: 'a' }, 'panel.js', 'A', "component({ name: 'a' })", true, 'A']);
    expect(descriptors.slice(1)).deep.equals([{ spec: { name: 'statement' }, meta: { module: 'panel.js' }, system: false, recorded: undefined }]);
    expect(inner, 'a definition in a function stays a component').deep.equals({ spec: { name: 'inner' } });
  });

  it('keeps the component definitions of a module that is no component module in other compiles', () => {
    const { A, inner, descriptors } = definitions();
    expect([A, inner, descriptors]).deep.equals([{ spec: { name: 'a' } }, { spec: { name: 'inner' } }, []]);
  });
});
