// Code shaped like Lively code: morphs with super calls and accessors, view models with bindings, async loading, timers
// and module registries.
import { Base, util, each } from './dep.js';

const registry = new Map();
let nextId = 0;
export function register (name, fn) { registry.set(name, fn); return name; }
function uid (prefix) { return prefix + (++nextId); }
function resetIds () { nextId = 0; registry.clear(); }

class Morph {
  constructor (props = {}) {
    this.id = uid('m'); this.submorphs = []; this.owner = null;
    this._extent = props.extent || [10, 10]; this.name = props.name || 'morph'; this.handlers = {}; this.items = props.items || [];
  }
  get extent () { return this._extent; }
  set extent (e) { if (e[0] < 0) debugger; this._extent = e; this.layoutChanged = true; }
  get width () { return this._extent[0]; }
  addMorph (m) { m.owner = this; this.submorphs.push(m); return m; }
  withAllSubmorphsDo (fn) { const res = [fn(this)]; for (const m of this.submorphs) res.push(...m.withAllSubmorphsDo(fn)); return res; }
  on (signal, handler) { (this.handlers[signal] ||= []).push(handler); }
  signal (name, value) { return (this.handlers[name] || []).map(h => h(value)); }
  onMouseDown (evt) { evt.log.push('morph ' + this.name); return 'down'; }
  * itemsDo () { for (const m of this.submorphs) yield m.name; }
  get world () { let m = this; while (m.owner) m = m.owner; return m; }
}

class Button extends Morph {
  constructor (props) { super(props); this.label = props.label; this.fire = 0; }
  onMouseDown (evt) {
    const r = super.onMouseDown(evt);
    debugger;
    this.fire++;
    const results = this.signal('fire', this.label);
    return [r + '!' + this.fire, results];
  }
  get extent () { return super.extent; }
  set extent (e) { super.extent = [e[0] * 2, e[1]]; }
}

class List extends Morph {
  constructor (props) { super(props); this.selection = null; }
  select (item) {
    for (const [i, it] of this.items.entries()) {
      switch (typeof it) {
        case 'number':
          if (it === item) { debugger; this.selection = i; return i; }
          break;
        case 'string':
          if (it === String(item)) { this.selection = i; return 'str' + i; }
          break;
        default:
          continue;
      }
    }
    return -1;
  }
  render () {
    const rows = [];
    try {
      for (const it of this.items) {
        this.submorphs.forEach(m => { if (m.name === 'stop' && it === 2) debugger; rows.push(m.name + it); });
      }
    } catch (e) { rows.push('caught ' + e.message); } finally { rows.push('end'); }
    return rows;
  }
}

class ViewModel {
  constructor (view) { this.view = view; this.state = { count: 0, last: null }; }
  get bindings () {
    return [{ signal: 'fire', handler: 'onFire' }, { signal: 'fire', handler: v => { this.state.last = v; return 'last'; } }];
  }
  attach () {
    for (const { signal, handler } of this.bindings) this.view.on(signal, typeof handler === 'string' ? v => this[handler](v) : handler);
    return this;
  }
  onFire (v) { this.state.count++; if (v === 'stop') debugger; return this.state.count; }
  async load (log) {
    const loaded = [];
    try {
      for (const n of [1, 2]) {
        const v = await Promise.resolve(n * 10);
        if (n === 2) debugger;
        loaded.push(v + this.state.count);
      }
      return loaded;
    } finally { log.push('loaded ' + loaded.length); }
  }
  async loadAll (items) {
    const results = await Promise.all(items.map(async it => { await null; if (it === 2) debugger; return it * 2; }));
    return results.reduce((a, b) => a + b, 0);
  }
  later (log) { return new Promise(resolve => setTimeout(() => resolve(this.compute(log)), 0)); }
  compute (log) { log.push('compute'); debugger; return this.state.count + 7; }
  configure ({ extent: [w, h] = [1, 2], name = 'n', ...rest } = {}) { debugger; return [w, h, name, rest]; }
}

class Counter {
  static instances = [];
  #count = 0;
  constructor () { Counter.instances.push(this); }
  get count () { return this.#count; }
  increment (by = 1) { this.#count += by; if (this.#count === 2) debugger; return this.#count; }
  static total () { return Counter.instances.reduce((s, c) => s + c.count, 0); }
}

function buildTree () {
  const root = new Morph({ name: 'root' });
  const a = root.addMorph(new Morph({ name: 'a' }));
  a.addMorph(new Morph({ name: 'stop' }));
  root.addMorph(new Morph({ name: 'b' }));
  return root;
}

function fib (n) { if (n < 2) { if (n === 1 && fib.stopOnce) { fib.stopOnce = false; debugger; } return n; } return fib(n - 1) + fib(n - 2); }

function connect (source, sourceAttr, target, targetAttr, { converter } = {}) {
  const update = v => { target[targetAttr] = converter ? converter(v) : v; };
  source.on(sourceAttr, update);
  return update;
}

export const scenarios = {
  buttonClick: log => {
    resetIds();
    const b = new Button({ label: 'ok', name: 'b' });
    const vm = new ViewModel(b).attach();
    return [b.onMouseDown({ log }), vm.state, b.fire, log];
  },
  handlerStopsViaSignal: log => {
    resetIds();
    const m = new Morph({ name: 'm' });
    const vm = new ViewModel(m).attach();
    return [m.signal('fire', 'stop'), m.signal('fire', 'go'), vm.state];
  },
  treeWalkStops: log => {
    resetIds();
    return buildTree().withAllSubmorphsDo(m => { if (m.name === 'stop') debugger; return m.name + (m.owner ? '<' + m.owner.name : ''); });
  },
  worldGetter: log => { resetIds(); const r = buildTree(); const s = r.submorphs[0].submorphs[0]; debugger; return [s.world.name, s.owner.owner === r]; },
  listSelectSwitch: log => { resetIds(); const l = new List({ items: ['x', 3, null, 5] }); return [l.select(5), l.selection, l.select(9)]; },
  callbackInLoopInTry: log => {
    resetIds();
    const l = new List({ items: [1, 2] });
    l.addMorph(new Morph({ name: 'a' })); l.addMorph(new Morph({ name: 'stop' }));
    return l.render();
  },
  asyncLoad: async log => { const vm = new ViewModel(new Morph()); vm.state.count = 1; return [await vm.load(log), log]; },
  promiseAllMap: async log => new ViewModel(new Morph()).loadAll([1, 2, 3]),
  timerMethod: log => new ViewModel(new Morph()).later(log),
  destructureParameters: log => { const vm = new ViewModel(new Morph()); return [vm.configure({ extent: [3, 4], x: 1 }), vm.configure()]; },
  setterThroughSuper: log => { resetIds(); const b = new Button({ label: 'l' }); b.extent = [2, 3]; const e1 = b.extent; b.extent = [-1, 5]; return [e1, b.extent, b.layoutChanged]; },
  setterViaAssign: log => { resetIds(); const m = new Morph(); Object.assign(m, { extent: [-2, 1] }); return [m.extent, m.width]; },
  privateCounter: log => { Counter.instances = []; const a = new Counter(), b = new Counter(); a.increment(); a.increment(); b.increment(3); return [a.count, b.count, Counter.total()]; },
  generatorConsumer: log => {
    resetIds();
    const out = [];
    for (const n of buildTree().itemsDo()) { if (n === 'b') debugger; out.push(n); }
    return out;
  },
  recursionStops: log => { fib.stopOnce = true; return fib(6); },
  registryLoop: log => {
    resetIds();
    register('a', x => x + 1);
    register('b', x => { debugger; return x * 2; });
    const out = [];
    try { for (const [name, fn] of registry) out.push(name + fn(3)); } finally { log.push('done'); }
    return out;
  },
  registryKeysLoop: log => {
    resetIds();
    register('a', x => x + 1);
    register('b', x => { debugger; return x * 2; });
    const out = [];
    try { for (const name of [...registry.keys()]) out.push(name + registry.get(name)(3)); } finally { log.push('done'); }
    return out;
  },
  connectConverter: log => {
    resetIds();
    const src = new Morph(), target = { value: 0 };
    connect(src, 'value', target, 'value', { converter: v => { debugger; return v * 2; } });
    src.signal('value', 4);
    return target.value;
  },
  closuresOverModuleState: log => { resetIds(); const fs = [0, 1].map(i => () => uid('c') + i); debugger; return fs.map(f => f()); },
  importedHelpers: log => { resetIds(); const b = new Base('x'); debugger; return [b.hello(), util.twice(3), each([1, 2], x => x + nextId)]; },
  optionalChains: log => { resetIds(); const r = buildTree(); const m = r.submorphs[1]; debugger; return [m.owner?.owner?.name ?? 'none', m.submorphs[0]?.name, r.handlers.x?.length]; },
  labeledSearch: log => {
    resetIds();
    const r = buildTree();
    let found = null;
    outer: for (const m of r.submorphs) {
      for (const s of m.submorphs) { if (s.name === 'stop') { debugger; found = m.name + '/' + s.name; break outer; } }
    }
    return found;
  },
  errorInHandlerCaught: log => {
    resetIds();
    const m = new Morph();
    m.on('x', v => { if (v === 2) throw new Error('bad ' + v); return v; });
    const out = [];
    for (const v of [1, 2, 3]) { try { debugger; out.push(m.signal('x', v)); } catch (e) { out.push(e.message); } }
    return out;
  }
};
