// Functions that the top-level variables of a module hold: arrow functions and function expressions, also named,
// async and generator ones and one used as a constructor, several in one declaration, an anonymous default arrow
// function that a module without interception calls, an object-literal method and a variable that a function of the
// module assigns. The module toggle records the functions of the variables that only their declaration assigns.
import { callDefaultArrow } from './reader.js';

let count = 0;
const increment = (n = 1) => { count += n; return count; };
const makeCounter = start => { let n = start; return () => ++n; };
const sum = function () { let total = 0; for (let i = 0; i < arguments.length; i++) total += arguments[i]; return total; };
const factorial = function fact (n) { if (n === 3) debugger; return n <= 1 ? 1 : n * fact(n - 1); };
const later = async x => { await null; return x * 2; };
const range = function* (n) { for (let i = 0; i < n; i++) yield i; };
const Point = function (x) { this.x = x; };
Point.prototype.norm = function () { return Math.abs(this.x); };
const topThis = () => this === undefined ? 'undefined' : typeof this;
const double = x => x * 2, quadruple = x => { debugger; return double(double(x)); };
const collect = (first = 1, ...rest) => [first, rest.length];
const squares = list => list.map(x => x * x);
const memoized = x => memoized.cache[x] ??= x * 3;
memoized.cache = {};
let handler = x => 'first ' + x;
function setHandler (h) { handler = h; }
const api = { load (x) { debugger; return 'loaded ' + x; } };
export default x => { debugger; return x + 100; };

export const scenarios = {
  moduleState: log => { count = 0; increment(); return [increment(2), count]; },
  closureOfArrow: log => { const next = makeCounter(5); return [next(), next()]; },
  argumentsOfExpression: log => sum(1, 2, 3),
  namedExpressionRecursion: log => factorial(5),
  asyncArrow: async log => [await later(2), await later(3)],
  generatorExpression: log => [...range(3)],
  expressionConstructor: log => { const p = new Point(-3); return [p.norm(), p instanceof Point, p.x]; },
  thisOfTopLevelArrow: log => topThis(),
  arrowCallsArrow: log => quadruple(3),
  defaultAndRestParameters: log => [collect(undefined, 2, 3), collect.length],
  callbackOfBuiltin: log => squares([1, 2, 3]),
  stateOnFunction: log => { memoized.cache = {}; return [memoized(2), memoized(2), Object.keys(memoized.cache)]; },
  reassignedVariable: log => {
    const first = handler(1);
    setHandler(x => 'second ' + x);
    const second = handler(2);
    setHandler(x => 'first ' + x);
    return [first, second];
  },
  objectMethod: log => api.load(1),
  importerCallsDefaultArrow: log => callDefaultArrow(2)
};
