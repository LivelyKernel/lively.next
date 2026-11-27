// Stops in async functions around awaits, catches, finally blocks and loops, and exceptions that their callers catch.
const tick = v => new Promise(resolve => setTimeout(() => resolve(v), 0));
const fail = msg => new Promise((resolve, reject) => setTimeout(() => reject(new Error(msg)), 0));

class Loader {
  constructor () { this.cache = {}; this.errors = []; }
  async get (key) {
    if (key in this.cache) return this.cache[key];
    try { const v = await (key === 'bad' ? fail('no ' + key) : tick(key + '!')); return this.cache[key] = v; } catch (e) { this.errors.push(e.message); return null; }
  }
  async getAll (keys) {
    const out = [];
    for (let i = 0; i < keys.length; i++) { const v = await this.get(keys[i]); if (i === 1) debugger; out.push(v); }
    return [out, this.errors];
  }
}

export const scenarios = {
  stopInAsyncLoop: async log => new Loader().getAll(['a', 'bad', 'c']),
  stopBeforeRejectedAwaitCaught: async log => {
    debugger;
    try { await fail('r'); return 'no'; } catch (e) { log.push('c'); return 'caught ' + e.message; }
  },
  stopInCatchAfterRejectedAwait: async log => {
    try { await fail('r'); return 'no'; } catch (e) { debugger; log.push('c'); return 'caught ' + e.message; }
  },
  stopAfterAwaitInTryCatchFinally: async log => {
    try { const v = await tick(1); debugger; return v + 1; } catch (e) { return 'c'; } finally { log.push('fin'); }
  },
  stopThenAwaitRejectsIntoFinallyReturn: async log => {
    debugger;
    try { await fail('x'); } finally { log.push('fin'); return 'replaced'; }
  },
  stopInCallerWhileCalleeRejects: async log => {
    const callee = async () => { await tick(); throw new Error('later'); };
    const p = callee();
    debugger;
    try { await p; } catch (e) { return 'caught ' + e.message; }
  },
  stopInAsyncCallbackOfMap: async log => {
    const ids = [1, 2, 3];
    const results = await Promise.all(ids.map(async id => { const v = await tick(id * 2); if (id === 2) debugger; return v; }));
    return results;
  },
  stopAfterAwaitThenThrowCaughtByCaller: async log => {
    const inner = async () => { await tick(); debugger; throw new Error('inner'); };
    try { await inner(); } catch (e) { return 'caught ' + e.message; }
  },
  stopAfterAwaitThenThrowThroughFinallyCaughtByCaller: async log => {
    const inner = async () => { try { await tick(); debugger; throw new Error('inner'); } finally { log.push('fin'); } };
    try { await inner(); } catch (e) { return 'caught ' + e.message; }
  }
};
