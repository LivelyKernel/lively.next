// compactness
// types -> fabrik
// serialization, obscure references
// debugging, more usful inspector
// change system -> synchronization, serialization, debugging
// initialization order, dependencies (ex. btn => label => submoprhs needed)
// declaratively configuring objects

// propertySettings: {
//   valueStoreProperty: STRING|SYMBOL - optional, defaults to _state. This is where the
//                                  actual values of the properties will be stored by default
//   defaultGetter: FUNCTION(STRING) - default getter to be used
//   defaultSetter: FUNCTION(STRING, VALUE) - default setter to be used
// }
//
// ????????????
//   propertyDescriptorCacheKey: STRING|SYMBOL - where the result of
//                                               initializeProperties() should go
// ????????????

// properties:
// {STRING: DESCRIPTOR, ...}
// properties are merged in the proto chain
//
// descriptor: {
//   get: FUNCTION       - optional
//   set: FUNCTION       - optional
//   defaultValue: OBJECT   - optional
//   initialize: FUNCTION   - optional, function that when present should
//                            produce a value for the property. Run after object creation
//   autoSetter: BOOL       - optional, true if not specified
//   usePropertyStore: BOOL - optional, true if not specified.
//   priority: NUMBER       - optional, true if not specified.
//   before: [STRING]       - optional, list of property names that depend on
//                            the descriptor's property and that should be
//                            initialized / sorted / ... *after*
//                            it. Think of it as a constraint: "this property
//                            needs to run before that property"
//   after: [STRING]        - optional, list of property names that this property depends on
//   internal: BOOL         - optional, if specified marks property as meant for
//                            internal housekeeping. At this point this is only used
//                            documentation and debugging purposes, it won't affect
//                            how the property works
//   readOnly: BOOL         - optional, if set prevents that the property is mutated. Also
//                            prevents the serializer from storing that value state.
//   min, max: NUMBER       - optional numeric bounds, advisory by default
//   isFloat: BOOL          - optional numeric editor hint, advisory by default
//   enforceNumericConstraints: BOOL - true clamps numbers to min/max and rounds
//                                    them when isFloat is false
// }

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

import * as obj from 'lively.lang/object.js';
import { clamp } from 'lively.lang/number.js';
import { getClassHierarchy } from './util.js';

const defaultPropertiesSettingKey = 'propertySettings';
const defaultPropertiesKey = 'properties';
const defaultInstanceInitializerMethod = 'initializeProperties';
const propertiesAndSettingsCacheSym = Symbol.for('lively.classes-properties-and-settings');
const defaultPropertiesCacheSym = Symbol.for('lively.classes-default-properties');
const managedPropertyAccessorSym = Symbol.for('lively-managed-property-accessor');
const managedPropertyOriginalSym = Symbol.for('lively-managed-property-original');
const objMetaSym = Symbol.for('lively-object-meta');
const debuggerStateSym = Symbol.for('lively-debugger-state');

function withoutDebuggerInterception (fn) {
  const state = globalThis[debuggerStateSym];
  if (!state) return fn();
  state.suppressInterception = (state.suppressInterception || 0) + 1;
  try { return fn(); } finally { state.suppressInterception--; }
}

function sameSourceMeta (a, b) {
  return !!a && !!b && (a === b || typeof a.moduleSource === 'string' && a.moduleSource === b.moduleSource && a.start === b.start && a.end === b.end);
}

function sameAccessorDefinition (curr, prev) {
  return curr === prev || typeof prev === 'function' && sameSourceMeta(curr[objMetaSym], prev[objMetaSym]);
}

function inheritedAccessorOwner (accessor, owner) {
  const existing = accessor[managedPropertyAccessorSym]?.owner;
  return existing && existing !== owner && owner.prototype instanceof existing ? existing : owner;
}

const defaultPropertySettings = {
  defaultSetter: null,
  defaultGetter: null,
  valueStoreProperty: '_state'
};

function constrainNumericValue (value, descriptor) {
  if (descriptor.enforceNumericConstraints !== true || typeof value !== 'number' || Number.isNaN(value)) return value;
  let min = typeof descriptor.min === 'number' ? descriptor.min : -Infinity;
  let max = typeof descriptor.max === 'number' ? descriptor.max : Infinity;
  if (descriptor.isFloat === false) {
    value = Math.round(value);
    min = Math.ceil(min);
    max = Math.floor(max);
  }
  if (min > max) throw new RangeError('Numeric property bounds contain no allowed values');
  return clamp(value, min, max);
}

function hasManagedProperties (klass) {
  return klass.hasOwnProperty(defaultPropertiesKey);
}

export function prepareClassForManagedPropertiesAfterCreation (klass) {
  let { properties, propertySettings, accessorOwners } = propertiesAndSettingsInHierarchyOf(klass);
  klass[propertiesAndSettingsCacheSym] = {
    properties,
    order: obj.sortKeysWithBeforeAndAfterConstraints(properties),
    propertySettings,
    classHierarchy: getClassHierarchy(klass)
  };
  if (!properties || typeof properties !== 'object') {
    console.warn(`Class ${klass.name} indicates it has managed properties but its ` +
               `properties accessor (${defaultPropertiesKey}) does not return ` +
               'a valid property descriptor map');
    return;
  }
  prepareClassForProperties(klass, propertySettings, properties, accessorOwners);
}

function prepareClassForProperties (klass, propertySettings, properties, accessorOwners = {}) {
  ensurePropertyInitializer(klass);

  let {
    valueStoreProperty,
    defaultGetter,
    defaultSetter
  } = propertySettings;
  let myProto = klass.prototype;
  let keys = Object.keys(properties);

  keys.forEach(key => {
    let descriptor = properties[key];
    let owners = accessorOwners[key];

    // ... define a getter to the property for the outside world...
    let hasGetter = myProto.hasOwnProperty(key) && myProto.__lookupGetter__(key);
    if (!hasGetter || hasGetter._wasGenerated) {
      let hasUserGetter = typeof descriptor.get === 'function';
      let getter = descriptor.get ||
                (typeof defaultGetter === 'function' && function () { return defaultGetter.call(this, key); }) ||
                function () { return this[valueStoreProperty][key]; };
      if (hasUserGetter) {
        Object.defineProperty(getter, managedPropertyAccessorSym, {
          value: { owner: owners?.get || klass, key, kind: 'get' },
          configurable: true
        });
      }
      getter._wasGenerated = true;
      myProto.__defineGetter__(key, getter);
    }

    // ...define a setter if necessary
    let hasSetter = myProto.hasOwnProperty(key) && myProto.__lookupSetter__(key);
    if (!hasSetter || hasSetter._wasGenerated) {
      let descrHasSetter = descriptor.hasOwnProperty('set');
      let setterNeeded = descrHasSetter || !descriptor.readOnly;
      if (setterNeeded) {
        let hasUserSetter = typeof descriptor.set === 'function';
        let setter = descriptor.set ||
                  (typeof defaultSetter === 'function' && function (val) { defaultSetter.call(this, key, val); }) ||
                  function (val) { this[valueStoreProperty][key] = val; };
        if (hasUserSetter) {
          Object.defineProperty(setter, managedPropertyAccessorSym, {
            value: { owner: owners?.set || klass, key, kind: 'set' },
            configurable: true
          });
        }
        if (descriptor.enforceNumericConstraints === true) {
          const originalSetter = setter;
          const constrained = function (value) {
            const target = hasUserSetter ? constrained[managedPropertyOriginalSym] : originalSetter;
            return target.call(this, constrainNumericValue(value, descriptor));
          };
          if (hasUserSetter) {
            Object.defineProperty(constrained, managedPropertyOriginalSym, {
              value: originalSetter,
              writable: true,
              configurable: true
            });
          }
          setter = constrained;
        }
        setter._wasGenerated = true;
        myProto.__defineSetter__(key, setter);
      }
    }
  });
}

function ensurePropertyInitializer (klass) {
  // when we inherit from "conventional classes" those don't have an
  // initializer method. We install a stub that calls the superclass function
  // itself
  Object.defineProperty(klass.prototype, 'propertiesAndPropertySettings', {
    enumerable: false,
    configurable: true,
    writable: true,
    value: function () {
      let klass = this.constructor;
      let cached = klass[propertiesAndSettingsCacheSym];
      if (cached) {
        if (cached.classHierarchy != getClassHierarchy(klass)) {
          let { properties, propertySettings, accessorOwners } = propertiesAndSettingsInHierarchyOf(klass);
          klass[propertiesAndSettingsCacheSym] = {
            properties,
            propertySettings,
            order: obj.sortKeysWithBeforeAndAfterConstraints(properties),
            classHierarchy: getClassHierarchy(klass)
          };
          prepareClassForProperties(klass, propertySettings, properties, accessorOwners);
        } else {
          return cached;
        }
      }
      return klass[propertiesAndSettingsCacheSym] || propertiesAndSettingsInHierarchyOf(klass);
    }
  });
  Object.defineProperty(klass.prototype, 'initializeProperties', {
    enumerable: false,
    configurable: true,
    writable: true,
    value: function (values) {
      let { properties, propertySettings, order } = this.propertiesAndPropertySettings();
      prepareInstanceForProperties(this, propertySettings, properties, values, order);
      return this;
    }
  });
  Object.defineProperty(klass.prototype, 'defaultProperties', {
    configurable: true,
    get: function () {
      const superklass = klass[Symbol.for('lively-instance-superclass')];
      if (
        !klass[defaultPropertiesCacheSym] ||
      klass[defaultPropertiesCacheSym] ==
        (superklass && superklass[defaultPropertiesCacheSym])
      ) {
        const defaults = (klass[defaultPropertiesCacheSym] = {});
        const propDescriptors = this.propertiesAndPropertySettings().properties;
        for (const key in propDescriptors) {
          const descr = propDescriptors[key];
          if (descr.hasOwnProperty('defaultValue')) {
            let val = constrainNumericValue(descr.defaultValue, descr);
            if (Array.isArray(val)) val = val.slice();
            defaults[key] = val;
          }
        }
      }
      return klass[defaultPropertiesCacheSym];
    }
  });
}

function propertiesAndSettingsInHierarchyOf (klass) {
  // walks class proto chain
  let propertySettings = { ...defaultPropertySettings };
  let properties = {};
  let accessorOwners = {};
  let { allPropSettings, propOwners } = withoutDebuggerInterception(() => {
    let allPropSettings = obj.valuesInPropertyHierarchy(klass, 'propertySettings');
    let propOwners = [];
    for (let owner = klass; owner; owner = Object.getPrototypeOf(owner)) {
      if (Object.prototype.hasOwnProperty.call(owner, defaultPropertiesKey)) {
        propOwners.unshift([owner, owner[defaultPropertiesKey]]);
      }
    }
    return { allPropSettings, propOwners };
  });

  for (var i = 0; i < allPropSettings.length; i++) {
    let current = allPropSettings[i];
    current && typeof current === 'object' && Object.assign(propertySettings, current);
  }

  for (var i = 0; i < propOwners.length; i++) {
    let [owner, current] = propOwners[i];
    if (typeof current !== 'object') {
      console.error(
        `[initializeProperties] ${klass} encountered property declaration ` +
          `that is not a JS object: ${current}`);
      continue;
    }
    // "deep" merge
    for (let name in current) {
      let descr = current[name];
      let prev = properties[name];
      properties[name] = { ...prev, ...descr };
      if (descr && typeof descr === 'object') {
        if (typeof descr.get === 'function' && !(accessorOwners[name]?.get && sameAccessorDefinition(descr.get, prev?.get))) {
          (accessorOwners[name] ||= {}).get = inheritedAccessorOwner(descr.get, owner);
        }
        if (typeof descr.set === 'function' && !(accessorOwners[name]?.set && sameAccessorDefinition(descr.set, prev?.set))) {
          (accessorOwners[name] ||= {}).set = inheritedAccessorOwner(descr.set, owner);
        }
      }
    }
  }

  return { properties, propertySettings, accessorOwners };
}

function prepareInstanceForProperties (instance, propertySettings, properties, values, sortedKeys) {
  let { valueStoreProperty } = propertySettings;
  var sortedKeys = sortedKeys || obj.sortKeysWithBeforeAndAfterConstraints(properties);
  let propsNeedingInitialize = [];
  let initActions = {};

  // 1. this[valueStoreProperty] is were the actual values will be stored
  if (typeof instance[valueStoreProperty] === 'undefined') { instance[valueStoreProperty] = {}; }

  for (var i = 0; i < sortedKeys.length; i++) {
    let key = sortedKeys[i];
    let descriptor = properties[key];

    let derived = descriptor.derived; let foldable = !!descriptor.foldable;
    let defaultValue = typeof descriptor.defaultValue !== 'undefined'
      ? constrainNumericValue(descriptor.defaultValue, descriptor)
      : undefined;
    if (Array.isArray(defaultValue)) defaultValue = defaultValue.slice();
    if (!derived && !foldable) instance[valueStoreProperty][key] = defaultValue;

    let initAction;
    if (typeof descriptor.initialize !== 'undefined') {
      initAction = initActions[key] = { initialize: defaultValue };
      propsNeedingInitialize.push(key);
    } else if (derived && defaultValue !== undefined) {
      initAction = initActions[key] = { derived: defaultValue };
      propsNeedingInitialize.push(key);
    } else if (foldable && defaultValue !== undefined) {
      initAction = initActions[key] = { folded: defaultValue };
      propsNeedingInitialize.push(key);
    }

    if (values && key in values) {
      if (descriptor.readOnly) {
        console.warn(
          `Trying to initialize read-only property ${key} in ${instance}, ` +
            'skipping setting value'
        );
      } else {
        if (!initAction) {
          initAction = initActions[key] = {};
          propsNeedingInitialize.push(key);
        }
        initAction.value = values[key];
      }
    }
  }

  // 2. Run init code for properties
  // and if we have values we will initialize the properties from it. Values
  // is expected to be a JS object mapping property names to property values
  for (var i = 0; i < propsNeedingInitialize.length; i++) {
    let key = propsNeedingInitialize[i];
    let actions = initActions[key];
    let hasValue = actions.hasOwnProperty('value');

    // if we have an initialize function we call it either with the value from
    // values or with the defaultValue
    if (actions.hasOwnProperty('initialize')) {
      let value = hasValue ? actions.value : actions.initialize;
      properties[key].initialize.call(instance, value);
      if (hasValue) instance[key] = actions.value;
    }

    // if we have a derived property we will call the setter with the default
    // value or the value from values
    else if (actions.hasOwnProperty('derived')) {
      instance[key] = hasValue ? actions.value : actions.derived;
    } else if (actions.hasOwnProperty('folded')) {
      instance[key] = hasValue ? actions.value : actions.folded;
    }

    // if we only have the value from values we simply call the setter with it
    else if (hasValue) {
      instance[key] = actions.value;
    }
  }
}
