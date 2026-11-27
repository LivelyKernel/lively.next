// The own names of functions of an intercepted module: recursion, reassigned variables, methods named like module
// functions and state kept on functions.
import { bump } from './dep.js';

let wrapped = 0;
function tracked (n) { return n <= 0 ? 'done' : tracked(n - 1); }
const original = tracked;
// The module variable holds a wrapper: natively, the recursion goes through the wrapper.
tracked = function (n) { wrapped++; return original(n); };

const expressionNamed = function inner (n) { return n <= 0 ? [typeof inner, inner === expressionNamed] : inner(n - 1); };
var sameName = function sameName (n) { return n ? sameName(n - 1) : 'base'; };
const replaced = sameName;
sameName = () => 'replacement';

function render () { return 'module render'; }
class View {
  render () { return 'method ' + render(); }
  update () { return typeof update; }
  static create () { return typeof create; }
}
const obj = { render () { return 'obj ' + render(); }, compute () { return typeof compute; } };

export function memo (x) { memo.cache ||= {}; return memo.cache[x] ??= x * 2; }
export default function defaultNamed (n) { return n ? defaultNamed(n - 1) : typeof defaultNamed; }
function shadowed () { const shadowed = 'local'; return shadowed; }
function callsSelfLater () { return () => callsSelfLater; }
function hoisted () { return typeof hoisted; }

export const scenarios = {
  recursionThroughWrapper: log => { wrapped = 0; debugger; const r = tracked(3); return [r, wrapped]; },
  namedFunctionExpression: log => { debugger; return expressionNamed(2); },
  varNamedLikeExpression: log => { debugger; return replaced(2); },
  methodNamedLikeModuleFunction: log => { debugger; return [new View().render(), obj.render()]; },
  methodOwnName: log => { debugger; return [new View().update(), View.create(), obj.compute()]; },
  memoState: log => { debugger; memo(2); memo(2); return [memo.cache, memo(3)]; },
  defaultExport: log => { debugger; return defaultNamed(2); },
  shadowedOwnName: log => { debugger; return shadowed(); },
  closureOfOwnName: log => { debugger; return callsSelfLater()() === callsSelfLater; },
  hoistedOwnName: log => { debugger; return hoisted(); },
  importedCall: log => { debugger; return typeof bump(0); }
};
