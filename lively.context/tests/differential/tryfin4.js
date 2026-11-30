// Completions that finally blocks delay, with awaits in finally blocks, labelled loops, nested try
// statements in loops, exceptions thrown inside finally blocks, re-entrant calls and recursion while one is pending.
export const scenarios = {
  awaitInFinallyAfterReturn: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { try { log.push('t'); return 'v'; } finally { await tick(); log.push('f'); } };
    debugger;
    return f();
  },
  awaitInFinallyAfterReturnStopInside: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { try { log.push('t'); return 'v'; } finally { await tick(); debugger; log.push('f'); } };
    return f();
  },
  awaitInFinallyAfterThrow: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { try { throw new Error('x'); } finally { await tick(); log.push('f'); } };
    debugger;
    try { return await f(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  awaitInFinallyAfterBreak: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { for (let i = 0; i < 3; i++) { try { if (i === 1) break; log.push('t' + i); } finally { await tick(); log.push('f' + i); } } return 'end'; };
    debugger;
    return [await f(), log.length];
  },
  awaitInFinallyAfterContinue: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { for (let i = 0; i < 3; i++) { try { if (i === 1) continue; log.push('t' + i); } finally { await tick(); log.push('f' + i); } log.push('a' + i); } return 'end'; };
    debugger;
    return [await f(), log.length];
  },
  awaitInNestedFinallyAfterReturn: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { try { try { return 'inner'; } finally { await tick(); log.push('f1'); } } finally { await tick(); log.push('f2'); } };
    debugger;
    return f();
  },
  awaitInCatchThenFinally: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { try { throw new Error('x'); } catch (e) { await tick(); return 'c ' + e.message; } finally { log.push('f'); } };
    debugger;
    return f();
  },
  awaitInFinallyOfLoopWithReturn: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const find = async items => { for (const item of items) { try { if (item > 1) return item; } finally { await tick(); log.push('f' + item); } } return null; };
    debugger;
    return find([1, 2, 3]);
  },
  stopInOuterFinallyAfterLabelledContinue: log => {
    outer: for (let i = 0; i < 2; i++) {
      try {
        for (let j = 0; j < 2; j++) {
          try { if (j === 0) continue outer; log.push('never'); } finally { log.push('f1 ' + i); }
        }
      } finally { if (i === 0) debugger; log.push('f2 ' + i); }
      log.push('after ' + i);
    }
    return log.length;
  },
  stopInInnerFinallyAfterLabelledBreak: log => {
    outer: for (let i = 0; i < 2; i++) {
      try {
        for (let j = 0; j < 2; j++) {
          try { if (i === 1) break outer; log.push('t ' + i + j); } finally { if (i === 1) debugger; log.push('f1 ' + i + j); }
        }
      } finally { log.push('f2 ' + i); }
      log.push('after ' + i);
    }
    return log.length;
  },
  stopInFinallyOfSwitchBreak: log => {
    for (const k of [1, 2]) {
      switch (k) {
        case 1: try { log.push('t'); break; } finally { debugger; log.push('f'); }
        case 2: log.push('case ' + k);
      }
      log.push('after ' + k);
    }
    return log.length;
  },
  stopInFinallyOfSwitchBreakIndexed: log => {
    const ks = [1, 2];
    for (let n = 0; n < ks.length; n++) {
      switch (ks[n]) {
        case 1: try { log.push('t'); break; } finally { debugger; log.push('f'); }
        case 2: log.push('case ' + ks[n]);
      }
      log.push('after ' + ks[n]);
    }
    return log.length;
  },
  stopInFinallyOfLabelledBlock: log => {
    blk: { try { log.push('t'); break blk; } finally { debugger; log.push('f'); } log.push('never'); }
    log.push('after');
    return log.length;
  },
  stopInFinallyOfForInContinue: log => {
    for (const k in { a: 1, b: 2, c: 3 }) { try { if (k === 'b') continue; log.push(k); } finally { if (k === 'b') debugger; log.push('f' + k); } log.push('a' + k); }
    return log.length;
  },
  stopInFinallyOfDoWhileBreak: log => {
    let n = 0;
    do { try { n++; if (n === 2) break; log.push('t' + n); } finally { if (n === 2) debugger; log.push('f' + n); } } while (n < 5);
    return [n, log.length];
  },
  stopInFinallyThenThrowReplacesReturn: log => {
    const f = () => { try { return 1; } finally { debugger; log.push('f'); throw new Error('fin'); } };
    try { return f(); } catch (e) { return 'caught ' + e.message; }
  },
  stopInFinallyThenThrowReplacesThrow: log => {
    const f = () => { try { throw new Error('a'); } finally { debugger; throw new Error('b'); } };
    try { return f(); } catch (e) { return 'caught ' + e.message; }
  },
  stopInFinallyThenThrowReplacesBreak: log => {
    try {
      for (let i = 0; i < 3; i++) { try { if (i === 1) break; log.push('t' + i); } finally { if (i === 1) { debugger; throw new Error('fb'); } } }
    } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
    return 'no throw';
  },
  stopInFinallyContinueReplacesReturn: log => {
    const f = () => { for (const k in { a: 1, b: 2 }) { try { return k; } finally { debugger; log.push('f' + k); continue; } } return 'loop end'; };
    return f();
  },
  stopInDeepestFinallyOfRecursion: log => {
    const f = n => { try { return n === 0 ? 'base' : f(n - 1) + n; } finally { if (n === 0) debugger; log.push('f' + n); } };
    return f(3);
  },
  stopInOutermostFinallyOfRecursion: log => {
    const f = n => { try { if (n) return f(n - 1) + 1; return 0; } finally { if (n === 2) debugger; log.push('f' + n); } };
    return f(2);
  },
  reentrantCallFromFinallyStops: log => {
    const f = n => { try { return 'r' + n; } finally { log.push('f' + n); if (n > 0) log.push(f(n - 1)); if (n === 0) debugger; } };
    return f(2);
  },
  reentrantCallFromFinallyWhileThrowPending: log => {
    const f = n => { try { if (n > 0) throw new Error('e' + n); return 'ok'; } finally { if (n > 0) log.push(f(n - 1)); else debugger; } };
    try { return f(2); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopInCatchThenReturnInLoopWithFinally: log => {
    const f = () => { for (let i = 0; i < 3; i++) { try { throw i; } catch (e) { if (i === 1) { debugger; return 'c' + e; } } finally { log.push('f' + i); } } return 'end'; };
    return f() + log.length;
  },
  returnInFinallyOfFinally: log => {
    const f = () => { try { log.push('t'); } finally { try { return 'inner'; } finally { debugger; log.push('f'); } } };
    return f();
  },
  stopInCalleeOfFinallyWithPendingBreak: log => {
    const cleanup = i => { if (i === 1) debugger; log.push('c' + i); };
    for (let i = 0; i < 3; i++) { try { if (i === 1) break; log.push('t' + i); } finally { cleanup(i); } }
    return log.length;
  },
  stopInCalleeOfFinallyWithPendingContinueLabelled: log => {
    const cleanup = (i, j) => { if (i === 0 && j === 1) debugger; log.push('c' + i + j); };
    outer: for (let i = 0; i < 2; i++) { for (let j = 0; j < 3; j++) { try { if (j === 1) continue outer; log.push('t' + i + j); } finally { cleanup(i, j); } } }
    return log.length;
  },
  stopInFinallyOfMethodReturningThis: log => {
    const o = { n: 0, inc () { try { this.n++; return this; } finally { debugger; log.push('f' + this.n); } } };
    return o.inc().inc().n;
  },
  pendingReturnAcrossTwoStops: log => {
    const f = () => { try { return 'v'; } finally { debugger; log.push('a'); debugger; log.push('b'); } };
    return f();
  },
  finallyInHotLoopReturn: log => {
    const get = (m, k) => { try { return m[k]; } finally { m.reads++; } };
    const m = { reads: 0, a: 1 };
    let s = 0;
    for (let i = 0; i < 50; i++) s += get(m, 'a');
    debugger;
    return [s, m.reads];
  },
  finallyBreaksAfterStopInTry: log => {
    for (let i = 0; i < 3; i++) { try { if (i === 1) { debugger; break; } log.push('t' + i); } finally { log.push('f' + i); } }
    return log.length;
  },
  stopInTryThenLabelledBreakThroughTwoFinally: log => {
    outer: for (let i = 0; i < 3; i++) {
      try { try { if (i === 1) { debugger; break outer; } log.push('t' + i); } finally { log.push('f1 ' + i); } } finally { log.push('f2 ' + i); }
    }
    return log.length;
  },
  throwInFinallyInsideLoopCaughtThenStop: log => {
    const out = [];
    for (let i = 0; i < 3; i++) {
      try { try { out.push('t' + i); } finally { if (i === 1) throw new Error('f' + i); } } catch (e) { out.push(e.message); }
    }
    debugger;
    return out;
  },
  staleRecordThenStopInSameFinally: log => {
    const f = () => {
      const out = [];
      for (let i = 0; i < 3; i++) {
        try { out.push('t' + i); if (i === 0) throw new Error('x'); if (i === 2) return out; } finally { if (i === 0) continue; out.push('f' + i); if (i === 2) debugger; }
      }
      return 'end';
    };
    return f();
  },
  staleRecordFromThrowingFinallyThenStop: log => {
    const f = () => {
      const out = [];
      for (let i = 0; i < 2; i++) {
        try {
          try { if (i === 1) { out.push('ret'); return out; } out.push('t' + i); } finally { if (i === 0) throw new Error('first'); debugger; out.push('f' + i); }
        } catch (e) { out.push('c ' + e.message); }
      }
      return 'end';
    };
    return f();
  },
  stopInFinallyOfConstructor: log => {
    class Box { constructor (v) { try { this.v = v; return; } finally { debugger; log.push('f'); } } }
    return new Box(3).v;
  },
  stopInFinallyWithPendingReturnOfAsyncAfterAwait: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { await tick(); try { return 'v'; } finally { debugger; log.push('f'); } };
    return f();
  },
  stopInFinallyWithPendingReturnOfAsyncBeforeAwait: async log => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const f = async () => { try { return 'v'; } finally { debugger; log.push('f'); await tick(); log.push('g'); } };
    return f();
  },
  getterWithFinally: log => {
    const o = { _v: 1, get v () { try { return this._v; } finally { this._v++; if (this._v === 3) debugger; } } };
    return [o.v, o.v, o.v];
  },
  generatorWithFinallyAndReturnUnderIndexedLoop: log => {
    function * g () { try { yield 1; yield 2; } finally { log.push('gf'); } }
    const it = g();
    const out = [it.next().value];
    debugger;
    out.push(JSON.stringify(it.return('done')));
    return out;
  }
};
