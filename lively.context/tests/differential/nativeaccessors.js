// Getters and setters of debugged code that uninstrumented code reads or assigns while debugged code runs, where an
// assignment of debugged code runs an uninstrumented setter: lively.bindings updates the attribute connections of a
// source property in a forEach callback and signal() in a for loop, a list reads the labels of its items in a map
// callback or in a for loop, a morph's onChange reads its caption, and the setter that lively.bindings installs on a
// connected instance of a debugged class calls the setter of the class. In a callback of an Array method and behind the
// setter of lively.bindings the accessor is the call of a native caller (Native callers in the README); otherwise, in
// rewritten code, it stays in the computation (UNWOUND_ACCESSOR in known.js). So does the getter of a class behind the
// getter that lively.bindings installs on a connected instance, or behind an own accessor that forwards to it, which
// debugged code reads, also in a template literal, a destructuring or a loop; where the setter of lively.bindings reads
// it for the old value of an assignment of debugged code, it is the call of a native caller
// (connectedGetterStopsForAssignment), but not where a setter of debugged code with that key reads it
// (connectedGetterReadBySetterOfSameKey).
import { connect } from 'lively.bindings';
import { NativeSource, NativeSignaler, NativeList, ReadingMorph, forwardAccessor } from './dep.js';

class Zoom {
  constructor (log) { this.log = log; this._level = 1; }
  get level () { return this._level; }
  set level (v) { this.log.push('zoom ' + v); if (v > 1) debugger; this._level = v; this.log.push('zoomed ' + v); }
}
class Peek {
  constructor (log) { this.log = log; this._level = 0; }
  get level () { this.log.push('peek'); debugger; return this._level; }
  set level (v) { this._level = v; this.log.push('level ' + v); }
}
class Strict {
  constructor (log) { this.log = log; this._level = 1; }
  get level () { return this._level; }
  set level (v) { this.log.push('strict ' + v); if (v > 1) throw new RangeError('too big ' + v); this._level = v; }
}
class Item {
  constructor (log, name) { this.log = log; this.name = name; }
  get label () {
    this.log.push('label ' + this.name);
    if (this.name === 'b') debugger;
    if (this.name === 'bad') throw new TypeError('no label for ' + this.name);
    return this.name;
  }
}
class Meter {
  constructor (log) { this.log = log; this._level = 1; }
  get level () { return this._level; }
  set level (v) { this.log.push('meter ' + v); if (v > 5) throw new RangeError('meter too high ' + v); if (v > 1) debugger; this._level = v; }
}
class Thermo {
  constructor (log, t) { this.log = log; this._t = t; }
  get temp () { this.log.push('read ' + this._t); if (this._t > 20) debugger; return this._t; }
  set temp (v) { this.log.push('set ' + v); this._t = v; }
}
class Tank {
  static get properties () {
    return { level: { get () { this.log.push('level read'); debugger; return this._level; }, set (v) { this.log.push('level ' + v); this._level = v; } } };
  }
  constructor (log) { this.log = log; this._level = 3; }
}
class Relay {
  constructor (log, source) { this.log = log; this.source = source; }
  set temp (v) { this.log.push('relay ' + v); this.copied = this.source.temp + v; }
}
const observer = log => ({ seen: v => log.push('seen ' + v) });
class Captioned extends ReadingMorph {
  get caption () { if (this.props.extent > 1) throw new RangeError('caption ' + this.props.extent); return 'c'; }
}

export const scenarios = {
  connectionToStoppingSetter: log => { const s = new NativeSource(log), z = new Zoom(log); connect(s, 'value', z, 'level'); s.value = 2; return s.value; },
  connectionToStoppingGetter: log => { const s = new NativeSource(log), p = new Peek(log); connect(s, 'value', p, 'level'); s.value = 2; return p._level; },
  connectionToThrowingSetter: log => { const s = new NativeSource(log), z = new Strict(log); connect(s, 'value', z, 'level'); s.value = 2; return z._level; },
  listMapsStoppingGetter: log => { const l = new NativeList(log); l.items = [new Item(log, 'a'), new Item(log, 'b')]; return l.count; },
  listMapsThrowingGetter: log => { const l = new NativeList(log); l.items = [new Item(log, 'a'), new Item(log, 'bad')]; return l.count; },
  signalToStoppingSetter: log => { const s = new NativeSignaler(log), z = new Zoom(log); connect(s, 'changed', z, 'level'); s.value = 2; return s.value; },
  signalToThrowingSetter: log => { const s = new NativeSignaler(log), z = new Strict(log); connect(s, 'changed', z, 'level'); s.value = 2; return z._level; },
  listLoopReadsStoppingGetter: log => { const l = new NativeList(log); l.itemsLoop = [new Item(log, 'a'), new Item(log, 'b')]; return l.count; },
  hookReadsThrowingGetter: log => { const m = new Captioned(log, 'c'); m.extent = 2; return m.extent; },
  connectionFromStoppingSetter: log => { const m = new Meter(log); connect(m, 'level', { onLevel: v => log.push('seen ' + v) }, 'onLevel'); m.level = 2; return 'assigned'; },
  connectionFromThrowingSetter: log => {
    const m = new Meter(log);
    connect(m, 'level', { onLevel: v => log.push('seen ' + v) }, 'onLevel');
    try { m.level = 9; } catch (err) { log.push('caught ' + err.name + ': ' + err.message); }
    return m._level;
  },
  connectedGetterRead: log => { const t = new Thermo(log, 21); connect(t, 'temp', observer(log), 'seen'); const x = t.temp; return x + 1; },
  connectedGetterInTemplate: log => { const t = new Thermo(log, 21); connect(t, 'temp', observer(log), 'seen'); return `t=${t.temp}`; },
  connectedGetterDestructured: log => { const t = new Thermo(log, 21); connect(t, 'temp', observer(log), 'seen'); const { temp } = t; return temp * 2; },
  connectedGetterAfterAssignments: log => {
    const t = new Thermo(log, 19);
    connect(t, 'temp', observer(log), 'seen');
    let sum = 0;
    for (let i = 0; i < 3; i++) { t.temp = 19 + i; sum += t.temp; }
    return sum;
  },
  connectedManagedGetter: log => { const k = new Tank(log); connect(k, 'level', observer(log), 'seen'); return k.level * 2; },
  forwardedGetterRead: log => { const t = forwardAccessor(new Thermo(log, 21), 'temp'); return t.temp + 1; },
  connectedGetterStopsForAssignment: log => { const t = new Thermo(log, 21); connect(t, 'temp', observer(log), 'seen'); t.temp = 25; return t._t; },
  connectedGetterReadBySetterOfSameKey: log => {
    const t = new Thermo(log, 21);
    connect(t, 'temp', observer(log), 'seen');
    const r = new Relay(log, t);
    r.temp = 1;
    return r.copied;
  }
};
