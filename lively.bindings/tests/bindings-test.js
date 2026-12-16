/* global System, describe, it, xit */
import { expect } from 'mocha-es6';

import {
  connect,
  once,
  noUpdate,
  callWhenPathNotNull,
  disconnectAll,
  disconnect,
  signal
} from 'lively.bindings';
import { module } from 'lively.modules/index.js';
import { runEval } from 'lively.vm';
import { asScript } from 'lively.lang/function.js';
import { serialize, deserialize } from 'lively.serializer2';

let moduleScale = 10;
function moduleScaleHelper (v) { return v * moduleScale; }
export function exportedScaleConverter (v) { return v * 3; }

describe('connect', () => {
  it('attribute to attribute connection', function () {
    let obj1 = {};
    let obj2 = {};
    connect(obj1, 'x', obj2, 'y');
    obj1.x = 2;
    expect(obj2.y).equals(2, 'connection not working');
  });

  it('attribute to method connection', function () {
    let obj1 = { x: 4 };
    let obj2 = { xchanged (newVal) { obj2.value = newVal; } };
    connect(obj1, 'x', obj2, 'xchanged');
    obj1.x = 2;
    expect(obj2.value).equals(2, 'connection not working');
  });

  it('simple connection', function () {
    let obj1 = { x: 4 };
    let obj2 = { xchanged (newVal) { obj2.value = newVal; } };
    connect(obj1, 'x', obj2, 'xchanged');
    obj1.x = 2;
    expect(obj2.value).equals(2, 'connection not working');
  });

  it('multiple connections', function () {
    let obj1 = { x: 4 };
    let obj2 = { xchanged (newVal) { obj2.value = newVal; } };
    let obj3 = { xchangedAgain (newVal) { obj3.value = newVal; } };
    connect(obj1, 'x', obj2, 'xchanged');
    connect(obj1, 'x', obj3, 'xchangedAgain');
    obj1.x = 2;
    expect(obj2.value).equals(2, 'connection not working obj2');
    expect(obj3.value).equals(2, 'connection not working obj3');
  });

  it('remove connections', function () {
    let obj1 = { x: 4 };
    let obj2 = { xchanged: function (newVal) { obj2.value = newVal; } };
    let obj3 = { xchangedAgain: function (newVal) { obj3.value = newVal; } };
    connect(obj1, 'x', obj2, 'xchanged');
    connect(obj1, 'x', obj3, 'xchangedAgain');
    disconnect(obj1, 'x', obj2, 'xchanged');
    obj1.x = 2;
    expect(obj2.value).equals(undefined, 'obj2 not disconnected');
    expect(obj3.value).equals(2, 'obj3 wrongly disconnected');
    disconnect(obj1, 'x', obj3, 'xchangedAgain');
    obj1.x = 3;
    expect(obj3.value).equals(2, 'obj3 not disconnected');
    expect().assert(!obj1.__lookupSetter__('x'), 'disconnect cleanup failure');
    expect(obj1.x).equals(3, 'disconnect cleanup failure 2');
    expect().assert(!obj1.$$x, 'disconnect cleanup failure 3');
    expect().assert(!obj1.doNotSerialize, 'disconnect cleanup failure doNotSerialize');
  });

  it('bidirectional connect', function () {
    let obj1 = { update: function (newVal) { obj1.value = newVal; } };
    let obj2 = { update: function (newVal) { obj2.value = newVal; } };

    connect(obj1, 'value', obj2, 'update');
    connect(obj2, 'value', obj1, 'update');

    obj1.value = 3;
    expect(3).equals(obj1.value, 'obj1 not updated');
    expect(3).equals(obj2.value, 'obj2 not updated');
  });

  it('connect when already connected', function () {
    let obj1 = {};
    let obj2 = {};
    connect(obj1, 'value', obj2, 'value');
    connect(obj1, 'value', obj2, 'value');
    expect(1).equals(obj1.attributeConnections.length, 'multiple connections added');
    obj1.value = 3;
    expect(3).equals(obj2.value, 'obj2 not updated');
  });

  it('disconnect does not remove attribute', function () {
    let obj1 = {};
    let obj2 = {};
    let c = connect(obj1, 'value', obj2, 'value');
    obj1.value = 2;
    c.disconnect();
    expect(2).equals(obj1.value);
    expect(2).equals(obj2.value);
  });

  it('is similar connection', function () {
    let c1; let c2; let obj1 = {}; let obj2 = {}; let obj3 = {};
    c1 = connect(obj1, 'value', obj2, 'value'); c2 = connect(obj1, 'value', obj2, 'value');
    expect().assert(c1.isSimilarConnection(c2), '1');
    c1 = connect(obj1, 'value', obj2, 'value', { converter: function (v) { return v + 1; } });
    c2 = connect(obj1, 'value', obj2, 'value', { converter: function (v) { return v + 2; } });
    expect().assert(c1.isSimilarConnection(c2), '2');
    // ----------------------
    c1 = connect(obj1, 'value1', obj2, 'value'); c2 = connect(obj1, 'value', obj2, 'value');
    expect().assert(!c1.isSimilarConnection(c2), '3');
    c1 = connect(obj1, 'value', obj2, 'value'); c2 = connect(obj1, 'value', obj3, 'value');
    expect().assert(!c1.isSimilarConnection(c2), '4');
  });

  it('einweg connection', function () {
    let obj1 = {}; let obj2 = {};
    connect(obj1, 'value', obj2, 'value', { converter: val => val + 1, removeAfterUpdate: true });
    obj1.value = 2;
    expect(3).equals(obj2.value);
    expect().assert(!obj1.attributeConnections || obj1.attributeConnections.length === 0, 'connection not removed!');
  });

  it('multiple connects with removal', function () {
    let obj = {};
    connect(obj, 'a', obj, 'b', { removeAfterUpdate: true });
    connect(obj, 'a', obj, 'c', { removeAfterUpdate: true });
    obj.a = 123;
    expect(obj.b).equals(123, 'first connection was not triggered');
    expect(obj.c).equals(123, 'second connection was not triggered');
  });

  it('connecting nonexistent property does not assign new property', function () {
    let obj = { m: function () {} };
    connect(obj, 'x', obj, 'm');
    expect().assert(!obj.hasOwnProperty('$$x'), 'connecting assigns non-existent property value');
  });

  it('disconnect all', function () {
    let obj = {};
    connect(obj, 'x', obj, 'y');
    connect(obj, 'x', obj, 'z');
    disconnectAll(obj);
    expect().assert(!obj.attributeConnections, 'attributeConnections not removed');
  });

  it('dual update', function () {
    // no proceed, no remove
    let obj1 = {};
    let obj2 = {};
    let obj3 = {};
    connect(obj1, 'x', obj2, 'x');
    connect(obj1, 'x', obj3, 'x');
    obj1.x = 3;

    expect(obj2.x).equals(3, 'obj2 update broken');
    expect(obj3.x).equals(3, 'obj3 update broken');
  });

  it('target and prop name missing keeps connection intact', function () {
    let obj1 = { x: null }; let obj2 = { x: null };
    let c = connect(obj1, 'x', obj2, 'x');
    expect().assert(!c.isActive, 'conenction is active 1');
    obj1.x = 3;
    expect(3).equals(obj2.x, 'connected attribute not set correctly');
    expect().assert(!c.isActive, 'conenction is active 2');
    c.targetObj = null;
    obj1.x = 7;
    expect(3).equals(obj2.x, 'connected attribute updated although target not set');
    expect().assert(!c.isActive, 'conenction is active 3');
  });

  it('connect and disconnect when source has agetter and setter', function () {
    let getCount = 0;
    let setCount = 0;
    let obj1 = {
      get foo () { getCount++; return this._foo; },
      set foo (v) { setCount++; this._foo = v; }
    };
    let obj2 = { bar: 9 };
    // First just see if the getter setter is working
    obj1.foo = 3;
    expect(3).equals(obj1.foo);
    expect(1).equals(getCount, 'getter strange ' + getCount);
    expect(1).equals(setCount, 'setter strange ' + setCount);

    connect(obj1, 'foo', obj2, 'bar');
    obj1.foo = 4;
    expect(4).equals(obj1.foo, 'foo not updated');
    expect(4).equals(obj2.bar, 'bar not updated');
    // 3 because 1x get for oldValue when setting new value
    expect(3).equals(getCount, 'getter strange after simple connect ' + getCount);
    expect(2).equals(setCount, 'setter strange after simple connect ' + setCount);
  });

  it('multiple connects should return identical connection', function () {
    let obj = {};
    let c1 = connect(obj, 'foo', obj, 'barr');
    let c2 = connect(obj, 'foo', obj, 'barr');
    expect(c1).equals(c2, 'connections not identical');
  });

  it('connection receives old value', function () {
    let obj1 = { x: 4 };
    let obj2 = {
      xchanged: function (newVal, oldVal) {
        obj2.value = newVal;
        obj2.old = oldVal;
      }
    };
    connect(obj1, 'x', obj2, 'xchanged');
    obj1.x = 2;
    expect(obj2.value).equals(2, 'connection not working');
    expect(obj2.old).equals(4, 'old value not provided');
  });

  it('force attribute connection', function () {
    let obj = { m: function () { return 3; }, x: 2 };
    connect(obj, 'm', obj, 'x', { forceAttributeConnection: true });
    obj.m();
    expect(2).equals(obj.x);
    obj.m = function () { return 4; };
    expect(obj.m).equals(obj.x);
  });
});

describe('converter', () => {
  it('converter', function () {
    let obj1 = {};
    let obj2 = {};
    connect(obj1, 'value', obj2, 'value', { converter: function (val) { return val + 1; } });
    obj1.value = 2;
    expect(3).equals(obj2.value);
  });

  xit('error when converter references environment', function () {
    let obj1 = {}; let obj2 = {}; let externalVal = 42; let world = $world;
    connect(obj1, 'value', obj2, 'value',
      { converter: function (val) { return val + externalVal; } });
    // mock worlds error displaying for this test's extent,
    // to not have errors displayed on test runs
    // try-catch directly around obj1.value does not work:
    // error does not happen on top of this frame
    let originalSetStatusMessage = world.setStatusMessage;
    let numberOfErrorMessages = 0;
    try {
      world.setStatusMessage = function () { numberOfErrorMessages++; };
      obj1.value = 2;
    } catch (e) {
      world.setStatusMessage = originalSetStatusMessage;
      throw e;
    }
    // necessary when test wasn't successful - i.e. no errors
    world.setStatusMessage = originalSetStatusMessage;
    expect(1).equals(numberOfErrorMessages,
      'no error when using external val in converter');
  });

  it('new connection replaces old', function () {
    let obj1 = {};
    let obj2 = {};
    connect(obj1, 'value', obj2, 'value', { converter: function (val) { return val + 1; } });
    connect(obj1, 'value', obj2, 'value', { converter: function (val) { return val + 2; } });
    obj1.value = 2;
    expect(4).equals(obj2.value);
    expect(1).equals(obj1.attributeConnections.length);
  });

  it('provide old value in converters', function () {
    let obj1 = { value: 10 };
    let obj2 = { delta: null };
    connect(obj1, 'value', obj2, 'delta', {
      converter: function (newValue, oldValue) {
        return newValue - oldValue;
      }
    });
    obj1.value = 15;
    expect(obj2.delta).equals(5);
  });

  it('pass closure values into converter and updater', function () {
    let obj = {}; let z = 3;
    // connect(obj, "x", obj, "y", {converter: v => z + v, varMapping: {z}});
    connect(obj, 'x', obj, 'y', { converter: v => { return z + v; }, varMapping: { z } });
    // connect(obj, "x", obj, "y", {converter: "v => z + v", varMapping: {z}});
    obj.x = 5;
    expect(8).equals(obj.y);
    connect(obj, 'x', obj, 'y', { updater: ($upd, v) => $upd(z + v), varMapping: { z } });
    // connect(obj, "x", obj, "y", {updater: "($upd, v) => $upd(z + v)", varMapping: {z}});
    obj.x = 7;
    expect(10).equals(obj.y);
  });

  it('source and target are bound', function () {
    let obj1 = { val: 10 }; let obj2 = { val: 20 };
    // connect(obj1, 'x', obj2, 'y', {converter: v => (source.val + target.val) / v});
    connect(obj1, 'x', obj2, 'y', { converter: 'v => (source.val + target.val) / v' });
    obj1.x = 10;
    expect(3).equals(obj2.y);
  });

  it('source and target are bound when eval in toplevel context', async function () {
    let m = module('local://lively.bindings-test/connect-in-toplevel');
    m.define('connect', connect);
    let { value, isError } = await runEval(`
      var obj1 = {val: 10}, obj2 = {val: 20};
      connect(obj1, 'x', obj2, 'y', {converter: v => (source.val + target.val) / v});
      [obj1, obj2];
    `, { targetModule: m.id });
    expect().assert(!isError, `eval isError! ${value}`);
    let [obj1, obj2] = value;
    obj1.x = 10;
    expect(3).equals(obj2.y);
  });

  it('does not connect when converter can not be compiled', () => {
    let obj1 = {}; let obj2 = {}; let error;
    try {
      connect(obj1, 'value', obj2, 'value', { converter (val) { return val + 10; } });
    } catch (e) {
      error = e;
    }
    expect(obj1.attributeConnections).to.be.undefined;
    expect(error).to.not.be.undefined;
  });

  it('converter and updater can access module variables and closures', () => {
    const src = {};
    const tgt = {};
    const offset = 3;
    const prevScale = moduleScale;
    try {
      connect(src, 'x', tgt, 'y', { converter: v => moduleScaleHelper(v) + offset });
      src.x = 4;
      expect(tgt.y).equals(43);

      // Sees live module variable updates too.
      moduleScale = 20;
      src.x = 4;
      expect(tgt.y).equals(83);

      // Parameter named `target` or `source` does not trigger varMapping rebuild.
      connect(src, 'p', tgt, 'q', { converter: (target, prev) => moduleScaleHelper(target) + (prev || 0) });
      src.p = 2;
      expect(tgt.q).equals(40);

      // Updater can also access module variables and lexical closures.
      connect(src, 'u', tgt, 'v', { updater: ($upd, v) => $upd(moduleScaleHelper(v) + offset) });
      src.u = 5;
      expect(tgt.v).equals(103);
    } finally {
      moduleScale = prevScale;
    }
  });

  it('varMapping overrides take precedence and connections survive serializer2 roundtrip', () => {
    const z = 3;
    const obj = {};
    connect(obj, 'x', obj, 'y', { converter: v => z + v, varMapping: { z: 100 } });
    obj.x = 5;
    expect(obj.y).equals(105);

    const src = { val: 10 };
    const tgt = { val: 20 };
    connect(src, 'a', tgt, 'b', { converter: v => v + 1 });
    connect(src, 'c', tgt, 'd', { converter: 'v => (source.val + target.val) + v' });
    connect(src, 'e', tgt, 'f', { updater: ($upd, v) => $upd(v * 2) });
    const copy = deserialize(JSON.parse(JSON.stringify(serialize({ src, tgt }))));
    copy.src.a = 4;
    copy.src.c = 5;
    copy.src.e = 6;
    expect(copy.tgt.b).equals(5);
    expect(copy.tgt.d).equals(35);
    expect(copy.tgt.f).equals(12);
  });

  it('free-identifier fallback matches lively.ast when lively.ast is unavailable', () => {
    const runCases = () => {
      const out = {};

      // Non-shorthand object key named `source`
      {
        const s = { val: 99 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => ({ source: moduleScaleHelper(v) }) });
        s.x = 3;
        out.objKeySource = t.y;
      }

      // Shorthand object property `{ source }` uses varMapping
      {
        const s = { val: 77 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => ({ source, v }) });
        s.x = 2;
        out.shorthandSourceVal = t.y.source.val;
      }

      // Property access `obj.source` and optional chaining `obj?.source`
      {
        const obj = { source: 5 };
        const s = { val: 99 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => obj.source + obj?.source + moduleScaleHelper(v) });
        s.x = 3;
        out.memberDotSource = t.y;
      }

      // Destructured param `{ a, source }` binds `source`
      {
        const s = { val: 99 }; const t = {};
        connect(s, 'x', t, 'y', { converter: ({ a, source }) => source + moduleScaleHelper(a) });
        s.x = { a: 3, source: 7 };
        out.destructuredParamSource = t.y;
      }

      // Destructured key `{ source: a }` does NOT bind `source`
      {
        const s = { val: 100 }; const t = {};
        connect(s, 'x', t, 'y', { converter: ({ source: a }) => source.val + a });
        s.x = { source: 7 };
        out.destructuredKeySource = t.y;
      }

      // Default parameter referencing varMapping `source`
      {
        const s = { val: 55 }; const t = {};
        connect(s, 'x', t, 'y', { converter: (x = source.val) => x });
        s.x = undefined;
        out.defaultParamSource = t.y;
      }

      // Default parameter with nested parens + body referencing `source`
      {
        const s = { val: 55 }; const t = {};
        connect(s, 'x', t, 'y', { converter: (x = (1 + 2)) => x + source.val });
        s.x = undefined;
        out.defaultParamParens = t.y;
      }

      // Left-to-right parameter defaults: `(a = k, b = a)` treats `k` as free and `a` as bound
      {
        const k = 1;
        const s = {}; const t = {};
        connect(s, 'x', t, 'y', { converter: (a = k, b = a) => a + b, varMapping: { k: 20, a: 999 } });
        s.x = undefined;
        out.leftToRightDefaults = t.y;
      }

      // Template literal interpolation referencing varMapping `source` and custom varMapping
      {
        const s = { val: 88 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => `${source.val}:${v}` });
        s.x = 'hi';
        out.templateLiteralSource = t.y;
      }
      {
        const z = 1;
        const s = {}; const t = {};
        connect(s, 'x', t, 'y', { converter: v => `${z}:${v}`, varMapping: { z: 99 } });
        s.x = 'hi';
        out.templateLiteralCustom = t.y;
      }

      // Nested template literal with object literal inside interpolation
      {
        const s = { val: 99 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => `${`v=${{ source: moduleScaleHelper(v) }.source}`}` });
        s.x = 3;
        out.nestedTemplateObjKey = t.y;
      }

      // Ternary and switch/case with `:` do not hide free identifier
      {
        const s = { val: 12 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => ({ res: v ? source.val : 0 }).res });
        s.x = true;
        out.ternaryInsideObj = t.y;
      }
      {
        const s = {}; const t = {};
        connect(s, 'x', t, 'y', {
          converter: v => { switch (v) { case k: return 'hit'; default: return 'miss'; } },
          varMapping: { k: 7 }
        });
        s.x = 7;
        out.switchCaseVarMapping = t.y;
      }

      // Local declarations (`const`, `catch`, nested arrow) shadow varMapping keys
      {
        const s = { val: 999 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => { const source = moduleScaleHelper(v); return source + 1; } });
        s.x = 4;
        out.localConstShadow = t.y;
      }
      {
        const s = { val: 999 }; const t = {};
        connect(s, 'x', t, 'y', {
          converter: v => {
            const f = source => source + 1
            return source.val + f(v)
          }
        });
        s.x = 4;
        out.nestedArrowThenOuterSource = t.y;
      }

      // Regex literal vs division
      {
        const s = { val: 99 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => /source/.test(v) ? moduleScaleHelper(2) : 0 });
        s.x = 'source';
        out.regexLiteralIgnored = t.y;
      }
      {
        const s = { val: 5 }; const t = {};
        connect(s, 'x', t, 'y', { converter: v => v / source.val });
        s.x = 20;
        out.divisionFreeRef = t.y;
      }

      return out;
    };

    const withAst = runCases();

    const origLivelyAst = typeof lively !== 'undefined' ? lively.ast : undefined;
    const origSystemGet = System.get;
    const astId = System.decanonicalize('lively.ast');
    if (typeof lively !== 'undefined') lively.ast = null;
    System.get = function (id) {
      if (id === astId) return null;
      return origSystemGet.call(this, id);
    };
    let withoutAst;
    let computedDestructuredKey;
    try {
      withoutAst = runCases();
      // Computed property key in destructured parameter references varMapping.
      const s = {}; const t = {};
      connect(s, 'x', t, 'y', { converter: ({ [k]: a }) => a, varMapping: { k: 'key' } });
      s.x = { key: 42 };
      computedDestructuredKey = t.y;
    } finally {
      if (typeof lively !== 'undefined') lively.ast = origLivelyAst;
      System.get = origSystemGet;
    }

    expect(computedDestructuredKey).equals(42);
    expect(withoutAst).deep.equals(withAst);
    expect(withoutAst).deep.equals({
      objKeySource: { source: 30 },
      shorthandSourceVal: 77,
      memberDotSource: 40,
      destructuredParamSource: 37,
      destructuredKeySource: 107,
      defaultParamSource: 55,
      defaultParamParens: 58,
      leftToRightDefaults: 40,
      templateLiteralSource: '88:hi',
      templateLiteralCustom: '99:hi',
      nestedTemplateObjKey: 'v=30',
      ternaryInsideObj: 12,
      switchCaseVarMapping: 'hit',
      localConstShadow: 41,
      nestedArrowThenOuterSource: 1004,
      regexLiteralIgnored: 20,
      divisionFreeRef: 4
    });
  });

  it('AttributeConnection excludes runtime functions from serializer2 snapshots via __dont_serialize__', () => {
    const findConnSnap = snap => Object.values(snap.snapshot)
      .find(e => e?.['lively.serializer-class-info']?.className === 'AttributeConnection');

    // Lenient serialization with an exported function converter does not leak _converterFunc / converter.
    const s1 = {}; const t1 = {};
    const conn1 = connect(s1, 'x', t1, 'y', { converter: exportedScaleConverter });
    expect(conn1.__dont_serialize__).deep.equals(['isActive', 'converter', 'updater', '_converterFunc', '_updaterFunc']);
    const lenientSnap = serialize({ [Symbol.for('lively-serialize-leniently')]: true, s1, t1 });
    const connSnap1 = findConnSnap(lenientSnap);
    for (const key of ['isActive', 'converter', 'updater', '_converterFunc', '_updaterFunc', 'doNotSerialize']) {
      expect(connSnap1.props).to.not.have.property(key);
    }
    expect(connSnap1.props).to.have.property('converterString');

    // Non-lenient serialization with a custom closure serializer hook does not leak _converterFunc or _updaterFunc.
    const s2 = {}; const t2 = {};
    const closureConv = v => v + 10;
    closureConv[Symbol.for('lively-serialize-closure')] = (pool, snapshots) => {
      const ref = pool.add(closureConv);
      snapshots[ref.id] = { rev: 0, __expr__: '__lv_expr__:(v => v + 999)' };
      return ref.asRefForSerializedObjMap(0);
    };
    const closureUpd = ($upd, v) => $upd(v * 2);
    closureUpd[Symbol.for('lively-serialize-closure')] = (pool, snapshots) => {
      const ref = pool.add(closureUpd);
      snapshots[ref.id] = { rev: 0, __expr__: '__lv_expr__:(($upd, v) => $upd(v * 999))' };
      return ref.asRefForSerializedObjMap(0);
    };
    connect(s2, 'x', t2, 'y', { converter: closureConv, updater: closureUpd });
    const snap2 = serialize({ s2, t2 });
    const connSnap2 = findConnSnap(snap2);
    for (const key of ['isActive', 'converter', 'updater', '_converterFunc', '_updaterFunc', 'doNotSerialize']) {
      expect(connSnap2.props).to.not.have.property(key);
    }
    const restored2 = deserialize(JSON.parse(JSON.stringify(snap2)));
    restored2.s2.x = 3;
    expect(restored2.t2.y).equals(16);
  });
});

describe('updater', () => {
  it('updater', function () {
    let obj1 = { x: null };
    let obj2 = { x: null };

    let c = connect(obj1, 'x', obj2, 'x',
      { updater: function ($proceed, newValue, oldValue) { $proceed(newValue); } });
    obj1.x = 15;
    expect(obj2.x).equals(15, 'proceed called');
    c.disconnect();

    c = connect(obj1, 'x', obj2, 'x',
      { updater: function ($proceed, newValue, oldValue) { } });
    obj1.x = 3;
    expect(obj2.x).equals(15, 'proceed not called');
    c.disconnect();
  });

  it('updater 2', function () {
    let obj1 = { x: 42 };
    let obj2 = { m (a, b) { obj2.a = a; obj2.b = b; } };
    connect(obj1, 'x', obj2, 'm', { updater: ($upd, newValue, oldValue) => $upd(newValue, oldValue) });
    obj1.x = 15;
    expect(obj2.a).equals(15);
    expect(obj2.b).equals(42);
  });

  it('updater and converter', function () {
    let obj1 = { x: null };
    let obj2 = { x: null };
    connect(obj1, 'x', obj2, 'x',
      {
        updater: function ($proceed, newValue, oldValue) { $proceed(newValue); },
        converter: function (v) { return v + 1; }
      });
    obj1.x = 15;
    expect(obj2.x).equals(16);
  });

  it('no updater no converter', function () {
    let obj1 = { x: null };
    let obj2 = { x: null };
    connect(obj1, 'x', obj2, 'x',
      {
        updater: function ($proceed, newValue, oldValue) { this.getSourceObj().updaterWasCalled = true; },
        converter: function (v) { this.getSourceObj().converterWasCalled = true; return v; }
      });
    obj1.x = 3;
    expect().assert(obj1.updaterWasCalled, 'no updater called');
    expect().assert(!obj1.converterWasCalled, 'converter called');
  });

  it('remove after update only if updater proceeds', function () {
    // no proceed, no remove
    let obj1 = {};
    let obj2 = {};
    let c = connect(obj1, 'x', obj2, 'x',
      { updater: ($upd, val) => {}, removeAfterUpdate: true });
    obj1.x = 2;
    expect(undefined).equals(obj2.x, 'a');
    expect(1).equals(obj1.attributeConnections.length, 'connection removed!');
    c.disconnect();

    // proceed triggered then remove
    c = connect(obj1, 'x', obj2, 'y',
      { updater: ($upd, val) => $upd(val), removeAfterUpdate: true });
    obj1.x = 2;
    expect(2).equals(obj2.y, 'b');
    expect().assert(!obj1.attributeConnections || obj1.attributeConnections.length === 0,
      'connection not removed!');
  });
});

describe('signals', () => {
  it("doesn't signal on assignment", function () {
    let obj = { triggerCount: 0 }; let obj2 = {};

    connect(obj, 'foo', obj2, 'bar', {
      converter: function (val) {
        this.sourceObj.triggerCount++;
        return val;
      },
      signalOnAssignment: false
    });

    obj.foo = 23;
    expect(undefined).equals(obj2.bar, 'obj2 has value through connection');
    expect(0).equals(obj.triggerCount, 'triggered?');

    signal(obj, 'foo', 24);
    expect(24).equals(obj2.bar, 'manually signal not working');
    expect(1).equals(obj.triggerCount, 'trigger count after manual signal');
  });
});

describe('connection points', () => {
  it('converter', () => {
    let obj = { connections: { foo: { converter: x => x + 1 } } }; let obj2 = {};
    connect(obj, 'foo', obj2, 'bar');
    obj.foo = 23;
    expect(24).equals(obj2.bar);
  });

  it("doesn't signal on assignment", () => {
    let obj = { connections: { foo: { signalOnAssignment: false } } }; let obj2 = {};
    connect(obj, 'foo', obj2, 'bar');
    obj.foo = 23;
    expect(obj2.bar).equals(undefined);
    expect('foo').not.has.property('$$foo');
    signal(obj, 'foo', 23);
    expect(23).equals(obj2.bar);
  });
});

describe('method connections', () => {
  it('disconnect during connection method invocation', function () {
    let gInvoked = false;
    let obj = {
      f: function () { disconnectAll(this); },
      g: function () { gInvoked = true; }
    };
    connect(obj, 'f', obj, 'g');
    obj.f();
    expect().assert(gInvoked);
  });

  it('connect during connection method invocation', function () {
    let gInvoked = false; let hInvoked = false;
    let obj = {
      f: function () { connect(this, 'f', this, 'h'); },
      g: function () { gInvoked = true; },
      h: function () { hInvoked = true; }
    };
    connect(obj, 'f', obj, 'g');
    obj.f();
    expect().assert(gInvoked);
    expect().assert(!hInvoked);
  });
  
  it('connect two methods', function () {
    let obj1 = { m1: function (val) { return val + 1; } };
    let obj2 = { m2: function (val) { this.result = val + 2; } };
    connect(obj1, 'm1', obj2, 'm2');
    expect(obj1.m1(3)).equals(4, 'method result in connection wrong');
    expect(obj2.result).equals(5, 'target method invocation failed');
  });

  it('connect two methods with updater', function () {
    let obj1 = { m1: function (val) { return val + 1; } };
    let obj2 = { m2: function (val) { this.result = val + 2; } };
    connect(obj1, 'm1', obj2, 'm2', {
      updater: function ($proceed, val) {
        return $proceed(val + 4);
      }
    });
    expect(obj1.m1(3)).equals(4, 'normal invocation not working');
    expect(obj2.result).equals(3 + 4 + 2, 'method connection not working');
  });

  it('connect two methods twice', function () {
    let obj1 = { m1: function (val) { return val + 1; } };
    let obj2 = { m2: function (val) { this.result = val + 2; } };
    connect(obj1, 'm1', obj2, 'm2');
    connect(obj1, 'm1', obj2, 'm2');
    expect().assert(typeof obj1.m1 === 'function', 'wrapping failed');
    expect(obj1.m1(3)).equals(4, 'method result in connection wrong');
    expect(obj2.result).equals(5, 'target method invocation failed');
  });

  it('double connect two methods', function () {
    let obj1 = { m1: function (val) { return val + 1; } };
    let obj2 = { m2: function (val) { this.result = val + 2; } };
    let obj3 = { m3: function (val) { this.result = val + 3; } };
    let m1 = obj1.m1;
    let con1 = connect(obj1, 'm1', obj2, 'm2');
    let con2 = connect(obj1, 'm1', obj3, 'm3');

    expect(obj1.m1(3)).equals(4, 'normal invocation not working 1');
    expect(obj2.result).equals(3 + 2, 'normal invocation not working 1');
    expect(obj3.result).equals(3 + 3, 'normal invocation not working 1');

    con1.disconnect();
    expect(obj1.m1(3)).equals(4, 'normal invocaion not working 2');

    con2.disconnect();
    expect(obj1.m1(3)).equals(4, 'normal invocation not working 3');

    expect().assert(!obj1.attributeConnections, 'there are still connections left');

    expect(m1).equals(obj1.m1, 'original method was not restored after method connection');
  });

  it('transitive method connect', function () {
    let obj1 = { m1: function (val) { return val + 1; } };
    let obj2 = { m2: function (val) { this.result = val + 2; } };
    let obj3 = { m3: function (val) { this.result = val + 3; } };
    let con1 = connect(obj1, 'm1', obj2, 'm2');
    let con2 = connect(obj2, 'm2', obj3, 'm3');

    expect(obj1.m1(3)).equals(4, 'normal invocation not working');
    expect(obj2.result).equals(3 + 2, 'normal invocation not working m2');
    expect(obj3.result).equals(3 + 3, 'normal invocation not working m3');

    con1.disconnect();
    expect(obj1.m1(4)).equals(5, 'one method connection not working after disconnect of con1');
    obj2.m2(1);
    expect(obj2.result).equals(3, 'remaining connection not working');

    con2.disconnect();
    obj2.m2(1);
    expect(obj2.result).equals(1 + 2, 'after con2 disconnect m2');
    expect(obj3.result).equals(1 + 3, 'after con2 disconnect m2');
    obj3.m3(4);
    expect(obj3.result).equals(4 + 3, 'after con2 disconnect m3');
  });

  it('connect method to arribute', function () {
    let obj1 = { m1: function (val) { return val + 1; } }; let obj2 = { x: null };
    connect(obj1, 'm1', obj2, 'x');
    let r = obj1.m1(3);
    expect(3 + 1).equals(r, 'result not correct');
    expect(3).equals(obj2.x, 'connected attribute not set correctly');
  });

  it('connect and disconnect scripts', function () {
    let obj = { m1: asScript(function () { return 1; }), m2: asScript(function () { return 2; }) };
    connect(obj, 'm1', obj, 'm2');
    expect().assert(2, obj.m1(), 'connect not working');
    disconnect(obj, 'm1', obj, 'm2');
    expect().assert(1, obj.m1(), 'disconnect not working 1');
    expect().assert(2, obj.m2(), 'disconnect not working 2');
  });

  it('method connect uses original value', function () {
    let obj = {
      setX: function (value) { this.x = value; },
      setY: function (value) { this.y = value; return 'ERROR'; },
      setZ: function (value) { this.z = value; }
    };
    connect(obj, 'setX', obj, 'setY');
    connect(obj, 'setX', obj, 'setZ');
    obj.setX('FOO');
    expect('FOO').equals(obj.y);
    expect('FOO').equals(obj.z);
  });

  xit('connect and then update method script', function () {
    let obj = { value: 0 }; let target1 = {}; let target2 = {};

    (function update () { return this.value += 1; }).asScriptOf(obj);

    connect(obj, 'update', target1, 'value');
    connect(obj, 'update', target2, 'value');

    (function update () { return this.value += 1; }).asScriptOf(obj);

    obj.update();

    expect(1).equals(target1.value, 'target1');
    expect(1).equals(target2.value, 'target2');
  });
});

describe('function connections', () => {
  it('attr to function', () => {
    let obj = {}; let seen = [];
    connect(obj, 'x', val => seen.push(val));
    obj.x = 23;
    obj.x = 24;
    expect(seen).equals([23, 24]);
  });

  it('attr to function once', () => {
    let obj = {}; let seen = [];
    once(obj, 'x', val => seen.push(val));
    obj.x = 23;
    obj.x = 24;
    expect(seen).equals([23]);
  });
});

describe('connection events', () => {
  it('call when path not null', function () {
    let obj = { onBaz: function (value) { this.baz = value; } };
    callWhenPathNotNull(obj, ['foo', 'bar', 'baz'], obj, 'onBaz');
    obj.foo = {};
    obj.foo.bar = {};
    obj.foo.bar.baz = 23;
    expect(23).equals(obj.baz);
  });

  it('on connect handler', function () {
    let obj1 = { value: 1 };
    let obj2 = { stub: 2 };
    obj1.onConnect = function (attributeName) {
      if (attributeName === 'value') this.value = 33.3;
    };
    connect(obj1, 'value', obj2, 'stub');
    expect(obj1.value).equals(33.3, 'onConnect hook is not working');
  });

  it('on disconnect handler', function () {
    let obj1 = { value: 1 };
    let obj2 = { stub: 2 };
    obj1.onDisconnect = function (attrName, targetObj, targetMethodName) {
      if (targetMethodName === 'stub') {
        obj1.value = 33.3;
      }
    };
    connect(obj1, 'value', obj2, 'stub');
    disconnect(obj1, 'value', obj2, 'stub');
    expect(obj1.value).equals(33.3, 'onDisconnect hook is not working');
  });
});

describe('no update', () => {
  it('dynamically disable update', function () {
    let obj = {};
    connect(obj, 'x', obj, 'y');
    obj.x = 5;
    expect(5).equals(obj.y, 'not updated 1');
    noUpdate({ sourceObj: obj, sourceAttribute: 'x' }, function () { obj.x = 6; });
    expect(5).equals(obj.y, 'updated, but should not update');
    expect(function () {
      noUpdate({ sourceObj: obj, sourceAttribute: 'x' }, function () { throw {}; });
    }).throws();
    obj.x = 7;
    expect(7).equals(obj.y, 'not updated 2');
  });

  it('dynamically disable update for one connection', function () {
    let obj = {};
    connect(obj, 'x', obj, 'y');
    connect(obj, 'x', obj, 'z');
    noUpdate({
      sourceObj: obj,
      sourceAttribute: 'x',
      targetObj: obj,
      targetAttribute: 'z'
    }, function () { obj.x = 6; });
    expect(6).equals(obj.y, 'not updated y');
    expect(undefined).equals(obj.z, 'updated z but should not');
    obj.x = 7;
    expect(7).equals(obj.y, 'not updated y 2');
    expect(7).equals(obj.z, 'not updated z 2');
  });

  it('dynamically disable update for everything', function () {
    let obj = {}; let updateRun = false;
    connect(obj, 'x', obj, 'y');
    connect(obj, 'x', obj, 'z');
    noUpdate(function () {
      noUpdate(function () {
        updateRun = true;
        obj.x = 5;
      });
      obj.x = 6;
    });
    expect().assert(updateRun, 'update not run');
    expect(undefined).equals(obj.y, 'y should not be updated');
    expect(undefined).equals(obj.z, 'updated z but should not');
    obj.x = 7;
    expect(7).equals(obj.y, 'not updated y 2');
    expect(7).equals(obj.z, 'not updated z 2');
  });
});
