// Debugged hooks that the property setters and getters of an uninstrumented morph class call (NativeMorph in dep.js),
// as the property setters of lively.morphic call onChange and the onSubmorphChange of the owners through informMorph
// inside a try/catch: each hook is the call of a native caller. A setter of debugged code that debugged code assigns
// (Gauge) stays in the computation, and so does, in rewritten code, a getter of debugged code that an uninstrumented
// getter reads (getterReadsStoppingGetter). A native caller that calls a function again, which reaches the same stop
// while the debugger window of that stop is open, receives the result of the call (rendererReadsStoppingGetter,
// nativeCallbackReachesStop); the scenarios leave out the result of the first call, which stops. A call that started
// before that window opened stops there too: a hook whose assignment calls it again before its own stop, an owner's
// hook that adjusts a sibling, and a recursion through native code.
import { NativeMorph, renderFrames, each } from './dep.js';

class Box extends NativeMorph {
  onChange (change) {
    super.onChange(change);
    this.log.push('box change ' + change.value);
    if (change.value > 1) debugger;
    this.log.push('box relayout ' + change.value);
  }
}
class Panel extends NativeMorph {
  onSubmorphChange (change, morph) {
    this.log.push('panel sees ' + morph.name + ' ' + change.value);
    if (change.value > 1) debugger;
    this.log.push('panel relayout');
  }
  labelText () { this.log.push('labelText'); debugger; return 'panel'; }
  onResize (width) { this.log.push('panel resize ' + width); debugger; this.log.push('panel resized ' + width); }
  get caption () { this.log.push('caption'); debugger; return 'panel'; }
  onItem (item) { this.log.push('item ' + item); if (item > 1) debugger; this.log.push('item done ' + item); }
}
class Strict extends NativeMorph {
  onChange (change) {
    this.log.push('strict change ' + change.value);
    if (change.value > 1) throw new RangeError('too big ' + change.value);
    this.log.push('strict ok');
  }
}
class Gauge extends NativeMorph {
  onChange (change) { this.log.push('gauge change ' + change.value); }
  get level () { return this.props.level; }
  set level (value) { this.log.push('level ' + value); debugger; this.props.level = value; this.extent = value; }
}

class Snapper extends NativeMorph {
  onChange (change) {
    this.log.push('snap ' + change.value);
    if (change.value % 10) this.extent = Math.round(change.value / 10) * 10;
    debugger;
    this.log.push('snapped ' + change.value);
  }
}
class Row extends NativeMorph {
  onSubmorphChange (change, morph) {
    this.log.push('row sees ' + morph.name + ' ' + change.value);
    if (morph.name === 'a') this.b.extent = change.value + 1;
    debugger;
    this.log.push('row aligned ' + morph.name);
  }
}
function walk (log, node) {
  log.push('enter ' + node.name);
  each(node.children, walk.bind(null, log));
  debugger;
  log.push('leave ' + node.name);
  return node.name;
}

class Swatch extends NativeMorph {
  get fill () { this.log.push('fill ' + this.name); debugger; return 'green'; }
}
function tick (log, count) { log.push('tick ' + count); debugger; return count * 2; }

/** Assigns the extent of a morph whose onChange throws, in a function that the module toggle intercepts. */
function growStrict (log) { const s = new Strict(log, 's'); s.extent = 2; log.push('after ' + s.extent); return s.extent; }
function growStrictAfterStop (log) { const s = new Strict(log, 's'); debugger; s.extent = 2; log.push('after ' + s.extent); return s.extent; }

export const scenarios = {
  setterCallsStoppingHook: log => { const b = new Box(log, 'box'); b.extent = 2; log.push('grown ' + b.extent); return b.extent; },
  setterCallsStoppingOwnerHook: log => {
    const p = new Panel(log, 'panel'), m = p.addMorph(new NativeMorph(log, 'plain'));
    m.extent = 3;
    return m.extent;
  },
  setterCallsStoppingHookAfterStop: log => { const b = new Box(log, 'box'); debugger; b.extent = 2; log.push('grown ' + b.extent); return b.extent; },
  setterWithoutCatchCallsStoppingHook: log => { const p = new Panel(log, 'panel'); p.width = 5; log.push('after width'); return p.width; },
  setterIteratesWithStoppingHook: log => { const p = new Panel(log, 'panel'); p.items = [1, 2, 3]; log.push('after items'); return p.props.items.length; },
  getterCallsStoppingMethod: log => { const p = new Panel(log, 'panel'); const label = p.label; log.push(label); return label; },
  setterCallsThrowingHook: log => { const s = new Strict(log, 's'); s.extent = 2; log.push('after ' + s.extent); return s.extent; },
  setterCallsThrowingHookInFunction: log => growStrict(log),
  setterCallsThrowingHookAfterStop: log => growStrictAfterStop(log),
  debuggedSetterCallsHook: log => { const g = new Gauge(log, 'gauge'); g.level = 2; log.push('level ' + g.level); return g.extent; },
  getterReadsStoppingGetter: log => { const p = new Panel(log, 'panel'); const title = p.title; log.push(title); return title; },
  rendererReadsStoppingGetter: log => renderFrames(new Swatch(log, 'swatch'), 3).slice(1),
  nativeCallbackReachesStop: log => each([1, 2, 3], count => tick(log, count)).slice(1),
  hookAssignsItsPropertyAgain: log => { const s = new Snapper(log, 's'); s.extent = 13; return s.extent; },
  ownerHookAdjustsSibling: log => {
    const r = new Row(log, 'row'), a = r.addMorph(new NativeMorph(log, 'a'));
    r.b = r.addMorph(new NativeMorph(log, 'b'));
    a.extent = 5;
    return r.b.extent;
  },
  recursionThroughNativeCaller: log => each([{ name: 'root', children: [{ name: 'leaf', children: [] }] }], walk.bind(null, log))[0]
};
