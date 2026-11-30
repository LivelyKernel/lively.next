// Getters of debugged code that stop, or call a function that stops, read through object destructuring, destructuring
// assignment, nested patterns, object rest, object spread, the pattern of a for…of loop in a function that the debugger
// interprets, and the member of a method call.
class Selection {
  constructor (log) { this.log = log; this.items = ['a', 'b']; this.size = 2; }
  get current () { this.log.push('getter call'); debugger; return this.items[0]; }
  get computed () { this.log.push('computed call'); return this.compute(); }
  compute () { debugger; return this.items.length; }
  get range () { this.log.push('range call'); return { start: this, end: this.items.length }; }
  get handler () { this.log.push('handler call'); debugger; return () => 'handled ' + this.items.length; }
}
function stopping (log, value) { log.push('stopping ' + value); debugger; return value; }

function destructure (log) { const sel = new Selection(log); const { current } = sel; log.push('got ' + current); return current; }
function destructureCallee (log) { const sel = new Selection(log); const { computed } = sel; log.push('got ' + computed); return computed; }
function destructureAssign (log) { const sel = new Selection(log); let current; ({ current } = sel); return current; }
function destructureAssignValue (log) { const sel = new Selection(log); let current; const r = ({ current } = sel); return [r === sel, current]; }
function propertiesAroundStop (log) { const sel = new Selection(log); const { size, current, items: [first, second] } = sel; return [size, current, first, second]; }
function nestedPattern (log) { const sel = new Selection(log); const { range: { start: { current }, end } } = sel; return [current, end, log.length]; }
function nestedInArray (log) { const sel = new Selection(log); const [x, { current }] = [1, sel]; return [x, current]; }
function computedKey (log) { const sel = new Selection(log); const key = 'cur' + 'rent'; const { size, [key]: value } = sel; return [size, value]; }
function defaultStops (log) { const { a, b = stopping(log, 2), c } = { a: 1, c: 3 }; return [a, b, c]; }
function forOfPattern (log) { if (log.never) debugger; const out = []; for (const { size, current } of [new Selection(log)]) out.push(size, current); return out; }
function restPattern (log) { const o = { w: 0, get x () { log.push('getter call'); debugger; return 1; }, y: 2, z: 3 }; const { y, ...rest } = o; return [y, rest]; }
function spreadObject (log) { const o = { w: 0, get x () { log.push('getter call'); debugger; return 1; }, z: 3 }; return { a: 1, ...o, b: 2 }; }
function methodGetter (log) { const sel = new Selection(log); return sel.handler(); }
function methodGetterWithArguments (log) { const sel = new Selection(log); const r = sel.handler(log.length); return [r, log.length]; }
function memberRead (log) { const sel = new Selection(log); const current = sel.current; return current; }

export const scenarios = {
  destructure: log => destructure(log),
  destructureCallee: log => destructureCallee(log),
  destructureAssign: log => destructureAssign(log),
  destructureAssignValue: log => destructureAssignValue(log),
  propertiesAroundStop: log => propertiesAroundStop(log),
  nestedPattern: log => nestedPattern(log),
  nestedInArray: log => nestedInArray(log),
  computedKey: log => computedKey(log),
  defaultStops: log => defaultStops(log),
  forOfPattern: log => forOfPattern(log),
  restPattern: log => restPattern(log),
  spreadObject: log => spreadObject(log),
  methodGetter: log => methodGetter(log),
  methodGetterWithArguments: log => methodGetterWithArguments(log),
  memberRead: log => memberRead(log)
};
