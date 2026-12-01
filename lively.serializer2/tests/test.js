/* global describe, it, beforeEach, afterEach,System */
import { expect, chai } from 'mocha-es6';

import { obj, arr } from 'lively.lang';
import { ObjectPool, deserializeWithMigrations, requiredModulesOfSnapshot, ObjectRef, serialize, deserialize } from '../index.js';
import { Plugin, plugins } from '../plugins.js';
import { removeUnreachableObjects } from '../snapshot-navigation.js';

function serializationRoundtrip (obj) {
  let snap = objPool.snapshotObject(obj);
  let id = objPool.ref(obj).id;
  removeUnreachableObjects([id], snap.snapshot);
  return ObjectPool.resolveFromSnapshotAndId(
    JSON.parse(JSON.stringify(snap)), objPool.options);
  return ObjectPool.resolveFromSnapshotAndId(
    JSON.parse(JSON.stringify(objPool.snapshotObject(obj))), objPool.options);
}

function itSerializesInto (subject, expected) {
  let title = `serializes ${String(subject)} into ${JSON.stringify(expected)}`;
  return it(title, () => {
    let { id, snapshot } = serialize(subject, { objPool });
    expect(snapshot[id]).deep.equals(expected);
  });
}

let objPool;

/** An object that the serializer saves under its _id (see __serialization_id_property__), as it saves a morph. */
export class IdentifiedItem {
  constructor (id, name) { this._id = id; this.name = name; }
  get __serialization_id_property__ () { return '_id'; }
}

/** A class instance with an id property of its own, as a model object keyed by the id of a morph. */
export class IdentifiedRecord {
  constructor (id, label) { this.id = id; this.label = label; }
}

export class TaggedMap extends Map {
  set (key, value) {
    this.writes = (this.writes || 0) + 1;
    return super.set(key, value);
  }

  describe () { return `${this.label}:${this.size}`; }
}

export class DeepTaggedMap extends TaggedMap {}

export class TaggedSet extends Set {
  add (value) {
    this.adds = (this.adds || 0) + 1;
    return super.add(value);
  }

  describe () { return `${this.label}:${this.size}`; }
}

export class DeepTaggedSet extends TaggedSet {}

describe('object registration', () => {
  beforeEach(() => objPool = new ObjectPool());

  it('registers objects', () => {
    let o = { id: '123' };
    let ref = objPool.add(o);
    expect(objPool.resolveToObj('123')).equals(o, 'object not found in pool');
    expect(objPool.resolveToObj('1234')).equals(undefined, 'unknown id returned sth');
    expect(ref.id).equals('123');
  });

  it('pool remembers objects', () => {
    let o = {};
    let ref1 = objPool.add(o);
    let ref2 = objPool.add(o);
    expect(objPool.resolveToObj(ref1.id)).equals(o);
    expect(ref1).equals(ref2, 'different refs');
  });
});

describe('snapshots', () => {
  beforeEach(() => objPool = new ObjectPool());

  it('keeps absolute class-module references when no package name is recorded, and serializes dictionaries', () => {
    const modules = ['http://127.0.0.1:9011/project/foo.js', 'local://project/foo.js', 'file:///tmp/project/foo.js'];
    const entry = module => ({'lively.serializer-class-info': {className: 'Example', module}, props: {}});
    const snapshot = {...modules.map(pathInPackage => entry({package: {}, pathInPackage})),
      named: entry({package: {name: 'lively.context'}, pathInPackage: './lib/interpreter.js'})};
    expect(requiredModulesOfSnapshot(snapshot)).deep.equals([...modules, 'lively.context/lib/interpreter.js']);
    expect(serializationRoundtrip(Object.assign(Object.create(null), {value: 23})).value).equals(23);
  });

  it('snapshots', () => {
    let o = { foo: 23, ref: { bar: 24 } };
    let { id, snapshot } = objPool.snapshotObject(o);
    let objPool2 = ObjectPool.fromSnapshot(snapshot);

    expect(objPool2.resolveToObj(id)).not.equals(o, 'identical object');
    expect(objPool2.resolveToObj(id))
      .deep.equals({ ...o, _rev: 0, ref: { ...o.ref, _rev: 0 } }, 'object structure changed');
    expect(objPool.objects()).to.have.length(2);
    expect(objPool2.objects()).containSubset(objPool.objects(), 'object list diverged');
  });

  it('snapshots and replaces ids', () => {
    let o1 = { id: 'o1' }; let o2 = { id: 'o2' };

    o1.bar = [o2];
    o2.o1 = o1;

    let opts = {
      reinitializeIds (id, ref) {
        if (id === 'o1') return 'new_o1';
        if (id === 'o2') return 'new_o2';
        return null;
      }
    };

    let newO1 = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(o1), opts);
    expect(newO1).containSubset({ id: 'new_o1', bar: [{ id: 'new_o2', o1: {} }] });
  });
});

describe('marshalling', () => {
  beforeEach(() => objPool = new ObjectPool());

  describe('symbols', () => {
    beforeEach(() => objPool = new ObjectPool({ plugins: [plugins.customSerializePlugin] }));

    itSerializesInto(Symbol.for('test'), { __expr__: '__lv_expr__:Symbol.for("test")' });
    itSerializesInto(Symbol.iterator, { __expr__: '__lv_expr__:Symbol.iterator' });

    it('registers custom symbol', () => {
      let s = Symbol('foo');
      let ref = objPool.add(s);
      expect(ref).to.have.property('id');
      expect(ref.isObjectRef).equals(true);
      objPool.snapshot();
      expect(ref.currentSnapshot.__expr__).equals('__lv_expr__:Symbol("foo")');
      expect(objPool.resolveToObj(ref.id)).equals(s);
    });

    it('snapshots object with named / known symbols', () => {
      let obj = { foo: Symbol.for('test'), bar: Symbol.iterator };
      let { foo, bar } = serializationRoundtrip(obj);
      expect(foo).equals(Symbol.for('test'));
      expect(bar).equals(Symbol.iterator);
    });

    it('snapshots object with custom symbols', () => {
      let obj = { foo: Symbol('test') };
      let { foo } = serializationRoundtrip(obj);
      expect(foo).not.equals(obj.foo);
      expect(foo).stringEquals(obj.foo);
    });

    it('property symbols are ignored', () => {
      let obj = { [Symbol.for('test')]: 23, foo: 24 };
      expect(serializationRoundtrip(obj)).deep.equals({ foo: 24, _rev: 0 });
    });

    it('serializes symbol directly', () => {
      let obj = { foo: Symbol('test') };
      let obj2 = serializationRoundtrip(Symbol('test'));
      expect(obj2).not.equals(obj);
      expect(obj2).stringEquals(Symbol('test'));
    });
  });

  describe('built-in js objects', () => {
    let pluginsForBuiltins = [
      plugins.customSerializePlugin,
      plugins.classPlugin,
      plugins.additionallySerializePlugin];

    it('Map', () => {
      let obj = {}; let obj2 = { bar: 23 };
      obj.map = new Map([['a', 1], [obj2, 2], ['c', obj]]);
      objPool = ObjectPool.withObject(obj, { plugins: pluginsForBuiltins });

      let id = objPool.ref(obj).id;
      let snap = objPool.snapshotObject(obj);
      removeUnreachableObjects([id], snap.snapshot);

      let objCopy = ObjectPool.resolveFromSnapshotAndId(snap, objPool.options);
      // let objCopy = serializationRoundtrip(obj),
      let copiedMap = objCopy.map;

      expect(copiedMap).instanceof(Map);
      let entries = Array.from(copiedMap.entries());
      expect(entries).length(3);
      expect(entries[0]).equals(['a', 1]);
      expect(entries[1]).containSubset([{ bar: 23 }, 2]);
      expect(entries[2]).equals(['c', objCopy]);
    });

    it('Set', () => {
      let obj = {}; let obj2 = { bar: 23 };
      let set = new Set(['a', obj, obj2]);
      obj.set = set;
      obj.obj2 = obj2;
      objPool = ObjectPool.withObject(obj, { plugins: pluginsForBuiltins });

      let objCopy = serializationRoundtrip(obj);
      let entries = Array.from(objCopy.set.values());
      expect(entries).to.have.length(3);
      expect(entries[0]).equals('a');
      expect(entries[1]).equals(objCopy);
      expect(entries[2]).equals(objCopy.obj2);
    });

    it('Map and Set subclasses preserve entries, own properties, prototype, and cycles', () => {
      const payload = { value: 42 };
      const map = new TaggedMap([['k1', payload]]);
      map.label = 'primary';
      map.writes = 0;
      map.set('self', map);
      map.extra = { nested: map };
      const deepMap = new DeepTaggedMap([['d', 1]]);
      deepMap.label = 'deep';
      const set = new TaggedSet(['v1', payload]);
      set.label = 'tags';
      set.adds = 0;
      set.add(set);
      set.meta = { owner: set };
      const deepSet = new DeepTaggedSet(['x']);
      deepSet.label = 'deep-set';

      const copy = deserialize(JSON.parse(JSON.stringify(serialize({
        map, sameMap: map, deepMap, set, sameSet: set, deepSet, payload
      }))));

      expect(copy.map).instanceof(TaggedMap);
      expect(copy.map).instanceof(Map);
      expect(copy.sameMap).equals(copy.map);
      expect(copy.map.label).equals('primary');
      expect(copy.map.writes).equals(1);
      expect(copy.map.get('k1')).equals(copy.payload);
      expect(copy.map.get('self')).equals(copy.map);
      expect(copy.map.extra.nested).equals(copy.map);
      expect(copy.map.describe()).equals('primary:2');
      copy.map.set('after', 99);
      expect(copy.map.get('after')).equals(99);
      expect(copy.map.writes).equals(2);

      expect(copy.deepMap).instanceof(DeepTaggedMap);
      expect(copy.deepMap).instanceof(TaggedMap);
      expect(copy.deepMap.label).equals('deep');
      expect(copy.deepMap.get('d')).equals(1);

      expect(copy.set).instanceof(TaggedSet);
      expect(copy.set).instanceof(Set);
      expect(copy.sameSet).equals(copy.set);
      expect(copy.set.label).equals('tags');
      expect(copy.set.adds).equals(1);
      expect(copy.set.has('v1')).equals(true);
      expect(copy.set.has(copy.payload)).equals(true);
      expect(copy.set.has(copy.set)).equals(true);
      expect(copy.set.meta.owner).equals(copy.set);
      expect(copy.set.describe()).equals('tags:3');
      copy.set.add('after');
      expect(copy.set.has('after')).equals(true);
      expect(copy.set.adds).equals(2);

      expect(copy.deepSet).instanceof(DeepTaggedSet);
      expect(copy.deepSet).instanceof(TaggedSet);
      expect(copy.deepSet.label).equals('deep-set');
      expect(copy.deepSet.has('x')).equals(true);

      // Root Map/Set subclass serialization works directly too.
      const originalRootMap = new TaggedMap([['r', 7]]);
      originalRootMap.label = 'root';
      const rootMap = deserialize(JSON.parse(JSON.stringify(serialize(originalRootMap))));
      expect(rootMap).instanceof(TaggedMap);
      expect(rootMap.label).equals('root');
      expect(rootMap.get('r')).equals(7);
      const originalRootSet = new TaggedSet(['r']);
      originalRootSet.label = 'root-set';
      const rootSet = deserialize(JSON.parse(JSON.stringify(serialize(originalRootSet))));
      expect(rootSet).instanceof(TaggedSet);
      expect(rootSet.label).equals('root-set');
      expect(rootSet.has('r')).equals(true);
    });

    it('native ES Map and Set subclasses restore without invoking subclass constructors', () => {
      const NativeMapSub = new Function('return class NativeMapSub extends Map { constructor(req) { super(); this.tag = req.tag; } }')();
      const NativeSetSub = new Function('return class NativeSetSub extends Set { constructor(req) { super(); this.tag = req.tag; } }')();
      System.global.NativeMapSub = NativeMapSub;
      System.global.NativeSetSub = NativeSetSub;
      try {
        const m = new NativeMapSub({ tag: 'nm' });
        m.set('a', 1);
        const s = new NativeSetSub({ tag: 'ns' });
        s.add('b');
        const copy = deserialize(JSON.parse(JSON.stringify(serialize({ m, s }))));
        expect(copy.m).instanceof(NativeMapSub);
        expect(copy.m).instanceof(Map);
        expect(copy.m.tag).equals('nm');
        expect(copy.m.get('a')).equals(1);
        expect(copy.s).instanceof(NativeSetSub);
        expect(copy.s).instanceof(Set);
        expect(copy.s.tag).equals('ns');
        expect(copy.s.has('b')).equals(true);
      } finally {
        delete System.global.NativeMapSub;
        delete System.global.NativeSetSub;
      }
    });

    it('Date, RegExp, primitive wrappers, ArrayBuffer, DataView and typed arrays by value, each instance once', () => {
      const date = new Date(86400000), regExp = /ab+c/gi, bytes = new Uint8Array([7, 8, 9, 10]);
      regExp.lastIndex = 2;
      const subject = {
        date, again: date, regExp, number: new Number(-0), string: new String('s'), boolean: new Boolean(false),
        buffer: new Uint8Array([1, 2, 3]).buffer, view: new DataView(new Uint8Array([4, 5]).buffer),
        bytes, slice: bytes.subarray(1, 3), floats: new Float64Array([NaN, -0, 1.5]), big: new BigInt64Array([-(2n ** 63n)])
      };
      const copy = deserialize(JSON.parse(JSON.stringify(serialize(subject))));
      expect([copy.date.getTime(), copy.again === copy.date, String(copy.regExp), copy.regExp.lastIndex,
        Object.is(copy.number.valueOf(), -0), copy.string.valueOf(), copy.boolean.valueOf(), [...new Uint8Array(copy.buffer)],
        copy.view.getUint8(1), [...copy.bytes], [...copy.slice], [...copy.floats].map(String), Object.is(copy.floats[1], -0),
        copy.big[0]]).deep.equals([86400000, true, '/ab+c/gi', 2, true, 's', false, [1, 2, 3], 5, [7, 8, 9, 10], [8, 9],
        ['NaN', '0', '1.5'], true, -(2n ** 63n)]);
      expect([copy.date, copy.regExp, copy.number, copy.string, copy.boolean, copy.buffer, copy.view, copy.bytes, copy.floats, copy.big]
        .map(value => value.constructor)).deep.equals([Date, RegExp, Number, String, Boolean, ArrayBuffer, DataView, Uint8Array, Float64Array, BigInt64Array]);
    });
  });

  describe('serialized expressions', () => {
    beforeEach(() => objPool = new ObjectPool({ plugins: [plugins.customSerializePlugin] }));

    it('simple', () => {
      function __serialize__ () {
        return {
          __expr__: `({n: ${this.n + 1}, __serialize__: ${String(this.__serialize__)}})`
        };
      }
      let exprObj = { n: 1, __serialize__ };
      let obj = { foo: exprObj };
      let snap = objPool.snapshotObject(obj);
      let obj2 = ObjectPool.resolveFromSnapshotAndId(snap, objPool.options);
      expect(obj2).has.nested.property('foo.n', 2);
      expect(obj2.foo).property('__serialize__').to.be.a('function');
    });

    it('serialized object is expr itself', () => {
      let exprObj = { n: 1, __serialize__ () { return { __expr__: `({n: ${this.n + 1}})` }; } };
      let obj2 = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(exprObj), objPool.options);
      expect(obj2).property('n', 2);
    });

    it('__serialize__ in property is inlined in snapshot', () => {
      let foo = { __serialize__: () => ({ __expr__: 'foo()' }) };
      let obj = { foo };
      let { id, snapshot } = objPool.snapshotObject(obj);
      expect(snapshot).deep.equals(
        { [id]: { rev: 0, props: { foo: { value: '__lv_expr__:foo()' } } } });
      try {
        System.global.foo = () => foo;
        var obj2 = ObjectPool.resolveFromSnapshotAndId({ id, snapshot }, objPool.options);
      } finally { delete System.global.foo; }
      expect(obj2).deep.equals(obj2, 'deserialize not working');
    });

    it('bindings via object import', async () => {
      await System.import('lively.serializer2/tests/test-resources/module1.js');
      let exprObj = {
        n: 1,
        __serialize__ () {
          return {
            __expr__: `createSomeObject(${this.n})`,
            bindings: { 'lively.serializer2/tests/test-resources/module1.js': ['createSomeObject'] }
          };
        }
      };
      let obj2 = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(exprObj), objPool.options);
      expect(obj2).property('n', 2);
    });

    it('finds required modules', async () => {
      await System.import('lively.serializer2/tests/test-resources/module1.js');

      let exprObj = {
        n: 1,
        __serialize__ () {
          return {
            __expr__: `createSomeObject(${this.n})`,
            bindings: { 'lively.serializer2/tests/test-resources/module1.js': ['createSomeObject'] }
          };
        }
      };

      expect(requiredModulesOfSnapshot(objPool.snapshotObject(exprObj)))
        .equals(['lively.serializer2/tests/test-resources/module1.js']);
    });
  });

  describe('nested arrays', () => {
    it('serialize correctly', () => {
      let obj1a = { foo: 23 };
      let obj2a = { bar: [123, [obj1a]] };
      let { id: id1a } = objPool.add(obj1a);
      let { id: id2a } = objPool.add(obj2a);
      let objPool2 = ObjectPool.fromSnapshot(objPool.snapshot());
      let obj2b = objPool2.resolveToObj(id2a);
      let obj1b = objPool2.resolveToObj(id1a);

      expect(obj2b).containSubset({ bar: [123, [{ foo: 23 }]] });

      expect(obj2b.bar[1][0]).equals(obj1b);
    });
  });

  describe('ignore properties', () => {
    beforeEach(() => (objPool = new ObjectPool({ plugins: [plugins.onlySerializePropsPlugin, plugins.dontSerializePropsPlugin] })));

    it('via __dont_serialize__', () => {
      let obj = { foo: 23, bar: 24, __dont_serialize__: ['bar'] };
      let objCopy = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(obj));
      expect(objCopy).deep.equals({ _rev: 0, foo: 23, __dont_serialize__: ['bar'] });
    });

    it('__dont_serialize__ is merged in proto chain', () => {
      let proto = Object.assign(Object.create({ __dont_serialize__: ['bar'] }), { __dont_serialize__: ['baz'] });
      let obj = Object.assign(Object.create(proto), { __dont_serialize__: ['zork'], foo: 1, bar: 2, baz: 3, zork: 4 });
      let objCopy = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(obj));
      expect(objCopy).deep.equals({ _rev: 0, foo: 1, __dont_serialize__: ['zork'] });
    });

    it('__only_serialize__', () => {
      let obj = { foo: 23, bar: 24, __only_serialize__: ['bar'] };
      let objCopy = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(obj));
      expect(objCopy).deep.equals({ _rev: 0, bar: 24 });
    });

    it('__only_serialize__ and __dont_serialize__', () => {
      let obj = { foo: 23, bar: 24, baz: 123, __only_serialize__: ['foo', 'bar'], __dont_serialize__: ['bar'] };
      let objCopy = ObjectPool.resolveFromSnapshotAndId(objPool.snapshotObject(obj));
      expect(objCopy).deep.equals({ _rev: 0, foo: 23 });
    });
  });

  describe('__additionally_serialize__ hook', () => {
    beforeEach(() => (objPool = new ObjectPool({ plugins: [plugins.additionallySerializePlugin] })));

    it('gets called and has access to serialized obj', () => {
      let obj = {
        __additionally_serialize__: (snapshot, objRef) => snapshot.props.foo = 23
      }; let { id, snapshot } = objPool.snapshotObject(obj);
      expect(snapshot).containSubset({ [id]: { rev: 0, props: { foo: 23 } } });
    });

    it('can register new objects', () => {
      let obj1 = { bar: 99 }; let obj2 = {
        __additionally_serialize__: (snapshot, objRef, pool, add) => add('other', [obj1])
      }; let { id } = objPool.add(obj2);

      expect(obj.values(objPool.snapshot())).containSubset([
        { props: { other: { value: [] } } },
        { props: { bar: { value: 99 } } }
      ]);

      expect(serializationRoundtrip(obj2))
        .containSubset({ other: [{ bar: 99 }] });
    });

    it('can remove registered objects', () => {
      let other1 = { bar: 99 };
      let other2 = { zork: 33 };
      let obj3 = {
        other1,
        other2,
        __additionally_serialize__ (snapshot, objRef, pool, add) { delete snapshot.props.other1; }
      };
      let { id, snapshot } = serialize(obj3, { objPool });
      let ids = Object.keys(snapshot);
      let otherId = arr.without(ids, id)[0];

      let expected = [{
        rev: 0,
        props: { other2: { value: { __ref__: true, id: otherId, rev: 0 } } }
      },
      { props: { zork: { value: 33 } }, rev: 0 }
      ];

      expect(obj.values(snapshot)).containSubset(expected);
    });

    it('verbatim properties', () => {
      let obj = {
        __additionally_serialize__ (snapshot, _, _2, add) { add('foo', [{ xxx: 23 }], true); }
      }; let { id } = objPool.add(obj);

      expect(objPool.snapshot())
        .containSubset({ [id]: { rev: 0, props: { foo: { value: [{ xxx: 23 }] } } } });

      expect(ObjectPool.fromSnapshot(objPool.snapshot()).resolveToObj(id))
        .containSubset({ foo: [{ xxx: 23 }] });
    });
  });
});

describe('plugins', () => {
  it('serializeObject', () => {
    let o = { bar: 23 };
    let p = Object.assign(new Plugin(), {
      serializeObject (pool, objRef, serializedObjMap, path) { return { fooo: 23 }; }
    });
    let s = ObjectPool.withObject(o, { plugins: [p] }).snapshot();
    expect(obj.values(s)).deep.equals([{ fooo: 23 }]);
  });

  it('additionallySerialize', () => {
    let o = { bar: 23 };
    let p = Object.assign(new Plugin(), {
      additionallySerialize (pool, ref, snapshot, addFn) {
        snapshot.props.bar.value++;
        addFn('foo', 99);
      }
    });
    let s = ObjectPool.withObject(o, { plugins: [p] }).snapshot();
    expect(obj.values(s)).deep.equals([
      { props: { bar: { value: 24 }, foo: { value: 99 } }, rev: 0 }
    ]);
  });

  it('propertiesToSerialize', () => {
    let o = { bar: 23, foo: 99 };
    let p = Object.assign(new Plugin(), {
      propertiesToSerialize (pool, ref, snapshot, keysSoFar) { return ['bar']; }
    });
    let s = ObjectPool.withObject(o, { plugins: [p] }).snapshot();
    expect(obj.values(s)).deep.equals([{ props: { bar: { value: 23 } }, rev: 0 }]);
  });

  it('deserializeObject', () => {
    let snapshot = {
      a: { special: true, props: { bar: { key: 'bar', value: 24 } } },
      b: { props: { foo: { key: 'foo', value: 99 } } }
    };
    let p = Object.assign(new Plugin(), {
      deserializeObject (pool, ref, snapshot, path) { return snapshot.special ? { verySpecial: true } : null; }
    });
    let pool = ObjectPool.fromSnapshot(snapshot, { plugins: [p] });

    expect(pool.resolveToObj('b')).deep.equals({ foo: 99, _rev: 0 });
    expect(pool.resolveToObj('a')).deep.equals({ verySpecial: true, bar: 24, _rev: 0 });
  });
});

describe('objects marked lively-serialize-leniently', () => {
  const lenient = Symbol.for('lively-serialize-leniently');
  const roundTrip = value => deserialize(JSON.parse(JSON.stringify(serialize(value))));
  const quietly = body => {
    const { warn, error } = console, messages = [];
    console.warn = console.error = (...args) => messages.push(args.join(' '));
    try { return body(messages); } finally { Object.assign(console, { warn, error }); }
  };
  /** An ordinary object that the save writes first, and a lenient object whose chain reaches it `depth` properties deep. */
  const chainTo = (shared, depth) => {
    let chain = { end: shared };
    for (let i = 0; i < depth; i++) chain = { next: chain };
    return chain;
  };

  it('refers to an object that the save has written, also at the end of a path longer than the depth limit', () => {
    quietly(messages => {
      const shared = { tag: 'ordinary' };
      const restored = roundTrip({ holder: { shared }, frame: { [lenient]: true, chain: chainTo(shared, 98) } });
      let end = restored.frame.chain;
      while (end.next) end = end.next;
      expect([restored.holder.shared, end.end === restored.holder.shared, messages]).deep.equals([{ tag: 'ordinary' }, true, []]);
    });
  });

  it('restores a WeakMap and a WeakSet as undefined with a warning, and the values that a snapshot saves by value as they are', () => {
    quietly(messages => {
      const date = new Date(5), restored = roundTrip({ frame: { [lenient]: true, map: new WeakMap([[date, 1]]), set: new WeakSet(), date } });
      expect([restored.frame.map, restored.frame.set, restored.frame.date.getTime()]).deep.equals([undefined, undefined, 5]);
      expect(messages.filter(message => /an instance of Weak(Map|Set)/.test(message)).length).equals(2);
    });
  });

  it('refuses a save whose path to an object without snapshot is longer than the depth limit', () => {
    quietly(() => expect(() => serialize({ frame: { [lenient]: true, chain: chainTo({}, 105) } })).throws(/Stopping serializer/));
  });

  it('saves the plain objects of a lenient object under ids of their own and restores their id and _rev properties', () => {
    // `item` is saved under its _id, as a morph is; `entry` holds that id, `a` and `b` hold an equal id.
    const item = new IdentifiedItem('m-1', 'item'), entry = { id: item._id, label: 'entry' }, doc = { id: 'r-1', _rev: 3, title: 't' };
    const a = { id: 1, n: 'a' }, b = { id: 1, kind: 'b' }, bare = Object.assign(Object.create(null), { id: 'n-1', _rev: '2-x' });
    const { id, snapshot } = serialize({ holder: { item }, frame: { [lenient]: true, entry, doc, list: [a], b, bare } });
    expect(['r-1', '1', 'n-1'].filter(key => key in snapshot)).deep.equals([]);
    // As lively.morphic loads a world, a loaded item gets a new id, and the id of another loaded object that equals its
    // snapshot id becomes null.
    const reinitializeIds = (id, ref) => ref.realObj instanceof IdentifiedItem ? 'new-' + id : null;
    const { frame, holder } = deserialize({ id, snapshot: JSON.parse(JSON.stringify(snapshot)) }, { reinitializeIds });
    expect([holder.item instanceof IdentifiedItem, holder.item._id, holder.item.name, frame.entry, frame.doc, frame.list, frame.b, { ...frame.bare }])
      .deep.equals([true, 'new-m-1', 'item', { id: 'm-1', label: 'entry' }, { id: 'r-1', _rev: 3, title: 't' }, [{ id: 1, n: 'a' }],
        { id: 1, kind: 'b' }, { id: 'n-1', _rev: '2-x' }]);
  });

  it('saves the class instances of a lenient object other than morphs under ids of their own, and an object that the ordinary graph holds too as one object', () => {
    // `item` is saved under its _id, as a morph is; `view` holds that id, `a` and `b` hold an equal id, `doc` has an own
    // _rev, and the save reaches `shared` in the ordinary graph or in the lenient object first.
    const reinitializeIds = (id, ref) => ref.realObj instanceof IdentifiedItem ? 'new-' + id : null;
    const record = value => value instanceof IdentifiedRecord && [value.id, value.label, value._rev];
    for (const lenientFirst of [false, true]) {
      const item = new IdentifiedItem('m-1', 'item'), shared = new IdentifiedRecord('s-1', 'shared'), holder = { item, shared };
      const frame = { [lenient]: true, view: new IdentifiedRecord(item._id, 'view'), a: new IdentifiedRecord('k-1', 'a'),
        b: new IdentifiedRecord('k-1', 'b'), doc: Object.assign(new IdentifiedRecord('r-1', 'doc'), { _rev: 3 }), shared };
      const { id, snapshot } = serialize(lenientFirst ? { frame, holder } : { holder, frame });
      const restored = deserialize({ id, snapshot: JSON.parse(JSON.stringify(snapshot)) }, { reinitializeIds });
      expect([restored.holder.item instanceof IdentifiedItem, restored.holder.item._id, restored.holder.item.name,
        ...['view', 'a', 'b', 'doc'].map(key => record(restored.frame[key])), restored.frame.shared === restored.holder.shared,
        restored.holder.shared.label], lenientFirst ? 'lenient object first' : 'ordinary graph first')
        .deep.equals([true, 'new-m-1', 'item', ['m-1', 'view', undefined], ['k-1', 'a', undefined], ['k-1', 'b', undefined],
          ['r-1', 'doc', 3], true, 'shared']);
    }
  });

  it('saves plain objects and class instances outside lenient objects under their id and their _rev as revision', () => {
    const { snapshot } = serialize({ holder: { doc: { id: 'r-1', _rev: 3, title: 't' }, record: Object.assign(new IdentifiedRecord('k-1', 'r'), { _rev: 2 }) } });
    expect([snapshot['r-1'].rev, snapshot['r-1'].ownRev, Object.keys(snapshot['r-1'].props)]).deep.equals([3, undefined, ['id', '_rev', 'title']]);
    expect([snapshot['k-1'].rev, snapshot['k-1'].ownRev, Object.keys(snapshot['k-1'].props)]).deep.equals([2, undefined, ['id', 'label', '_rev']]);
  });

  it('leaves out every object that the failing snapshot of a value added, so that no snapshot refers to a missing one', () => {
    quietly(messages => {
      let failing = true;
      const value = { __additionally_serialize__ () { if (failing) { failing = false; throw new Error('the first snapshot fails'); } } };
      const child = { back: value };
      value.child = child;
      const restored = roundTrip({ frame: { [lenient]: true, value }, holder: { child } });
      expect([restored.frame.value, restored.holder.child.back.child === restored.holder.child]).deep.equals([undefined, true]);
      expect(messages.filter(message => /missing snapshot/.test(message))).deep.equals([]);
    });
  });
});

describe('object migrations', () => {
  it('applies snapshot converters', () => {
    let obj = { foo: { bar: 23 } };
    let migrations = [
      {
        snapshotConverter: snap => {
          let { snapshot } = snap;
          for (let key in snapshot) {
            if (snapshot[key].props.hasOwnProperty('bar')) {
              snapshot[key].props.baz = snapshot[key].props.bar;
              snapshot[key].props.baz.key = 'baz';
              delete snapshot[key].props.bar;
            }
          }
          return snap;
        }
      },

      {
        snapshotConverter: snap => {
          let { snapshot } = snap;
          for (let key in snapshot) {
            if (snapshot[key].props.hasOwnProperty('baz')) { snapshot[key].props.baz.value++; }
          }
        }
      }
    ];
    let copy = deserializeWithMigrations(serialize(obj), migrations);

    expect(copy).deep.equals({ foo: { baz: 24 } });
  });

  it('applies object converters', () => {
    let obj = { foo: { bar: 23 } };
    let migrations = [
      {
        objectConverter: (snap, pool) => {
          let { snapshot, id } = snap;
          pool.refForId(id).realObj.foo.bar++;
        }
      }
    ];
    let copy = deserializeWithMigrations(serialize(obj), migrations);

    expect(obj).deep.equals({ foo: { bar: 23 } });
    expect(copy).deep.equals({ foo: { bar: 24 } });
  });
});

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

function benchmarks () {
  let n = 100;
  let objs = lively.lang.arr.range(1, n).map(i => ({ n: i }));
  objs.slice(0, -1).forEach((obj, i) => obj.next = objs[i + 1]);
  objs[objs.length - 1].first = objs[0];

  lively.lang.fun.timeToRunN(() => { new ObjectPool().add(objs[0]); }, 1000);

  lively.lang.fun.timeToRunN(() => {
    let r = new ObjectPool();
    r.add(objs[0]);
    objPool.snapshot();
  }, 1000);

  console.profile('s');

  let uuids = Array.range(0, 10000).map(ea => lively.lang.string.newUUID());
  lively.lang.fun.timeToRunN(() => {
    let r = new ObjectPool(() => uuids.pop() || lively.lang.string.newUUID());
    r.add(objs[0]);
    // var r2 = ObjectPool.fromJSONSnapshot(r.jsonSnapshot())
    let r2 = ObjectPool.fromSnapshot(r.snapshot());
  }, 100);
  console.profileEnd('s');

  lively.lang.fun.timeToRunN(() => {
    lively.persistence.Serializer.copy(objs[0]);
  }, 100);

  let firstNewObj = objPool.resolveToObj(objPool.ref(objs[0]).id);
  expect(objs[0]).not.equals(firstNewObj);
  expect(objs[0]).deep.equals(firstNewObj);
  expect(objs).deep.equals(objPool.objects());
}
