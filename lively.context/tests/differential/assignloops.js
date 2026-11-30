// Member assignments whose right side stops in a callee, in loops with two stops, so that the frame suspends again
// after it resumed: computed keys in indexed, while and for…in loops, a compound operator, an object that each
// iteration names with `=`, `+=` and `??=`, a linked list that a loop walks, an update whose getter stops, right sides
// that assign the key or the object before their stop, and a native caller's further call that runs past both stops
// while their window is open (fillTwiceNative and sumRowsTwiceNative, which leave out the result of the first call,
// which stops, and log nothing, as the calls interleave).
import { each } from './dep.js';

class Grid {
  constructor (log) { this.log = log; this.cells = []; this.byKey = {}; this.totals = [0, 0, 0]; }
  fill (values) { for (let i = 0; i < values.length; i++) this.cells[i] = this.render(values[i]); return this.cells; }
  fillWhile (values) { let i = 0; while (i < values.length) { this.cells[i] = this.render(values[i]); i++; } return this.cells; }
  fillKeys (src) { for (const k in src) this.byKey[k] = this.render(src[k]); return this.byKey; }
  addAll (values) { for (let i = 0; i < values.length; i++) this.totals[i] += this.count(values[i]); return this.totals; }
  fillRows (rows) { for (let i = 0; i < rows.length; i++) { const row = rows[i]; row[0] = this.render(i + 1); } return rows; }
  sumRows (rows) { for (let i = 0; i < rows.length; i++) { const row = rows[i]; row.total += this.count(row.v); } return rows; }
  labelRows (rows) { for (let i = 0; i < rows.length; i++) { const row = rows[i]; row.label ??= this.render(row.v); } return rows; }
  sumList (head) { for (let node = head; node; node = node.next) node.sum += this.count(node.v); return head; }
  bumpCells (cells) { for (let i = 0; i < cells.length; i++) { const cell = cells[i]; cell.value++; } return cells.map(cell => cell._v); }
  renameKey () { const o = {}; let k = 'a'; o[k] = (k = 'b', this.render(2)); return [o, k]; }
  fillCounting (n) { const out = []; let i = 0; while (i < n) out[i] = this.render(i++ + 1); return out; }
  replaceObject () { let o = { tag: 1 }; const first = o; o['v'] = (o = { tag: 2 }, this.render(2)); return [first, o]; }
  render (v) { this.log.push('render ' + v); if (v >= 2) debugger; return '<' + v + '>'; }
  count (v) { this.log.push('count ' + v); if (v >= 2) debugger; return v * 10; }
}
/** A cell whose getter stops for values from 2 on. */
class Cell {
  constructor (v) { this._v = v; }
  get value () { if (this._v >= 2) debugger; return this._v; }
  set value (v) { this._v = v; }
}
const rows = () => [{ v: 1, total: 1 }, { v: 2, total: 2 }, { v: 3, total: 3 }];

export const scenarios = {
  indexedLoop: log => new Grid(log).fill([1, 2, 3]),
  whileLoop: log => new Grid(log).fillWhile([1, 2, 3]),
  forInLoop: log => new Grid(log).fillKeys({ a: 1, b: 2, c: 3 }),
  compoundInLoop: log => new Grid(log).addAll([1, 2, 3]),
  objectPerIteration: log => new Grid(log).fillRows([[0], [0, 0], [0, 0, 0]]),
  compoundObjectPerIteration: log => new Grid(log).sumRows(rows()),
  nullishObjectPerIteration: log => new Grid(log).labelRows([{ v: 1 }, { v: 2 }, { v: 3, label: 'x' }, { v: 4 }]),
  compoundLinkedList: log => new Grid(log).sumList({ v: 1, sum: 1, next: { v: 2, sum: 2, next: { v: 3, sum: 3, next: null } } }),
  updateStoppingGetter: log => new Grid(log).bumpCells([1, 2, 3].map(v => new Cell(v))),
  keyAssignedInValue: log => new Grid(log).renameKey(),
  keyUpdatedInValue: log => new Grid(log).fillCounting(3),
  objectAssignedInValue: log => new Grid(log).replaceObject(),
  fillTwiceNative: log => each([1, 2], () => new Grid([]).fill([1, 2, 3])).slice(1),
  sumRowsTwiceNative: log => each([1, 2], () => new Grid([]).sumRows(rows())).slice(1)
};
