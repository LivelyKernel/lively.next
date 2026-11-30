// try/catch/finally around stops, in resumed and stepped frames: exceptions that pass finally blocks, finally blocks that
// replace them, and loops, generators and async functions with finally blocks.
export const scenarios = {
  uncaughtThroughFinally: log => { debugger; try { log.push('t'); throw new Error('boom'); } finally { log.push('fin'); } },
  uncaughtThroughFinallyInCallee: log => {
    const f = () => { try { log.push('t'); throw new Error('boom'); } finally { log.push('fin'); } };
    debugger;
    return f();
  },
  uncaughtThroughNestedFinally: log => {
    debugger;
    try { try { null.boom(); } finally { log.push('f1'); } } finally { log.push('f2'); }
  },
  uncaughtThroughFinallyOfCaller: log => {
    const g = () => { null.boom(); };
    const f = () => { try { return g(); } finally { log.push('fin'); } };
    debugger;
    return f();
  },
  uncaughtAfterCatchRethrow: log => {
    debugger;
    try { throw new Error('a'); } catch (e) { log.push('c'); throw new Error('re ' + e.message); } finally { log.push('fin'); }
  },
  conditionalReturnInFinallyNotTaken: log => {
    const f = flag => { try { log.push('t'); throw new Error('x'); } finally { log.push('fin'); if (flag) return 'r'; } };
    debugger;
    try { return f(false); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  conditionalReturnInFinallyNotTakenUncaught: log => {
    debugger;
    const f = flag => { try { log.push('t'); throw new Error('x'); } finally { log.push('fin'); if (flag) return 'r'; } };
    return f(false);
  },
  conditionalReturnInFinallyTaken: log => {
    const f = flag => { try { log.push('t'); throw new Error('x'); } finally { log.push('fin'); if (flag) return 'r'; } };
    debugger;
    return f(true);
  },
  continueInFinallyReplacesThrow: log => {
    debugger;
    for (const x of [1, 2, 3]) { try { if (x === 2) throw new Error('x'); log.push(x); } finally { if (x === 2) continue; log.push('f' + x); } }
    return log.length;
  },
  breakInFinallyInsideSwitch: log => {
    debugger;
    for (let i = 0; i < 2; i++) { switch (i) { case 1: try { throw new Error('s'); } finally { log.push('fs'); break; } default: log.push('d' + i); } }
    return log.length;
  },
  labelledBreakInFinally: log => {
    debugger;
    outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { try { if (j === 1) throw new Error('l'); log.push(i + ':' + j); } finally { if (j === 1) break outer; } } }
    return log.length;
  },
  labelledContinueInFinally: log => {
    debugger;
    outer: for (let i = 0; i < 2; i++) { for (let j = 0; j < 3; j++) { try { if (j === 1) throw new Error('l'); log.push(i + ':' + j); } finally { if (j === 1) continue outer; } } }
    return log.length;
  },
  innerBlockBreakInFinally: log => {
    debugger;
    try { try { throw new Error('inner'); } finally { blk: { log.push('f'); break blk; } } } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  innerBlockBreakInFinallyUncaught: log => {
    debugger;
    const f = () => { try { throw new Error('inner'); } finally { blk: { log.push('f'); break blk; } log.push('after'); } };
    return f();
  },
  throwFromFinally: log => {
    debugger;
    try { try { throw new Error('a'); } finally { log.push('f'); throw new Error('b'); } } catch (e) { return e.message + log.length; }
  },
  throwFromFinallyUncaught: log => {
    debugger;
    try { log.push('t'); } finally { log.push('f'); null.boom(); }
  },
  throwFromFinallyAfterReturn: log => {
    const f = () => { try { return 'r'; } finally { log.push('f'); throw new Error('fin'); } };
    debugger;
    try { return f(); } catch (e) { return 'caught ' + e.message; }
  },
  returnInFinallyOverridesReturn: log => {
    const f = () => { try { debugger; return 'try'; } finally { log.push('f'); return 'fin'; } };
    return f();
  },
  stopInFinally: log => {
    const f = () => { try { throw new Error('x'); } catch (e) { log.push('c'); } finally { debugger; log.push('f'); } return 'done'; };
    return f();
  },
  stopInFinallyOfThrow: log => {
    const f = () => { try { throw new Error('x'); } finally { debugger; log.push('f'); } };
    try { return f(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopInFinallyReturn: log => {
    const f = () => { try { throw new Error('x'); } finally { debugger; log.push('f'); return 'fr'; } };
    return f() + log.length;
  },
  finallyReturnInLoopWithThrowingCall: log => {
    const g = i => { if (i % 2) throw new Error('odd ' + i); return i; };
    const out = [];
    debugger;
    for (let i = 0; i < 4; i++) { const r = (() => { try { return g(i); } finally { if (i === 1) return 'swallowed'; } })(); out.push(r); }
    return out;
  },
  finallyReturnInLoopWithThrowingCallUncaught: log => {
    const g = i => { if (i % 2) throw new Error('odd ' + i); return i; };
    const out = [];
    debugger;
    try {
      for (let i = 0; i < 4; i++) { const r = (() => { try { return g(i); } finally { if (i === 1) return 'swallowed'; } })(); out.push(r); }
    } catch (e) { out.push('caught ' + e.message); }
    return out;
  },
  generatorFinallyReturn: log => {
    function * g () { try { yield 1; throw new Error('g'); } finally { log.push('gf'); return 'gr'; } }
    debugger;
    const it = g();
    return [it.next(), it.next(), it.next()].map(r => JSON.stringify(r)).join();
  },
  generatorFinallyUncaught: log => {
    function * g () { try { yield 1; throw new Error('g'); } finally { log.push('gf'); } }
    debugger;
    const it = g();
    const out = [JSON.stringify(it.next())];
    try { it.next(); } catch (e) { out.push('caught ' + e.message); }
    return out.join();
  },
  generatorReturnRunsFinallyWithYield: log => {
    function * g () { try { yield 1; } finally { log.push('f'); yield 'cleanup'; } }
    debugger;
    const it = g();
    return [it.next(), it.return(5), it.next()].map(r => JSON.stringify(r)).join();
  },
  generatorStopInFinally: log => {
    function * g () { try { yield 1; } finally { debugger; log.push('f'); } }
    const out = [];
    for (const v of g()) { out.push(v); break; }
    return out.concat(log);
  },
  asyncFinallyReturnAfterAwait: async log => {
    debugger;
    const f = async () => { try { await null; throw new Error('a'); } finally { log.push('f'); return 'fa'; } };
    return await f();
  },
  asyncRejectThroughFinally: async log => {
    debugger;
    const f = async () => { try { await Promise.reject(new Error('rej')); } finally { log.push('f'); } };
    try { await f(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  asyncRejectReplacedByFinally: async log => {
    debugger;
    try { await Promise.reject(new Error('rej')); } finally { log.push('f'); return 'replaced'; }
  },
  asyncRejectUncaughtFinally: async log => {
    debugger;
    try { await Promise.reject(new Error('rej')); } finally { log.push('f'); }
  },
  asyncStopInFinallyAfterReject: async log => {
    const f = async () => { try { await Promise.reject(new Error('rej')); } finally { debugger; log.push('f'); } };
    try { await f(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  finallyAfterBreakFromTry: log => {
    debugger;
    for (let i = 0; i < 3; i++) { try { if (i === 1) break; log.push('t' + i); } finally { log.push('f' + i); } }
    return log.length;
  },
  finallyAfterContinueInCatch: log => {
    debugger;
    for (let i = 0; i < 3; i++) { try { if (i === 1) throw i; log.push('t' + i); } catch (e) { log.push('c' + e); continue; } finally { log.push('f' + i); } log.push('a' + i); }
    return log.length;
  },
  nestedFinallyOrder: log => {
    const f = () => { try { try { try { throw new Error('deep'); } finally { log.push('1'); } } finally { log.push('2'); } } catch (e) { log.push('c'); } finally { log.push('3'); } return log.length; };
    debugger;
    return f();
  },
  finallyReturnOverridesOuterCatch: log => {
    const f = () => { try { try { throw new Error('x'); } finally { return 'inner'; } } catch (e) { return 'outer catch'; } };
    debugger;
    return f();
  },
  exceptionInCatchWithFinallyReturn: log => {
    const f = () => { try { throw new Error('a'); } catch (e) { null.boom(); } finally { log.push('f'); return 'r'; } };
    debugger;
    return f() + log.length;
  },
  callThrowsInsideFinallyReturnTry: log => {
    const boom = () => { throw new Error('call'); };
    const f = () => { try { log.push('t'); boom(); log.push('never'); } finally { return 'r' + log.length; } };
    debugger;
    return f();
  },
  stopInCalleeThenCalleeThrowsIntoFinallyReturn: log => {
    const boom = () => { debugger; throw new Error('call'); };
    const f = () => { try { log.push('t'); boom(); log.push('never'); } finally { return 'r' + log.length; } };
    return f();
  },
  stopInCalleeThenThrowsThroughFinally: log => {
    const boom = () => { debugger; throw new Error('call'); };
    const f = () => { try { log.push('t'); boom(); } finally { log.push('f'); } };
    try { return f(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopInCalleeThenThrowsThroughFinallyUncaught: log => {
    const boom = () => { debugger; throw new Error('call'); };
    const f = () => { try { log.push('t'); boom(); } finally { log.push('f'); } };
    return f();
  },
  whileTrueFinallyBreak: log => {
    let n = 0;
    debugger;
    while (true) { try { n++; if (n === 3) throw new Error('stop'); } finally { if (n === 3) break; } }
    return n;
  },
  doWhileFinallyContinue: log => {
    let n = 0;
    debugger;
    do { try { n++; throw new Error('c'); } finally { if (n < 3) continue; } } while (n < 3);
    return n;
  }
};
