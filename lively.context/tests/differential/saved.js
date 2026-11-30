// Functions of a module that the harness evaluates in place once after loading, with its own source, as the System
// Browser saves it (`evaluatedInPlace`). A function that uses a module function named like a global that compiled
// module code keeps out of the module recorder calls that module function. The default export and the export under
// another name of a function stop where the function stops, called by an importer. An assignment to a variable whose
// name the module exports for another variable leaves that export, which an importer reads.
import { callSavedDefault, callSavedAlias, readSavedName } from './reader.js';
function escape (s) { return 'module escape ' + s; }
function quoted (s) { return escape(s); }
function twice (n) { debugger; return n * 2; }
export default twice;
export { twice as alias };
let other = 'other', name = 'name';
export { other as name };
function setName (value) { name = value; return name; }

export const evaluatedInPlace = true;

export const scenarios = {
  globalName: log => [quoted('a b'), quoted('c')],
  importerCallsDefault: log => callSavedDefault(2),
  importerCallsAlias: log => callSavedAlias(3),
  renamedExport: log => [setName('assigned'), readSavedName()]
};
