// Exceptions that leave try statements with finally blocks of rewritten frames: received by a catch clause or a finally
// block of a caller, also an interpreted caller after a stop, passed on by a native caller or a promise, or uncaught.
// The module functions, which the module toggle intercepts, receive the exceptions; the scenarios call them.
function fails (log, label) { try { log.push(label + ' try'); throw new Error(label); } finally { log.push(label + ' finally'); } }
function failsDeep (log, label) { try { return fails(log, label + ' inner'); } finally { log.push(label + ' outer finally'); } }
function failsCall (log, label) { try { log.push(label + ' try'); return null.boom(); } finally { log.push(label + ' finally'); } }
function caughtByCaller (log) { try { fails(log, 'a'); } catch (e) { log.push('caught ' + e.message); } return log.length; }
function caughtTwoFramesUp (log) { try { failsDeep(log, 'b'); } catch (e) { log.push('caught ' + e.message); } return log.length; }
function replacedByCallerFinally (log) { try { return fails(log, 'c'); } finally { return 'replaced ' + log.length; } }
function caughtInSameFrame (log) { try { try { log.push('t'); null.boom(); } finally { log.push('inner finally'); } } catch (e) { log.push('caught'); } return log.length; }
function caughtAfterNativeCaller (log) {
  try { JSON.parse('[1]', (key, value) => key === '0' ? fails(log, 'd') : value); } catch (e) { log.push('caught ' + e.message); }
  return log.length;
}
function rejectedThroughPromise (log) { return new Promise(resolve => resolve(fails(log, 'e'))).catch(e => 'rejected ' + e.message + ' ' + log.length); }
function caughtFromArrayCallback (log) { try { [1, 2].forEach(i => { if (i === 2) failsCall(log, 'g'); }); } catch (e) { log.push('caught'); } return log.length; }
function caughtByInterpretedCaller (log) { debugger; try { failsDeep(log, 'i'); } catch (e) { log.push('caught ' + e.message); } return log.length; }
function replacedByInterpretedCaller (log) { debugger; try { return failsCall(log, 'j'); } finally { return 'replaced ' + log.length; } }
function uncaughtThroughFinallies (log) { let r; try { r = failsDeep(log, 'h'); } finally { log.push('caller finally'); } log.push('after ' + r); return r; }
function uncaughtOwnThrow (log) { try { log.push('t'); throw new Error('own'); } finally { log.push('finally'); } return 'after'; }
function uncaughtAfterStop (log) { debugger; let r; try { r = failsCall(log, 'k'); } finally { log.push('caller finally'); } return 'after ' + r; }
export const scenarios = {
  caughtByCaller: log => caughtByCaller(log),
  caughtTwoFramesUp: log => caughtTwoFramesUp(log),
  replacedByCallerFinally: log => replacedByCallerFinally(log),
  caughtInSameFrame: log => caughtInSameFrame(log),
  caughtAfterNativeCaller: log => caughtAfterNativeCaller(log),
  rejectedThroughPromise: log => rejectedThroughPromise(log),
  caughtFromArrayCallback: log => caughtFromArrayCallback(log),
  caughtByInterpretedCaller: log => caughtByInterpretedCaller(log),
  replacedByInterpretedCaller: log => replacedByInterpretedCaller(log),
  uncaughtThroughFinallies: log => uncaughtThroughFinallies(log),
  uncaughtOwnThrow: log => uncaughtOwnThrow(log),
  uncaughtAfterStop: log => uncaughtAfterStop(log),
  caughtInScenario: log => { try { try { log.push('t'); null.boom(); } finally { log.push('finally'); } } catch (e) { log.push('caught'); } return log.length; },
  uncaughtInScenario: log => { try { log.push('t'); throw new Error('own'); } finally { log.push('finally'); } }
};
