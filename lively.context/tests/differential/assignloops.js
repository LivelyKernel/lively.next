// Member assignments with computed keys whose right side stops in a callee, in loops with two stops, so that the
// frame suspends again after it resumed: indexed, while and for…in loops, a compound operator, an object that each
// iteration names, and a native caller's further call that runs past both stops while their window is open
// (fillTwiceNative, which leaves out the result of the first call, which stops, and logs nothing, as the calls interleave).
import { each } from './dep.js';

class Grid {
  constructor (log) { this.log = log; this.cells = []; this.byKey = {}; this.totals = [0, 0, 0]; }
  fill (values) { for (let i = 0; i < values.length; i++) this.cells[i] = this.render(values[i]); return this.cells; }
  fillWhile (values) { let i = 0; while (i < values.length) { this.cells[i] = this.render(values[i]); i++; } return this.cells; }
  fillKeys (src) { for (const k in src) this.byKey[k] = this.render(src[k]); return this.byKey; }
  addAll (values) { for (let i = 0; i < values.length; i++) this.totals[i] += this.count(values[i]); return this.totals; }
  fillRows (rows) { for (let i = 0; i < rows.length; i++) { const row = rows[i]; row[0] = this.render(i + 1); } return rows; }
  render (v) { this.log.push('render ' + v); if (v >= 2) debugger; return '<' + v + '>'; }
  count (v) { this.log.push('count ' + v); if (v >= 2) debugger; return v * 10; }
}

export const scenarios = {
  indexedLoop: log => new Grid(log).fill([1, 2, 3]),
  whileLoop: log => new Grid(log).fillWhile([1, 2, 3]),
  forInLoop: log => new Grid(log).fillKeys({ a: 1, b: 2, c: 3 }),
  compoundInLoop: log => new Grid(log).addAll([1, 2, 3]),
  objectPerIteration: log => new Grid(log).fillRows([[0], [0, 0], [0, 0, 0]]),
  fillTwiceNative: log => each([1, 2], () => new Grid([]).fill([1, 2, 3])).slice(1)
};
