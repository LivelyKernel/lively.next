'format esm';
/* global Map, System */
// extensions to native JS objects to support serialization

// Symbol
Object.defineProperty(Symbol.prototype, '__serialize__', {
  configurable: true,
  value: (() => {
    const knownSymbols = (() =>
      Object.getOwnPropertyNames(Symbol)
        .filter(ea => typeof Symbol[ea] === 'symbol')
        .reduce((map, ea) => map.set(Symbol[ea], 'Symbol.' + ea), new Map()))();
    const symMatcher = /^Symbol\((.*)\)$/;

    return function () {
      // turns a symbol into a __expr__ object.
      let sym = typeof this[Symbol.toPrimitive] === 'function'
        ? this[Symbol.toPrimitive]()
        : this;
      let symKey = Symbol.keyFor(sym);
      if (symKey) return { __expr__: `Symbol.for("${symKey}")` };
      if (knownSymbols.get(sym)) return { __expr__: knownSymbols.get(sym) };
      let match = String(sym).match(symMatcher);
      return { __expr__: match ? `Symbol("${match[1]}")` : 'Symbol()' };
    };
  })()
});

const hasSystem = typeof System !== 'undefined';

// System
hasSystem && Object.defineProperty(System, '__serialize__', {
  configurable: true,
  value: () => ({ __expr__: 'System' })
});

// window/global
hasSystem && Object.defineProperty(System.global, '__serialize__', {
  configurable: true,
  value: () => ({ __expr__: 'System.global' })
});

function serializeCollectionOwnProperties (realObj, ref, snapshot, snapshots, pool, path) {
  let keys = Object.getOwnPropertyNames(realObj);
  if (ref.plain && Object.prototype.hasOwnProperty.call(realObj, '_rev')) snapshot.ownRev = true;
  const pluginKeys = pool.plugin_propertiesToSerialize(ref, snapshot, keys);
  if (pluginKeys) keys = pluginKeys;
  if (!keys.length) return;
  const props = snapshot.props || (snapshot.props = {});
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    let value;
    try { value = realObj[key]; } catch (error) {
      if (!pool.lenientDepth) throw error;
      pool.warnNotSaved(path.concat([key]), 'reading it throws ' + error);
      continue;
    }
    props[key] = {
      value: ref.snapshotProperty(ref.id, value, path.concat([key]), snapshots, pool)
    };
  }
}

// Map
Object.defineProperty(Map.prototype, '__serialize__', {
  configurable: true,
  value: function (pool, snapshots, path, isProperty = true) {
    // ensure ObjectRef and snapshot object for map
    let ref = pool.add(this);
    let rev = ref.currentRev;
    if (snapshots[ref.id]) {
      return isProperty ? ref.asRefForSerializedObjMap(rev) : snapshots[ref.id];
    }
    let snapshot = ref.currentSnapshot;
    let entries = snapshot.entries = [];
    let i = 0;
    snapshots[ref.id] = snapshot;
    // store class info
    pool.classHelper.addClassInfo(ref, this, snapshot);
    for (let [key, value] of Map.prototype.entries.call(this)) {
      i++;
      // serialize all entries into snapshot.entries
      let serializedKey = ref.snapshotProperty(
        ref.id, key, path.concat('key', String(i)), snapshots, pool);
      let serializedValue = ref.snapshotProperty(
        ref.id, value, path.concat('value', String(i)), snapshots, pool);
      entries.push(serializedKey, serializedValue);
    }
    serializeCollectionOwnProperties(this, ref, snapshot, snapshots, pool, path);
    return isProperty ? ref.asRefForSerializedObjMap(rev) : snapshot;
  }
});
Object.defineProperty(Map.prototype, '__deserialize__', {
  configurable: true,
  value: function (snapshot, ref, serializedObjMap, pool, path) {
    // deserialize entries from snapshot.entries
    let { entries } = snapshot;
    if (!entries) return;
    for (let i = 0; i < entries.length; i = i + 2) {
      let key = entries[i]; let value = entries[i + 1];
      let deserializedKey = ref.recreateProperty(
        'key.' + i, key, serializedObjMap, pool, path.concat('key', i));
      let deserializedValue = ref.recreateProperty(
        'value.' + i, value, serializedObjMap, pool, path.concat('value', i));
      Map.prototype.set.call(this, deserializedKey, deserializedValue);
    }
  }
});

// Set
Object.defineProperty(Set.prototype, '__serialize__', {
  configurable: true,
  value: function (pool, snapshots, path, isProperty = true) {
    // ensure ObjectRef and snapshot object for set
    let ref = pool.add(this);
    let rev = ref.currentRev;
    if (snapshots[ref.id]) {
      return isProperty ? ref.asRefForSerializedObjMap(rev) : snapshots[ref.id];
    }
    let snapshot = ref.currentSnapshot;
    let entries = snapshot.entries = [];
    let i = 0;
    snapshots[ref.id] = snapshot;
    // store class info
    pool.classHelper.addClassInfo(ref, this, snapshot);
    for (let entry of Set.prototype.values.call(this)) {
      i++;
      // serialize all entries into snapshot.entries
      let serializedEntry = ref.snapshotProperty(
        ref.id, entry, path.concat('entry', String(i)), snapshots, pool);
      entries.push(serializedEntry);
    }
    serializeCollectionOwnProperties(this, ref, snapshot, snapshots, pool, path);
    return isProperty ? ref.asRefForSerializedObjMap(rev) : snapshot;
  }
});
Object.defineProperty(Set.prototype, '__deserialize__', {
  configurable: true,
  value: function (snapshot, ref, serializedObjMap, pool, path) {
    // deserialize entries from snapshot.entries
    let { entries } = snapshot;
    if (!entries) return;
    for (let i = 0; i < entries.length; i++) {
      let deserializedEntry = ref.recreateProperty(
        'entry.' + i, entries[i], serializedObjMap, pool, path.concat('key', i));
      Set.prototype.add.call(this, deserializedEntry);
    }
  }
});

if (hasSystem) {
  const originalDefineProperties = Object.defineProperties;

  // Global flag to toggle behavior
  System.SUPPRESS_DEFINE_ERRORS = false;

  // Override
  Object.defineProperties = function (obj, props) {
    if (System.SUPPRESS_DEFINE_ERRORS) {
      try {
        return originalDefineProperties(obj, props);
      } catch (err) {
        if (!err.message.includes('Cannot redefine property')) throw err;
        return obj; // or a fallback behavior
      }
    } else {
      return originalDefineProperties(obj, props);
    }
  };
}