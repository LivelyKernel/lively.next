// Async functions of an intercepted module without stops: the debugger interprets them after their first await.
const tick = v => new Promise(resolve => setTimeout(() => resolve(v), 0));
const fail = msg => new Promise((resolve, reject) => setTimeout(() => reject(new Error(msg)), 0));

class Store {
  constructor () { this.items = new Map(); this.busy = 0; this.events = []; }
  async load (key) {
    this.busy++;
    try {
      const value = await tick(key.toUpperCase());
      if (key === 'bad') throw new Error('cannot load ' + key);
      this.items.set(key, value);
      return value;
    } catch (e) {
      this.events.push('error ' + e.message);
      throw e;
    } finally {
      this.busy--;
      this.events.push('done ' + key);
    }
  }
  async loadAll (keys) {
    const results = [];
    for (let i = 0; i < keys.length; i++) {
      try { results.push(await this.load(keys[i])); } catch (e) { results.push(null); }
    }
    return [results, this.busy, this.events];
  }
  async withLock (fn) {
    if (this.locked) throw new Error('locked');
    this.locked = true;
    try { return await fn(); } finally { this.locked = false; }
  }
}

export const scenarios = {
  storeLoadAll: async log => { if (log.never) debugger; return new Store().loadAll(['a', 'bad', 'c']); },
  lockReleasedAfterFailure: async log => {
    if (log.never) debugger;
    const s = new Store();
    const out = [];
    try { await s.withLock(() => fail('inner')); } catch (e) { out.push(e.message); }
    out.push(s.locked);
    try { out.push(await s.withLock(() => tick('second'))); } catch (e) { out.push('second ' + e.message); }
    return out;
  },
  retryLoop: async log => {
    if (log.never) debugger;
    let attempts = 0;
    const attempt = async () => { attempts++; await tick(); if (attempts < 3) throw new Error('flaky'); return 'ok'; };
    for (;;) {
      try { return [await attempt(), attempts]; } catch (e) { if (attempts > 5) throw e; await tick(); continue; } finally { log.push('try ' + attempts); }
    }
  },
  timeoutRace: async log => {
    if (log.never) debugger;
    const withTimeout = async (p, ms) => {
      let timer;
      try { return await Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })]); } finally { clearTimeout(timer); log.push('cleared'); }
    };
    const out = [];
    out.push(await withTimeout(tick('fast'), 50));
    try { await withTimeout(new Promise(() => {}), 1); } catch (e) { out.push(e.message); }
    return out;
  },
  awaitInSwitchAndLabels: async log => {
    if (log.never) debugger;
    const out = [];
    outer: for (let i = 0; i < 3; i++) {
      switch (await tick(i)) {
        case 0: out.push('zero'); break;
        case 1: out.push('one'); continue outer;
        default: break outer;
      }
      out.push('after ' + i);
    }
    return out;
  },
  awaitDestructuring: async log => {
    if (log.never) debugger;
    const { a, b: [x, y = 5] = [], ...rest } = await tick({ a: 1, b: [2], c: 3, d: 4 });
    const [first, ...others] = await Promise.all([tick(1), tick(2), tick(3)]);
    return [a, x, y, rest, first, others];
  },
  awaitClosuresInLoop: async log => {
    if (log.never) debugger;
    const fs = [];
    for (let i = 0; i < 3; i++) { await tick(); fs.push(() => i); }
    let j = 0;
    const gs = [];
    while (j < 3) { const k = j++; await null; gs.push(() => k * 10); }
    return [fs.map(f => f()), gs.map(g => g())];
  },
  awaitThisAndArguments: async log => {
    if (log.never) debugger;
    const o = { tag: 'o', async m (p) { await tick(); const arrow = () => [this.tag, arguments.length, p]; return arrow(); } };
    return o.m('P', 'Q');
  },
  awaitThrowNonError: async log => {
    if (log.never) debugger;
    const f = async () => { await null; throw { code: 42 }; };
    try { await f(); } catch (e) { return e.code; }
  },
  awaitRejectNonErrorFinally: async log => {
    if (log.never) debugger;
    const f = async () => { try { await Promise.reject('plain'); } finally { log.push('fin'); } };
    try { await f(); } catch (e) { return 'caught ' + e; }
  },
  awaitReturnInFinally: async log => {
    if (log.never) debugger;
    const f = async () => { try { await fail('x'); } finally { return 'finally wins'; } };
    return f();
  },
  promiseAllSettledWithFinally: async log => {
    if (log.never) debugger;
    const job = async (n) => { try { await tick(); if (n % 2) throw new Error('odd ' + n); return n; } finally { log.push('job ' + n); } };
    const results = await Promise.allSettled([1, 2, 3].map(job));
    return results.map(r => r.status);
  },
  asyncGetterChain: async log => {
    if (log.never) debugger;
    const api = { get data () { return tick({ list: [1, 2] }); } };
    const r = await api.data;
    return r?.list?.map(x => x * 2) ?? [];
  },
  asyncNestedTryCatchFinally: async log => {
    if (log.never) debugger;
    const out = [];
    try {
      try { await fail('inner'); } catch (e) { out.push('c1 ' + e.message); await fail('rethrow'); } finally { out.push('f1'); }
    } catch (e) { out.push('c2 ' + e.message); } finally { out.push('f2'); }
    return out;
  },
  asyncCleanupFlag: async log => {
    if (log.never) debugger;
    const view = { spinner: false, async refresh () { this.spinner = true; try { await fail('offline'); } finally { this.spinner = false; } } };
    try { await view.refresh(); } catch (e) { return [e.message, view.spinner]; }
  },
  asyncIteratorProtocol: async log => {
    if (log.never) debugger;
    const source = { async * [Symbol.asyncIterator] () { yield 1; await tick(); yield 2; } };
    const out = [];
    for await (const v of source) out.push(v);
    return out;
  }
};
