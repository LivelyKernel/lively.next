import module from './module.js';
import { obj } from 'lively.lang';

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// Changing exports of module
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

export function scheduleModuleExportsChange (System, moduleId, nameOrValues, value, addNewExport) {
  let pendingExportChanges = System.get('@lively-env').pendingExportChanges;
  let rec = module(System, moduleId).record();
  if (rec && (nameOrValues in rec.exports || addNewExport)) {
    let pending = pendingExportChanges[moduleId] || (pendingExportChanges[moduleId] = {});
    if (obj.isString(nameOrValues)) {
      pending[nameOrValues] = value;
    } else {
      for (let name in nameOrValues) {
        pending[name] = nameOrValues[name];
      }
    }
  }
}

function clearPendingModuleExportChanges (System, moduleId) {
  let pendingExportChanges = System.get('@lively-env').pendingExportChanges;
  delete pendingExportChanges[moduleId];
}

function updateModuleExports (System, moduleId, keysAndValues) {
  let debug = System.debug;
  module(System, moduleId).updateRecord((record) => {
    let newExports = []; let existingExports = [];
    const liveNs = System.get(moduleId);
    if (!record.exports) record.exports = {};
    if (liveNs && record.exports === liveNs) {
      // Keep record.exports as a plain object separate from SystemJS 6's Module namespace
      const plain = {};
      for (const k of Object.keys(liveNs)) plain[k] = liveNs[k];
      record.exports = plain;
    }

    const notifiedImporters = new Set();
    record._notifiedImporters = notifiedImporters;
    try {
      Object.keys(keysAndValues).forEach(name => {
        let value = keysAndValues[name];
        debug && console.log('[lively.vm es6 updateModuleExports] %s export %s = %s', moduleId, name, String(value).slice(0, 30).replace(/\n/g, '') + '...');

        let isNewExport = !(name in record.exports);
        if (isNewExport) record.__lively_modules__.evalOnlyExport[name] = true;

        if (typeof record._export === 'function') {
          // Updates live SystemJS 6 namespace (load.n) directly AND notifies
          // SystemJS-linked importer setters.
          record._export(name, value);
        } else {
          record.exports[name] = value;
        }

        if (isNewExport) newExports.push(name);
        else existingExports.push(name);
      });
    } finally {
      record._notifiedImporters = null;
    }

    // If module was registered without SystemJS 6 _export (e.g. virtual module
    // created via runEval or System.set), keep System.get(moduleId) in sync with
    // both new and updated exports while keeping record.exports a plain object.
    if (typeof record._export !== 'function' && (newExports.length || existingExports.length)) {
      let m = System.get(moduleId);
      const allChanged = newExports.concat(existingExports);
      if (!m || Object.isFrozen(m)) {
        if (m && Object.isFrozen(m)) {
          console.warn('[lively.vm es6 updateModuleExports] Since module %s is frozen a new module object was installed in the system. Note that only(!) exisiting module bindings are updated. New exports that were added will only be available in already loaded modules after those are reloaded!', moduleId);
        }
        const ns = System.newModule({});
        for (const name of Object.keys(record.exports)) {
          Object.defineProperty(ns, name, {
            configurable: true,
            enumerable: true,
            get () { return record.exports[name]; },
            set () { throw new Error('exports cannot be changed from the outside'); }
          });
        }
        System.set(moduleId, ns);
      } else {
        debug && console.log('[lively.vm es6 updateModuleExports] updating exports on %s', moduleId);
        allChanged.forEach(name => {
          const desc = Object.getOwnPropertyDescriptor(m, name);
          if (desc && typeof desc.get === 'function') return;
          if (!desc || desc.configurable) {
            Object.defineProperty(m, name, {
              configurable: true,
              enumerable: true,
              get () { return record.exports[name]; },
              set () { throw new Error('exports cannot be changed from the outside'); }
            });
          } else if (desc.writable) {
            m[name] = record.exports[name];
          }
        });
      }
    }

    if (existingExports.length || newExports.length) {
      const importers = record.importers || [];
      debug && console.log('[lively.vm es6 updateModuleExports] updating %s dependents of %s', importers.length, moduleId);
      for (let i = 0, l = importers.length; i < l; i++) {
        let importerModule = importers[i];
        let importerIndex;
        if (notifiedImporters.has(importerModule.name)) continue;
        if (!importerModule.locked) {
          // via the module bindings to importer modules we refresh the values
          // bound in those modules by triggering the setters defined in the
          // records of those modules
          let found = importerModule.dependencies.some((dep, idx) => {
            importerIndex = idx;
            return dep && dep.name === record.name;
          });

          if (found) {
            if (debug) {
              let mod = module(System, importerModule.name);
              console.log(`[lively.vm es6 updateModuleExports] calling setters of ${mod.package()?.name || '<unpackaged>'}/${mod.pathInPackage()}`);
            }

            // We could run the entire module again with
            //   importerModule.execute();
            // but this has too many unwanted side effects, so just run the
            // setters:
            const setter = importerModule.setters && importerModule.setters[importerIndex];
            if (typeof setter !== 'function') continue;
            module(System, importerModule.name).evaluationStart();
            try {
              setter(record.exports);
            } finally {
              module(System, importerModule.name).evaluationEnd();
            }
          }
        }
      }
    }
  });
}

export function runScheduledExportChanges (System, moduleId) {
  let pendingExportChanges = System.get('@lively-env').pendingExportChanges;
  let keysAndValues = pendingExportChanges[moduleId];
  if (!keysAndValues) return;
  clearPendingModuleExportChanges(System, moduleId);
  updateModuleExports(System, moduleId, keysAndValues);
}
