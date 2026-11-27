// Stops in finally blocks, and in functions that they call, while a return, break, continue or exception is pending.
export const scenarios = {
  stopInFinallyAfterReturn: log => { const f = () => { try { log.push('t'); return 'r'; } finally { debugger; log.push('f'); } }; return f(); },
  stopInFinallyAfterReturnValue: log => { const f = x => { try { return x * 2; } finally { debugger; log.push('f'); } }; return [f(1), f(2)]; },
  stopInFinallyAfterBreak: log => {
    for (let i = 0; i < 3; i++) { try { if (i === 1) break; log.push('t' + i); } finally { if (i === 1) debugger; log.push('f' + i); } }
    return log.length;
  },
  stopInFinallyAfterContinue: log => {
    for (let i = 0; i < 3; i++) { try { if (i === 1) continue; log.push('t' + i); } finally { if (i === 1) debugger; log.push('f' + i); } log.push('a' + i); }
    return log.length;
  },
  stopInFinallyOfThrowUncaught: log => { const f = () => { try { throw new Error('x'); } finally { debugger; log.push('f'); } }; return f(); },
  stopInFinallyOfThrowCaughtHere: log => {
    try { try { throw new Error('x'); } finally { debugger; log.push('f'); } } catch (e) { return 'caught ' + e.message; }
  },
  stopInCleanupCalledFromFinallyOfThrow: log => {
    const cleanup = () => { debugger; log.push('cleanup'); };
    const f = () => { try { throw new Error('x'); } finally { cleanup(); } };
    try { return f(); } catch (e) { return 'caught ' + e.message; }
  },
  stopInCleanupCalledFromFinallyOfReturn: log => {
    const cleanup = () => { debugger; log.push('cleanup'); };
    const f = () => { try { return 'value'; } finally { cleanup(); } };
    return f();
  },
  stopInCatchThenFinally: log => {
    const f = () => { try { throw new Error('x'); } catch (e) { debugger; return 'c'; } finally { log.push('f'); } };
    return f();
  },
  stopInTryWithPendingNothing: log => {
    const f = () => { try { debugger; log.push('t'); } finally { log.push('f'); } return 'end'; };
    return f();
  },
  stopBeforeThrowInTryFinallyCaughtOutside: log => {
    const f = () => { try { debugger; throw new Error('x'); } finally { log.push('f'); } };
    try { return f(); } catch (e) { return 'caught ' + e.message; }
  },
  stopInFinallyOfAsyncReturn: async log => {
    const f = async () => { try { await null; return 'ar'; } finally { debugger; log.push('f'); } };
    return f();
  },
  stopInFinallyOfAsyncThrow: async log => {
    const f = async () => { try { await null; throw new Error('ax'); } finally { debugger; log.push('f'); } };
    try { return await f(); } catch (e) { return 'caught ' + e.message; }
  }
};
