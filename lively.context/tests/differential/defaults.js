// Functions that a module without interception calls through the exports of this module: its anonymous default
// export and a function that it exports under another name than its variable.
import { callDefault, callDouble, exportedDouble } from './reader.js';

export default function (n) { const tenfold = n * 10; debugger; return tenfold + 1; }
function twice (n) { debugger; return n * 2; }
export { twice as double };

export const scenarios = {
  importerCallsDefault: log => callDefault(2),
  importerCallsRenamed: log => callDouble(3),
  renamedExportIsModuleFunction: log => exportedDouble() === twice
};
