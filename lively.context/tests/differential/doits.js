// Functions of top-level declarations that a workspace doit replaces after the module loaded (`doit`, which the
// harness evaluates in every copy of the module before its toggle): the arrow function of an exported variable, the
// function expression of a variable, an exported and a module-local function declaration, beside an arrow function
// and a function declaration that the doit leaves. The module toggle leaves the replaced variables with the
// functions of the doit. A function that uses a module function named like a global that compiled module code keeps
// out of the module recorder is first called by a workspace doit in the module after the toggle.
export let arrow = x => 'module arrow ' + x;
let expression = function (x) { return 'module expression ' + x; };
export function exported (x) { return 'module exported ' + x; }
function local (x) { return 'module local ' + x; }
const kept = x => { debugger; return 'kept ' + x; };
function plain (x) { debugger; return 'plain ' + x; }
function escape (s) { return 'module escape ' + s; }
function quoted (s) { return escape(s); }

export const doit = "arrow = x => 'workspace arrow ' + x; expression = function (x) { return 'workspace expression ' + x; };" +
  " exported = x => 'workspace exported ' + x; local = function (x) { return 'workspace local ' + x; };";

export const scenarios = {
  replacedArrow: log => arrow(1),
  replacedExpression: log => expression(2),
  replacedDeclarations: log => [exported(3), local(4)],
  keptArrow: log => kept(5),
  keptDeclaration: log => plain(6),
  globalNameInDoit: log => globalThis.lvDiff.doit("[quoted('a b'), quoted('c')]")
};
