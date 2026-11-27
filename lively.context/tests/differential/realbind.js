// Debugged code that uses lively.bindings connections and lively.lang helpers.
import { connect, disconnect, signal, once, noUpdate } from 'lively.bindings';
import { arr, obj, fun, string, promise, num } from 'lively.lang';

class Model {
  constructor () { this.value = 0; this.history = []; this.label = 'm'; }
  onValue (v) { this.history.push(v); return v; }
  setFromSource (v) { this.value = v; }
}
class Sensor {
  constructor () { this.reading = 0; this.calls = 0; }
  measure (x) { this.calls++; this.reading = x; signal(this, 'measured', x); return x; }
}
class Counter {
  constructor () { this.total = 0; }
  add (n) { this.total += n; if (n < 0) throw new Error('negative ' + n); return this.total; }
}

export const scenarios = {
  connectMethod: log => {
    const s = new Sensor(), m = new Model();
    connect(s, 'measured', m, 'onValue');
    debugger;
    s.measure(3); s.measure(4);
    return m.history;
  },
  connectConverter: log => {
    const s = new Sensor(), m = new Model();
    connect(s, 'reading', m, 'value', { converter: v => v * 10 });
    debugger;
    s.measure(2);
    return m.value;
  },
  connectUpdaterWithThis: log => {
    const s = new Sensor(), m = new Model();
    connect(s, 'reading', m, 'value', { updater: function ($upd, v) { $upd(v + 100); } });
    debugger;
    s.measure(1);
    return m.value;
  },
  connectArrowInMethod: log => {
    class Holder {
      constructor () { this.seen = []; this.src = new Sensor(); }
      wire () { connect(this.src, 'measured', this, 'record'); return this; }
      record (v) { this.seen.push(v + ':' + this.constructor.name); }
    }
    const h = new Holder().wire();
    debugger;
    h.src.measure(5);
    return h.seen;
  },
  disconnectInHandler: log => {
    const s = new Sensor(), m = new Model();
    m.onValue = function (v) { this.history.push(v); disconnect(s, 'measured', this, 'onValue'); };
    connect(s, 'measured', m, 'onValue');
    debugger;
    s.measure(1); s.measure(2);
    return m.history;
  },
  onceConnection: log => {
    const s = new Sensor(), m = new Model();
    once(s, 'measured', m, 'onValue');
    debugger;
    s.measure(7); s.measure(8);
    return m.history;
  },
  noUpdateBlock: log => {
    const s = new Sensor(), m = new Model();
    connect(s, 'reading', m, 'value');
    debugger;
    noUpdate(() => { s.reading = 9; });
    s.measure(3);
    return m.value;
  },
  handlerThrowsCaught: log => {
    const s = new Sensor(), c = new Counter();
    connect(s, 'measured', c, 'add');
    debugger;
    const out = [];
    for (const v of [1, -2, 3]) { try { s.measure(v); out.push(c.total); } catch (e) { out.push(e.message); } }
    return out;
  },
  handlerThrowsCaughtNoLoop: log => {
    const s = new Sensor(), c = new Counter();
    connect(s, 'measured', c, 'add');
    debugger;
    try { s.measure(-1); return 'no throw'; } catch (e) { return 'caught ' + e.message + ' ' + c.total; }
  },
  langCallbacks: log => {
    const items = [{ k: 'a', v: 3 }, { k: 'b', v: 1 }, { k: 'a', v: 2 }];
    debugger;
    const grouped = arr.groupBy(items, it => it.k);
    const sorted = arr.sortBy(items, it => it.v).map(it => it.v);
    const sum = arr.sum(items.map(it => it.v));
    return [Object.keys(grouped.toJSON ? grouped.toJSON() : grouped), sorted, sum, string.format('%s-%s', 'x', 2), num.roundTo(3.14159, 0.01)];
  },
  langObjMerge: log => {
    const a = { x: 1, nested: { y: 2 } };
    debugger;
    return [obj.merge(a, { z: 3 }), obj.deepMerge(a, { nested: { w: 4 } }), obj.values({ p: 1, q: 2 })];
  },
  langDeferred: async log => {
    const d = promise.deferred();
    setTimeout(() => d.resolve('done'), 0);
    debugger;
    return await d.promise;
  },
  langDelay: async log => {
    debugger;
    const r = await promise.delay(1, 'later');
    return r + '!';
  },
  langFunComposition: log => {
    const inc = x => x + 1, dbl = x => x * 2;
    debugger;
    return [fun.compose(inc, dbl)(3), fun.curry((a, b) => a + b, 1)(2), fun.once(() => Math.random()) === undefined];
  }
};
