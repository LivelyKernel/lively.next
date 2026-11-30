import { arr, Path, obj, string } from 'lively.lang';
import { isPrimitive } from './util.js';
import ClassHelper from './class-helper.js';
import ExpressionSerializer from './plugins/expression-serializer.js';
import { allPlugins, nativeValueClasses } from './plugins.js';

/*

This module defines the classes ObjectPool and ObjectRef.  ObjectPool builds an
index of objects.

For serialization, the pool starts with a single root object for which it
creates an object ref.  The object ref then traverses all its properties and
recursively adds non-primitive objects to the pool, building a snapshot (a
serializable copy) of the objects it encounters.  A snapshot is a simple JS
map/object whose keys are ids if the serialized objects and whose values are
the snapshot representation of those objects.

Example:

new ObjectPool().snapshotObject({foo: {bar: 23}}); // =>
{
  id: "EDF8404A-243A-4858-9C98-0BFEE7DB369E"
  snapshot: {
    "A1CB461E-9187-4711-BEBA-B9E3D1B6D900": {
      props: {
        bar: {key: "bar",value: 23}
      },
      rev: 0
    },
    "EDF8404A-243A-4858-9C98-0BFEE7DB369E": {
      props: {
        foo: {
          key: "foo",
          value: {__ref__: true, id: "A1CB461E-9187-4711-BEBA-B9E3D1B6D900", rev: 0}
        }
      },
      rev: 0
    }
  }
}

For deserialization the process is reversed, i.e. object refs are created from
a snapshot which then re-instantiate objects.  Object properties are hooked up
so that a copy of the original object graph is re-created.

*/

const debugSerialization = false;
const debugDeserialization = false;

const lenientKey = Symbol.for('lively-serialize-leniently');
// An error with this key refuses the save also inside an object marked lively-serialize-leniently.
const refusalKey = Symbol.for('lively-serialize-refusal');
// The native classes whose instances a snapshot restores: by constructing them without arguments and restoring their
// properties and entries, or by value (see NativeValuePlugin).
const restorableNativeClasses = new Set(['Object', 'Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'TypeError', 'URIError', 'Map', 'Set'].map(name => globalThis[name]).concat(nativeValueClasses));

/**
 * Why a snapshot cannot hold or restore `value`, or undefined: a BigInt, which JSON cannot hold, and an instance of a
 * global class without module, which a snapshot restores by constructing it without arguments, other than the native
 * classes that a snapshot restores, such as a DOM node, an event, a Promise, a URL, a WeakMap or a WeakSet.
 */
function unrestorableValue (value) {
  if (typeof value === 'bigint') return 'a BigInt';
  if (typeof value !== 'object' || Array.isArray(value) || typeof value.__serialize__ === 'function' ||
      typeof value[Symbol.for('lively-serialize-closure')] === 'function') return;
  const klass = value.constructor;
  if (typeof klass !== 'function' || restorableNativeClasses.has(klass) || klass[Symbol.for('lively-module-meta')]) return;
  const name = klass[Symbol.for('__LivelyClassName__')] || klass.name;
  if (name && globalThis[name] === klass) return 'an instance of ' + name;
}

export class ObjectPool {
  static withDefaultPlugins (options) {
    return new this({ plugins: allPlugins, ...options });
  }

  static resolveFromSnapshotAndId (snapshotAndId, options) {
    return new this(options).resolveFromSnapshotAndId(snapshotAndId);
  }

  static fromSnapshot (snapshoted, options) {
    return new this(options).readSnapshot(snapshoted);
  }

  static withObject (obj, options) {
    const pool = new this(options);
    pool.add(obj);
    return pool;
  }

  constructor (options) {
    this.options = { checkForLeaks: false, ignoreClassNotFound: true, idPropertyName: 'id', ...options };
    this.reset();
  }

  reset () {
    this.uuidGen = string.newUUID;
    this._obj_ref_map = new Map();
    this._id_ref_map = {};

    const { options } = this;
    this.classHelper = new ClassHelper(options);
    this.expressionSerializer = new ExpressionSerializer();

    if (options.idPropertyName) this.idPropertyName = options.idPropertyName;
    if (options.uuidGen) this.uuidGen = options.uuidGen;
    if (options.reinitializeIds) this.reinitializeIds = options.reinitializeIds;
    if (options.hasOwnProperty('ignoreClassNotFound')) { this.classHelper.options.ignoreClassNotFound = options.ignoreClassNotFound; }

    const ps = this.plugins = {
      serializeObject: [],
      additionallySerialize: [],
      propertiesToSerialize: [],
      deserializeObject: [],
      additionallyDeserializeBeforeProperties: [],
      additionallyDeserializeAfterProperties: [],
      afterDeserialization: [],
      beforeDeserialization: [],
      afterSerialization: [],
      beforeSerialization: []
    };

    if (options.plugins) {
      options.plugins.forEach(p => {
        if (typeof p.serializeObject === 'function') ps.serializeObject.push(p);
        if (typeof p.additionallySerialize === 'function') ps.additionallySerialize.push(p);
        if (typeof p.propertiesToSerialize === 'function') ps.propertiesToSerialize.push(p);
        if (typeof p.deserializeObject === 'function') ps.deserializeObject.push(p);
        if (typeof p.additionallyDeserializeBeforeProperties === 'function') ps.additionallyDeserializeBeforeProperties.push(p);
        if (typeof p.additionallyDeserializeAfterProperties === 'function') ps.additionallyDeserializeAfterProperties.push(p);
        if (typeof p.beforeDeserialization === 'function') ps.beforeDeserialization.push(p);
        if (typeof p.afterDeserialization === 'function') ps.afterDeserialization.push(p);
        if (typeof p.beforeSerialization === 'function') ps.beforeSerialization.push(p);
        if (typeof p.afterSerialization === 'function') ps.afterSerialization.push(p);
      });
    }
  }

  knowsId (id) { return !!this._id_ref_map[id]; }
  refForId (id) { return this._id_ref_map[id]; }
  resolveToObj (id) { const ref = this._id_ref_map[id]; return ref ? ref.realObj : undefined; }
  ref (obj) { return this._obj_ref_map.get(obj); }

  objects () { return Array.from(this._obj_ref_map.keys()); }
  objectRefs () { return Array.from(this._obj_ref_map.values()); }

  internalAddRef (ref) {
    if (ref.realObj) { this._obj_ref_map.set(ref.realObj, ref); }
    this._id_ref_map[ref.id] = ref;
    return ref;
  }

  add (obj) {
    // adds an object to the object pool and returns a "ref" object
    // that is guaranteed to be JSON.stringifyable and that can be used as a place
    // holder in a serialized graph / list

    // primitive objects don't need to be registered
    if (isPrimitive(obj)) return undefined;

    if (Array.isArray(obj)) return obj.map(element => this.add(element));

    const idPropertyName = obj.__serialization_id_property__ || this.idPropertyName, plain = this.savesPlainly(obj);
    return this.ref(obj) ||
        this.internalAddRef(Object.assign(
          new ObjectRef(!plain && obj[idPropertyName] || this.uuidGen(),
            obj, undefined, this.idPropertyName), plain && { plain }));
  }

  /**
   * Whether the pool saves `obj` plainly: under a generated snapshot id, so that its `id` is an ordinary property, and
   * with a snapshot that keeps an own `_rev` of `obj` in the restored object (see ownRev in ObjectRef.snapshotObject).
   * That is an object that the pool adds inside an object marked lively-serialize-leniently, such as a record or a
   * model object that a frame of a saved debugger holds: a plain object, whose prototype is Object.prototype or null,
   * or another object that is not a morph and has no __serialization_id_property__. A morph keeps its id as snapshot
   * id, and an object that the pool added before keeps its snapshot, so that an object that the frame and the saved
   * world share restores as one object. Elsewhere the id property of an object (see idPropertyName) is its snapshot
   * id. The `_rev` of an object is the revision of its snapshot, which the restored object does not keep unless the
   * object is saved plainly.
   */
  savesPlainly (obj) {
    if (!this.lenientDepth) return false;
    const prototype = Object.getPrototypeOf(obj);
    return prototype === Object.prototype || prototype === null || (!obj.isMorph && !obj.__serialization_id_property__);
  }

  /**
   * Remove the objects that the pool added after its first `count` objects, and their snapshots from
   * `serializedObjMap`, as for a snapshot that failed: the snapshots that refer to them are removed with them, and a
   * snapshot written before keeps every object that it refers to.
   */
  forgetObjectsAfter (count, serializedObjMap) {
    let index = 0;
    for (const [obj, ref] of this._obj_ref_map) {
      if (index++ < count) continue;
      this._obj_ref_map.delete(obj);
      delete this._id_ref_map[ref.id];
      delete serializedObjMap[ref.id];
    }
  }

  /** Warn, once for each reason in a save, that the value at `path` is not saved. */
  warnNotSaved (path, reason) {
    const warned = this.notSavedReasons || (this.notSavedReasons = new Set());
    if (warned.has(reason)) return;
    warned.add(reason);
    console.warn(`[lively.serializer2] ${path.join('.')} is not saved (${reason}) and restores as undefined`);
  }

  snapshot (id) {
    // traverses the object graph and create serialized representation => snapshot
    let snapshot = {};
    this.plugin_beforeSerialization(snapshot, id);
    for (let i = 0, ids = Object.keys(this._id_ref_map); i < ids.length; i++) {
      const ref = this._id_ref_map[ids[i]];
      ref.snapshotObject(snapshot, this);
    }
    snapshot = this.plugin_afterSerialization(snapshot, id);
    return snapshot;
  }

  snapshotObject (obj) {
    const { id } = this.add(obj);
    const snapshot = this.snapshot(id);
    return { id, snapshot };
  }

  readSnapshot (snapshot, rootId) {
    // populates object pool with object refs read from the dead snapshot
    if (snapshot.hasOwnProperty('id')) {
      throw new Error('readSnapshot expects simple serialized object map, not id-snapshot pair!');
    }
    if (this.options.skipMigrations) {
      // just recreate the root for now;
      ObjectRef.fromSnapshot(rootId, snapshot, this, [], this.idPropertyName);
    } else {
      for (let i = 0, ids = Object.keys(snapshot); i < ids.length; i++) {
        if (!this.resolveToObj(ids[i])) { ObjectRef.fromSnapshot(ids[i], snapshot, this, [], this.idPropertyName); }
      }
    }
    return this;
  }

  resolveFromSnapshotAndId (idAndSnapshot) {
    if (!idAndSnapshot.hasOwnProperty('id')) throw new Error('idAndSnapshot does not have id');
    if (!idAndSnapshot.hasOwnProperty('snapshot')) throw new Error('idAndSnapshot does not have snapshot');
    idAndSnapshot = this.plugin_beforeDeserialization(idAndSnapshot);
    const { id, snapshot } = idAndSnapshot;
    this.readSnapshot(snapshot, id);
    this.plugin_afterDeserialization(idAndSnapshot);
    return this.resolveToObj(id);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  plugin_beforeSerialization (snapshot, rootId) {
    for (let i = 0; i < this.plugins.beforeSerialization.length; i++) {
      const p = this.plugins.beforeSerialization[i];
      p.beforeSerialization(this, snapshot, rootId);
    }
  }

  plugin_afterSerialization (snapshot, rootId) {
    for (let i = 0; i < this.plugins.afterSerialization.length; i++) {
      const p = this.plugins.afterSerialization[i];
      const result = p.afterSerialization(this, snapshot, rootId);
      if (result) snapshot = result;
    }
    return snapshot;
  }

  plugin_beforeDeserialization (idAndSnapshot) {
    for (let i = 0; i < this.plugins.beforeDeserialization.length; i++) {
      const p = this.plugins.beforeDeserialization[i];
      const result = p.beforeDeserialization(this, idAndSnapshot);
      if (result) idAndSnapshot = result;
    }
    return idAndSnapshot;
  }

  plugin_afterDeserialization (idAndSnapshot) {
    for (let i = 0; i < this.plugins.afterDeserialization.length; i++) {
      const p = this.plugins.afterDeserialization[i];
      p.afterDeserialization(this, idAndSnapshot);
    }
  }

  plugin_serializeObject (realObj, isProperty, serializedObjMap, path) {
    for (let i = 0; i < this.plugins.serializeObject.length; i++) {
      const p = this.plugins.serializeObject[i];
      const serialized = p.serializeObject(realObj, isProperty, this, serializedObjMap, path);
      if (serialized) return serialized;
    }
  }

  plugin_propertiesToSerialize (ref, snapshot, keys) {
    for (let i = 0; i < this.plugins.propertiesToSerialize.length; i++) {
      const p = this.plugins.propertiesToSerialize[i];
      const result = p.propertiesToSerialize(this, ref, snapshot, keys);
      if (result) keys = result;
    }
    return keys;
  }

  plugin_additionallySerialize (ref, snapshot, serializedObjMap, path) {
    // add more / custom stuff to snapshot or modify it somehow
    const addFn = this.plugins.additionallySerialize.length
      ? __additionally_serialize__addObjectFunction(
        ref, snapshot, serializedObjMap, this, path)
      : null;
    for (let i = 0; i < this.plugins.additionallySerialize.length; i++) {
      const p = this.plugins.additionallySerialize[i];
      p.additionallySerialize(this, ref, snapshot, addFn);
    }
  }

  plugin_deserializeObject (ref, snapshot, path) {
    for (let i = 0; i < this.plugins.deserializeObject.length; i++) {
      const p = this.plugins.deserializeObject[i];
      const newObj = p.deserializeObject(this, ref, snapshot, path);
      if (newObj) return newObj;
    }
  }

  plugin_additionallyDeserializeBeforeProperties (ref, newObj, props, snapshot, serializedObjMap, path) {
    for (let i = 0; i < this.plugins.additionallyDeserializeBeforeProperties.length; i++) {
      const p = this.plugins.additionallyDeserializeBeforeProperties[i];
      const result = p.additionallyDeserializeBeforeProperties(
        this, ref, newObj, props, snapshot, serializedObjMap, path);
      if (result) props = result;
    }
    return props;
  }

  plugin_additionallyDeserializeAfterProperties (ref, newObj, snapshot, serializedObjMap, path) {
    for (let i = 0; i < this.plugins.additionallyDeserializeAfterProperties.length; i++) {
      const p = this.plugins.additionallyDeserializeAfterProperties[i];
      p.additionallyDeserializeAfterProperties
      (this, ref, newObj, snapshot, serializedObjMap, path);
    }
  }
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// ObjectRef

function __additionally_serialize__addObjectFunction (objRef, snapshot, serializedObjMap, pool, path = []) {
  // passed into __additionally_serialize__ as a parameter to allow object to add
  // other objects to serialization

  return (key, value, verbatim = false) =>
    snapshot.props[key] = verbatim
      ? { value, verbatim }
      : {
          value: objRef.snapshotProperty(
            objRef.id, value, path.concat([key]), serializedObjMap, pool)
        };
}

export class ObjectRef {
  static fromSnapshot (id, snapshot, pool, path = [], idPropertyName) {
    const ref = new this(id, undefined, undefined, idPropertyName);
    try {
      return pool.internalAddRef(ref).recreateObjFromSnapshot(snapshot, pool, path);
    } catch (err) {
      if (pool.options.highlightBuggyMorphs) {
        let m;
        while (path.length) {
          m = Path(path).map((key, value) => {
            if (key == 'submorphs') return value.filter(m => !m.isHand && !m.isEpiMorph);
            return value;
          }).get(pool.options.rootObject);
          // filter the submorph props via epiMorph
          if (m && m.isMorph && m.world()) {
            m.show(true);
            pool.options.highlightBuggyMorphs = false;
            break;
          }
          path.pop();
        }
      }
      throw err;
    }
  }

  constructor (id, realObj, snapshot, idPropertyName = 'id') {
    this.id = id;
    this.idPropertyName = idPropertyName;
    this.realObj = realObj;
    this.snapshotVersions = [];
    this.snapshots = {};
    if (snapshot) {
      const rev = snapshot.rev || 0;
      this.snapshotVersions.push(rev);
      this.snapshots[rev] = snapshot;
    }
  }

  get isObjectRef () { return true; }

  get currentSnapshot () {
    let rev;
    if (!this.snapshotVersions.length) {
      rev = 0;
      this.snapshotVersions.push(rev);
    } else rev = arr.last(this.snapshotVersions);
    return this.snapshots[rev] ||
        (this.snapshots[rev] = { rev, props: {} });
  }

  get currentRev () {
    return this.snapshotVersions.length
      ? arr.last(this.snapshotVersions)
      : 0;
  }

  asRefForSerializedObjMap (rev = '????') {
    return { __ref__: true, id: this.id, rev };
  }

  snapshotObject (serializedObjMap, pool, path = []) {
    // serializedObjMap: maps ids to snapshots

    debugSerialization && console.log(`[serialize] ${path.join('.')}`);

    let { id, realObj, snapshots } = this;
    let rev; let ref;

    if (!realObj) {
      console.error(`Cannot marshall object ref ${id}, no real object!`);
      return { ...this.asRefForSerializedObjMap(), isMissing: true };
    }

    rev = realObj._rev || 0;
    ref = this.asRefForSerializedObjMap(rev);
    arr.pushIfNotIncluded(this.snapshotVersions, rev);

    // do we already have serialized a current version of realObj?
    if (snapshots[rev]) {
      if (!serializedObjMap[id]) { serializedObjMap[id] = snapshots[rev]; }
      return ref;
    }

    // A path this long to an object without snapshot refuses the save, also inside an object marked
    // lively-serialize-leniently.
    if (path.length > 100) {
      throw Object.assign(new Error(
        `Stopping serializer, encountered a possibly infinit loop: ${path.join('.')}`), { [refusalKey]: true });
    }

    let idType = typeof id;
    if (idType === 'number') { id = String(id); idType = 'string'; }
    if (idType !== 'string') {
      throw new Error(`Error snapshoting ${realObj}: ` +
                    `id is not a string but ${id} ` +
                    `(serialization path: ${path.join('.')})`);
    }

    // An object marked lively-serialize-leniently, such as a frame of a saved debugger, saves the functions and class
    // prototypes that their modules hold as module references, and the values that a snapshot cannot hold or restore,
    // and those whose snapshot fails, as undefined (see snapshotProperty).
    const lenient = realObj[lenientKey] === true;
    if (lenient) pool.lenientDepth = (pool.lenientDepth || 0) + 1;
    try {
      const serialized = pool.plugin_serializeObject(realObj, false, serializedObjMap, path);
      if (serialized) {
        snapshots[rev] = serializedObjMap[id] = serialized;
        return ref;
      }

      // serialize properties
      let keys = Object.getOwnPropertyNames(realObj);
      const props = {};
      const snapshot = snapshots[rev] = serializedObjMap[id] = { rev, props };
      // The _rev of an object that the pool saves plainly is a property that the restored object keeps.
      if (this.plain && Object.prototype.hasOwnProperty.call(realObj, '_rev')) snapshot.ownRev = true;
      const pluginKeys = pool.plugin_propertiesToSerialize(this, snapshot, keys);
      if (pluginKeys) keys = pluginKeys;

      // do the generic serialization, i.e. enumerate all properties and
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        let value;
        try { value = realObj[key]; } catch (error) {
          if (!pool.lenientDepth) throw error;
          pool.warnNotSaved(path.concat([key]), 'reading it throws ' + error);
          continue;
        }
        props[key] = {
          value: this.snapshotProperty(
            id, value, path.concat([key]),
            serializedObjMap, pool)
        };
      }

      // add more / custom stuff to snapshot or modify it somehow
      pool.plugin_additionallySerialize(this, snapshot, serializedObjMap, path);

      return ref;
    } finally { if (lenient) pool.lenientDepth--; }
  }

  snapshotProperty (sourceObjId, value, path, serializedObjMap, pool) {
    // returns the value to serialize, i.e. what to put into the snapshot object

    if (isPrimitive(value)) return value; // stored as is

    if (!pool.lenientDepth) return this.snapshotValue(sourceObjId, value, path, serializedObjMap, pool);
    // A function or class prototype that its module holds is saved as a reference to its module binding.
    const { expressionSerializer } = pool, objectCount = pool._obj_ref_map.size;
    let reason;
    try {
      const reference = typeof value === 'object' && expressionSerializer.prototypeReference(value);
      if (reference) return reference;
      reason = unrestorableValue(value);
      if (!reason) {
        const serialized = this.snapshotValue(sourceObjId, value, path, serializedObjMap, pool);
        return serialized === undefined && typeof value === 'function' ? expressionSerializer.moduleReference(value) : serialized;
      }
    } catch (error) {
      if (error?.[refusalKey]) throw error;
      pool.forgetObjectsAfter(objectCount, serializedObjMap);
      reason = 'its snapshot throws ' + error;
    }
    pool.warnNotSaved(path, reason);
    return undefined;
  }

  snapshotValue (sourceObjId, value, path, serializedObjMap, pool) {
    const serialized = pool.plugin_serializeObject(value, true, serializedObjMap, path);

    if (serialized) return serialized;

    if (typeof value === 'function') return undefined; // FIXME

    if (Array.isArray(value)) {
      return value.map((ea, i) =>
        this.snapshotProperty(sourceObjId, ea, path.concat(i), serializedObjMap, pool));
    }

    const objectRef = pool.add(value);
    return !objectRef || !objectRef.isObjectRef
      ? objectRef
      : objectRef.snapshotObject(serializedObjMap, pool, path);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  recreateObjFromSnapshot (serializedObjMap, pool, path) {
    // serializedObjMap: map from ids to object snapshots

    if (this.realObj) return this;

    debugDeserialization && console.log(`[deserialize] ${this.id} (via ${path.join('.')})`);

    const snapshot = serializedObjMap[this.id];
    if (!snapshot) {
      console.error('Cannot recreateObjFromSnapshot ObjectRef ' +
                  `${this.id} b/c of missing snapshot in snapshot map!`);
      return this;
    }

    let { rev } = snapshot; let newObj;
    rev = rev || 0;
    this.snapshotVersions.push(rev);
    this.snapshots[rev] = snapshot;

    newObj = pool.plugin_deserializeObject(this, snapshot, path);

    if (!newObj) newObj = {};
    if (typeof newObj._rev === 'undefined' && typeof newObj === 'object' && !snapshot.ownRev) { newObj._rev = rev || 0; }

    this.realObj = newObj;

    pool.internalAddRef(this); // for updating realObj

    if (!newObj) return this;

    let props = snapshot.props;

    const pluginProps = pool.plugin_additionallyDeserializeBeforeProperties(
      this, newObj, props, snapshot, serializedObjMap, path);
    if (pluginProps) props = pluginProps;

    if (props) {
      // deserialize generic properties
      for (const key in props) { this.recreatePropertyAndSetProperty(newObj, props, key, serializedObjMap, pool, path); }
    }

    const idPropertyName = newObj.__serialization_id_property__ || this.idPropertyName;
    const needsReinitialization = newObj[idPropertyName] === this.id;
    if (pool.reinitializeIds &&
        newObj.hasOwnProperty(idPropertyName) &&
        needsReinitialization) {
      newObj[idPropertyName] = pool.reinitializeIds(this.id, this);
    }

    pool.plugin_additionallyDeserializeAfterProperties(
      this, newObj, snapshot, serializedObjMap, path);

    return this;
  }

  recreatePropertyAndSetProperty (newObj, props, key, serializedObjMap, pool, path) {
    try {
      var { verbatim, value } = props[key] || { value: 'NON EXISTING' };
      newObj[key] = verbatim
        ? value
        : this.recreateProperty(key, value, serializedObjMap, pool, path.concat(key));
    } catch (e) {
      let objString;
      try { objString = String(newObj); } catch (e) { objString = `[some ${newObj.constructor.name}]`; }
      if (!e.__seen) {
        const printedProp = `${key} of ${objString} (${JSON.stringify(value)})`;
        console.error(`Error deserializing property ${printedProp}`);
        e.__seen = true;
      } else console.error(`Error deserializing property ${key} of ${objString}`);
      // throw e;
    }
  }

  recreateProperty (key, value, serializedObjMap, pool, path) {
    if (typeof value === 'string' && pool.expressionSerializer.isSerializedExpression(value)) { return pool.expressionSerializer.deserializeExpr(value); }

    if (isPrimitive(value)) return value;

    if (Array.isArray(value)) {
      return value.map((ea, i) =>
        this.recreateProperty(i, ea, serializedObjMap, pool, path.concat(i)));
    }

    const idPropertyName = value.__serialization_id_property__ || this.idPropertyName;
    const valueRef = pool.refForId(value[idPropertyName]) ||
                   ObjectRef.fromSnapshot(
                     value[idPropertyName], serializedObjMap,
                     pool, path, this.idPropertyName);
    return valueRef.realObj;
  }
}
