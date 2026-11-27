// Module variables, exports, imports and module-level closures; frames that hold functions and classes.
import defaultHelper, { depCount, bump, reset, Base, util, globalNames } from './dep.js';
import * as dep from './dep.js';
import { read, makeEvent } from './reader.js';

export let total = 0, status = 'idle';
let calls = 0;
const LIMIT = 3, config = { scale: 2 };
function inner (x) { const y = x * 2; debugger; return y + 1; }
function middle (x) { const r = inner(x) + inner(x + 1); calls++; return r; }
function makeAdder (base) { let hits = 0; return n => { hits++; debugger; return base + n + hits; }; }
function apply (callback, v) { debugger; return callback(v); }
function layout ({ position = util.twice(LIMIT), size = [config.scale] } = {}) { return [position, size]; }
function topLevelThis () { debugger; return this === undefined ? 'undefined' : this === globalThis ? 'global' : typeof this; }
class K { constructor (n) { this.n = n; } static make (n) { debugger; return new this(n); } }
class Tally { add (a) { debugger; this.v = a; total = total + a; calls = a; return [total, calls]; } }
// Top-level functions that refer to themselves by their name, a variable of the module.
const pingTarget = new EventTarget();
let pings = 0;
function onPing () { pings++; pingTarget.removeEventListener('ping', onPing); }
function counted () { counted.calls = (counted.calls || 0) + 1; return counted.calls; }
function selfReference () { return selfReference; }
function countdown (n) { if (n === 0) { if (countdown.stopOnce) { countdown.stopOnce = false; debugger; } return 0; } return 1 + countdown(n - 1); }
// Function expressions whose own name names them, also where a module variable has that name or holds another value.
let label = 'module label';
const describeLabel = function label () { return typeof label; };
var renamedLater = function renamedLater (n) { return n ? renamedLater(n - 1) : 'base'; };
const firstRenamedLater = renamedLater;
renamedLater = () => 'replacement';

export const scenarios = {
  // exports and imports
  exportsAfterStop: log => { total = 0; status = 'idle'; debugger; total = total + 5; status = 'busy'; return read(); },
  exportsWithoutStop: log => { total = 0; status = 'idle'; total = total + 5; status = 'done'; return read(); },
  exportUpdates: log => { total = 1; status = 'idle'; debugger; total++; total += 2; return [total, read()]; },
  importDelta: log => { const b = depCount; bump(1); debugger; return depCount - b; },
  importsAfterStop: log => { reset(); const before = depCount; bump(1); debugger; return [depCount - before, dep.depCount]; },
  importsWithoutStop: log => { reset(); bump(2); return [depCount, dep.depCount, defaultHelper(3), util.twice(4), typeof dep.bump]; },
  closureWritesExport: log => { total = 0; status = 'idle'; const set = v => { total = v; }; set(4); debugger; set(total + 1); return read(); },
  // module functions and variables
  nestedModuleCalls: log => { calls = 0; const r = middle(3); return [r, calls]; },
  methodAssignsModuleVariables: log => { total = 1; status = 'idle'; return [new Tally().add(3), read()]; },
  callsIntoPlainModule: log => { reset(); debugger; return [bump(1), new Base('x').hello(), util.twice(3), defaultHelper(1)]; },
  plainModuleBindingsNamedLikeGlobals: log => { debugger; return [globalNames(), makeEvent('x')]; },
  moduleClosure: log => { const add = makeAdder(10); return [add(1), add(2)]; },
  moduleConstantsInDefaults: log => { config.scale = 2; return [layout(), layout({ size: [1] })]; },
  plainCallReceiver: log => topLevelThis(),
  moduleObjectMutation: log => { config.scale = 2; debugger; config.scale *= 3; return config.scale; },
  // frames holding functions and classes
  localClass: log => { const C = K; debugger; return new C(2).n; },
  importedFunction: log => { const f = util.twice; debugger; return f(4); },
  importedClass: log => { const B = Base; debugger; return new B('x').hello(); },
  builtinFunction: log => { const m = Math.max; debugger; return m(1, 2); },
  staticReceiver: log => K.make(3).n,
  callbackParameter: log => apply(util.twice, 3),
  classParameter: log => apply(C => new C(1).n, K),
  boundParameter: log => apply(util.twice.bind(null), 3),
  ownClosureInFrame: log => { const f = v => { debugger; return v; }; return f(1) + f(2); },
  objectMethodInFrame: log => { const o = { k: 3, m (x) { debugger; return this.k * x; } }; return o.m(3) + o.m(4); },
  loopClosuresInFrame: log => { const fs = []; for (let i = 0; i < 2; i++) fs.push(() => i); debugger; return fs.map(f => f()); },
  // the own names of top-level functions
  selfRemovingListener: log => {
    pings = 0;
    pingTarget.addEventListener('ping', onPing);
    pingTarget.dispatchEvent(new Event('ping'));
    pingTarget.dispatchEvent(new Event('ping'));
    return pings;
  },
  functionOwnState: log => { counted.calls = 0; counted(); counted(); return [counted.calls, counted()]; },
  ownNameIdentity: log => selfReference() === selfReference,
  stateOnRecursiveFunction: log => { countdown.stopOnce = true; return [countdown(3), countdown.stopOnce]; },
  ownNameOfExpression: log => { debugger; return [describeLabel(), firstRenamedLater(2), label]; }
};
