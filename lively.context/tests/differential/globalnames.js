// Module variables and an import named like globals that compiled module code keeps out of the module recorder.
import { unescape } from './dep.js';
function escape (s) { return '<' + s + '>'; }
let closed = false;
function fetch (url) { return 'cached ' + url; }
function alert (message) { return 'alerted ' + message; }
function self () { return 'me'; }
const performance = { mark: () => 'my mark' };
function helpers () { return [escape('a b'), fetch('x'), alert('hi'), self(), performance.mark(), unescape('%41')]; }
function close () { closed = true; return [closed, typeof globalThis.closed]; }

export const scenarios = {
  escapeHelper: log => { debugger; return escape('a b'); },
  closedFlag: log => { debugger; closed = true; const result = [closed, typeof globalThis.closed]; closed = false; return result; },
  fetchWrapper: log => { debugger; const result = fetch('x'); return typeof result === 'string' ? result : 'not the module function'; },
  alertHelper: log => { debugger; try { return alert('hi'); } catch (error) { return error.name; } },
  performanceObject: log => { debugger; try { return performance.mark(); } catch (error) { return error.name; } },
  importedName: log => { debugger; return unescape('%41'); },
  moduleFunctions: log => { debugger; const result = [helpers(), close()]; closed = false; return result; }
};
