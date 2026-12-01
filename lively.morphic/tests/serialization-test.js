/* global it, describe, beforeEach, afterEach */
import { createDOMEnvironment } from '../rendering/dom-helper.js';
import { MorphicEnv, Morph } from '../index.js';
import { morph } from '../index.js';
import { expect } from 'mocha-es6';
import { pt, Color } from 'lively.graphics';
import * as moduleManager from 'lively.modules';
import { serializeMorph, createMorphSnapshot, deserializeMorph, loadMorphFromSnapshot } from '../serialization.js';
import { arr } from 'lively.lang';
import ObjectPackage from 'lively.classes/object-classes.js';

let world;
function createDummyWorld () {
  return world = morph({
    type: 'world',
    name: 'world',
    extent: pt(300, 300),
    submorphs: [{
      name: 'submorph1',
      extent: pt(100, 100),
      position: pt(10, 10),
      fill: Color.red,
      submorphs: [{ name: 'submorph2', extent: pt(20, 20), position: pt(5, 10), fill: Color.green }]
    }]
  });
}

let env;
async function setup () {
  env = new MorphicEnv(await createDOMEnvironment());
  MorphicEnv.pushDefault(env);
  await env.setWorld(createDummyWorld());
}

function teardown () { MorphicEnv.popDefault().uninstall(); }

class OnLoadTestMorph extends Morph { onLoad () { this.onLoadCalled = true; }}

describe('morph serialization', function () {
  this.timeout(5000);

  beforeEach(setup);
  afterEach(teardown);

  it('serialize single morph', () => {
    let m = morph({ fill: Color.red, position: pt(10, 20) });
    let copy = deserializeMorph(serializeMorph(m));
    expect(copy).instanceOf(m.constructor);
    expect(copy.id).equals(m.id);
    expect(copy).not.equal(m);
    expect(copy.position).equals(m.position);
    expect(copy.fill).equals(m.fill);
    expect(copy.extent).equals(m.extent);
  });

  it('reopens desktop image URLs against the current runtime base', () => {
    const previousNative = globalThis.livelyNative;
    const previousDesktop = globalThis.__LIVELY_DESKTOP_APP__;
    const previousBase = System.baseURL;
    try {
      globalThis.__LIVELY_DESKTOP_APP__ = true;
      for (const baseURL of ['file:///desktop/runtime-root/', 'http://127.0.0.1:9011/']) {
        globalThis.livelyNative = baseURL.startsWith('file:') ? { assetURL: url => url } : undefined;
        System.config({ baseURL });
        const image = morph({ type: 'image', imageUrl: baseURL + 'assets/image.svg' });
        const snapshot = serializeMorph(image);
        globalThis.livelyNative = undefined;
        System.config({ baseURL: previousBase });
        expect(deserializeMorph(snapshot).imageUrl).equals(previousBase + 'assets/image.svg');
        expect(image.imageUrl).equals(baseURL + 'assets/image.svg');
        const remote = morph({ type: 'image', imageUrl: 'https://remote.example/image.svg' });
        expect(deserializeMorph(serializeMorph(remote)).imageUrl).equals(remote.imageUrl);
      }
    } finally {
      System.config({ baseURL: previousBase });
      globalThis.livelyNative = previousNative;
      globalThis.__LIVELY_DESKTOP_APP__ = previousDesktop;
    }
  });

  it('saves a text morph without the anchors of its empty selection, also inside an object marked lively-serialize-leniently', () => {
    // A frame of a saved debugger is such an object; the pool saves the anchors of a text morph that it reaches there first
    // under ids of their own.
    const lenient = Symbol.for('lively-serialize-leniently');
    const selectionAnchorIds = text => text.anchors.filter(anchor => anchor.id.includes('selection-')).map(anchor => anchor.id).sort();
    for (const wrap of [text => text, text => ({ [lenient]: true, text })]) {
      const text = morph({ type: 'text', textString: 'hello' }), root = wrap(text);
      expect([text.selection.isEmpty(), selectionAnchorIds(text).length]).deep.equals([true, 2]);
      const loaded = deserializeMorph(serializeMorph(root)), restored = root === text ? loaded : loaded.text;
      const selections = restored.selection.selections || [restored.selection];
      expect(selectionAnchorIds(restored), root === text ? 'text' : 'lenient object')
        .deep.equals(selections.flatMap(({ startAnchor, endAnchor }) => [startAnchor.id, endAnchor.id]).sort());
    }
  });

  it('uses onLoad function', () => {
    let m = new OnLoadTestMorph();
    expect(m.onLoadCalled).equals(true, 'onLoad not called on construction');
    m.onLoadCalled = false;
    expect(m.copy().onLoadCalled).equals(true, 'onLoad not called on deserialization');
  });

  it('deserializes DataView snapshots written with or without native value expressions', () => {
    const bytes = new Uint8Array([10, 20, 30, 40]);
    const m = morph({ metadata: { view: new DataView(bytes.buffer, 1, 2) } });
    const roundtripped = deserializeMorph(serializeMorph(m), { reinitializeIds: true });
    expect(roundtripped.metadata.view).instanceOf(DataView);
    expect(roundtripped.metadata.view.byteLength).equals(2);
    expect([
      roundtripped.metadata.view.getUint8(0),
      roundtripped.metadata.view.getUint8(1)
    ]).deep.equals([20, 30]);

    // Simulate a legacy snapshot that stored DataView via lively.serializer-class-info without __expr__.
    const legacy = serializeMorph(morph({ metadata: { view: {} } }));
    const metaId = legacy.snapshot[legacy.id].props.metadata.value.id;
    const viewId = legacy.snapshot[metaId].props.view.value.id;
    legacy.snapshot[viewId] = {
      rev: 0,
      props: {},
      'lively.serializer-class-info': { className: 'DataView' }
    };
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.map(String).join(' '));
    let restored;
    try {
      restored = deserializeMorph(legacy, { reinitializeIds: true });
    } finally {
      console.error = origError;
    }
    expect(errors).deep.equals([]);
    expect(restored.metadata.view).instanceOf(DataView);
    expect(restored.metadata.view.byteLength).equals(0);
  });

  describe('object packages', () => {
    let objPackages = [];

    afterEach(async () => {
      await Promise.all(objPackages.map(ea => ea.remove()));
      objPackages.length = 0;
    });

    it('gets snapshotted', async () => {
      let p1 = ObjectPackage.withId('MorphA');
      let p2 = ObjectPackage.withId('MorphB');

      objPackages.push(p1, p2);

      let c1 = await p1.ensureObjectClass(Morph);
      let c2 = await p2.ensureObjectClass(Morph);
      await p1.objectModule.systemModule.changeSource(`
        import { Morph } from "lively.morphic";
        export default class MorphA extends Morph {
          static get properties() { return {foo: {}}; }
        }`);

      let m1 = new c1();
      m1.foo = new c2();

      let snap = await createMorphSnapshot(m1, { addPreview: false, moduleManager });
      expect(snap.packages['local://lively-object-modules/']).to.have.keys('MorphA', 'MorphB');
    });

    describe('dealing with versions', () => {
      let snap1, snap2, snap3, p1, obj, c1;

      beforeEach(async () => {
        p1 = ObjectPackage.withId('MorphA');

        objPackages.push(p1);

        c1 = await p1.ensureObjectClass(Morph), obj = new c1();

        snap1 = await createMorphSnapshot(obj, { addPreview: false, moduleManager });

        await p1.objectModule.systemModule.changeSource(`
          import { Morph } from "lively.morphic";
          export default class MorphA extends Morph {m() { return 23; }}`);
        var config = await p1.resource('package.json').readJson();
        p1.systemPackage.updateConfig({ ...config, version: '0.2.0' });

        snap2 = await createMorphSnapshot(obj, { addPreview: false, moduleManager });

        await p1.objectModule.systemModule.changeSource(`
          import { Morph } from "lively.morphic";
          export default class MorphA extends Morph {m() { return 24; }}`);
        var config = await p1.resource('package.json').readJson();
        p1.systemPackage.updateConfig({ ...config, version: '0.3.0' });

        snap3 = await createMorphSnapshot(obj, { addPreview: false, moduleManager });
      });

      it('newer package versions get not overridden', async () => {
        expect(obj.m()).equals(24);
        let obj2 = await loadMorphFromSnapshot(snap2, { moduleManager });
        expect(obj.m()).equals(24);
        expect(obj2.m()).equals(24);

        await p1.objectModule.systemModule.changeSource(`
          import { Morph } from "lively.morphic";
          export default class MorphA extends Morph {m() { return 25; }}`);
        let obj3 = await loadMorphFromSnapshot(snap2, { moduleManager });

        expect(obj.m()).equals(25);
        expect(obj3.m()).equals(25);
      });
    });
  });
});
