// Functions of top-level variables that a workspace doit replaces after evaluations of the module's source in place:
// the harness evaluates every copy of the module once with `throwingEdit` appended, whose top-level code then throws,
// and once with its own source, and then evaluates `doit` in it before its toggle. The module toggle leaves the
// replaced variables with the functions of the doit and records the arrow function that the doit leaves. A function
// that uses a module function named like a global that compiled module code keeps out of the module recorder calls
// that module function.
export let arrow = x => 'module arrow ' + x;
let expression = function (x) { return 'module expression ' + x; };
const kept = x => { debugger; return 'kept ' + x; };
function escape (s) { return 'module escape ' + s; }
function quoted (s) { return escape(s); }

export const throwingEdit = 'notDefinedAnywhere();';
export const doit = "arrow = x => 'workspace arrow ' + x; expression = function (x) { return 'workspace expression ' + x; };";

export const scenarios = {
  replacedArrow: log => arrow(1),
  replacedExpression: log => expression(2),
  keptArrow: log => kept(3),
  globalName: log => [quoted('a b'), quoted('c')]
};
