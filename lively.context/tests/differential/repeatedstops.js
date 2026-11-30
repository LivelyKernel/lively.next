// A stopping setter that a destructuring target in the first frame of a computation assigns: Proceed continues after
// the setter, and a computation that runs past its stops, as for a conversion that cannot wait (README Limits / Stops
// that cannot wait) or where no debugger window can open, runs the setter once and completes.
class Size {
  constructor (log) { this.log = log; this._w = 0; }
  get width () { return this._w; }
  set width (v) { this.log.push('width ' + v); debugger; this._w = v; }
}
class Label {
  constructor (size) { this.size = size; }
  toString () { ({ width: this.size.width } = { width: 5 }); return 'label ' + this.size.width; }
}

export const scenarios = {
  patternInScenario: log => { const s = new Size(log); ({ width: s.width } = { width: 2 }); return s._w; },
  patternInConversion: log => `${new Label(new Size(log))}`
};
