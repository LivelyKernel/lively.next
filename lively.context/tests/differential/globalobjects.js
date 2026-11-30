// Module variables and parameters named like the global objects of Lively, of Node and of the browser, in functions
// with stops and in a caller whose catch clause a stop passes.
function lively (name) { debugger; return 'lively ' + name; }
const global = { name: 'module global' };
const window = { name: 'module window' };
function livelyParameter (lively) { debugger; return lively; }
function globalParameter (global) { debugger; return global; }
function windowParameter (window) { debugger; return window; }
function stopping () { debugger; return 'stopped'; }
function catching (lively) { try { return stopping(); } catch (error) { return 'caught ' + error; } }

export const scenarios = {
  ownName: log => lively('x'),
  livelyFunction: log => { debugger; return typeof lively; },
  globalObject: log => { debugger; return global.name; },
  windowObject: log => { debugger; return window.name; },
  livelyParameter: log => livelyParameter('p'),
  globalParameter: log => globalParameter('q'),
  windowParameter: log => windowParameter('r'),
  undefinedParameterCatches: log => catching()
};
