// Closures that a stopped (resumed or stepped) frame creates and that native callers run later, with finally
// blocks and exceptions: timers, promise callbacks, Array and Map callbacks, getters and bound functions.
export const scenarios = {
  timerClosureFinallyAfterStop: async log => {
    debugger;
    const r = await new Promise(resolve => setTimeout(() => {
      try { try { throw new Error('t'); } finally { log.push('tf'); } } catch (e) { resolve('caught ' + e.message); }
    }, 0));
    return [r, log.length];
  },
  timerClosureThrowsThroughFinallyIntoPromise: async log => {
    debugger;
    const p = new Promise((resolve, reject) => setTimeout(() => {
      const work = () => { try { throw new Error('w'); } finally { log.push('wf'); } };
      try { work(); } catch (e) { reject(e); }
    }, 0));
    try { await p; } catch (e) { return 'rejected ' + e.message + ' ' + log.length; }
  },
  thenCallbackThrowsThroughFinally: async log => {
    debugger;
    return Promise.resolve(1).then(v => { try { throw new Error('p' + v); } finally { log.push('pf'); } }).catch(e => 'caught ' + e.message + ' ' + log.length);
  },
  thenCallbackCreatedBeforeStop: async log => {
    const cb = v => { try { if (v) throw new Error('b' + v); return 'ok'; } finally { log.push('bf'); } };
    debugger;
    return Promise.resolve(2).then(cb).catch(e => 'caught ' + e.message + ' ' + log.length);
  },
  mapCallbackFinallyAfterStop: log => {
    debugger;
    const m = new Map([[1, 'a'], [2, 'b']]);
    const out = [];
    m.forEach((v, k) => { try { if (k === 2) throw new Error('m'); out.push(v); } catch (e) { out.push('c ' + e.message); } finally { out.push('f' + k); } });
    return out;
  },
  arrayCallbackThrowsThroughFinallyCaught: log => {
    debugger;
    try { return [1, 2].map(x => { try { if (x === 2) throw new Error('a' + x); return x; } finally { log.push('af' + x); } }); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  closureReturnedAfterStopUsedLater: log => {
    const make = () => { debugger; return n => { try { return n * 2; } finally { log.push('cf' + n); } }; };
    const f = make();
    return [f(1), f(2), log.length];
  },
  closureReturnedAfterStopThrowsLater: log => {
    const make = () => { debugger; return n => { try { if (n) throw new Error('n' + n); return 'z'; } finally { log.push('cf' + n); } }; };
    const f = make();
    const out = [f(0)];
    try { f(1); } catch (e) { out.push('caught ' + e.message); }
    return [out, log.length];
  },
  closureReturnedAfterStopBreaksInLoop: log => {
    const make = () => { debugger; return xs => { const out = []; for (let i = 0; i < xs.length; i++) { try { if (xs[i] < 0) break; out.push(xs[i]); } finally { out.push('f'); } } return out; }; };
    return make()([1, -1, 2]);
  },
  asyncClosureAfterStopRejectsThroughFinally: async log => {
    const make = () => { debugger; return async () => { try { await null; throw new Error('late'); } finally { log.push('lf'); } }; };
    const f = make();
    try { await f(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  objectWithFinallyMethodAfterStop: log => {
    debugger;
    const o = { count: 0, run (fail) { try { if (fail) throw new Error('run'); return 'ran'; } finally { this.count++; } } };
    const out = [o.run(false)];
    try { o.run(true); } catch (e) { out.push(e.message); }
    return [out, o.count];
  }
};
