// Functions that the debugger interprets (for…of loops and generators with a debugger statement of their own)
// whose exceptions pass through their finally blocks to a rewritten caller that catches them; the stop comes after.
function walkAll (items, log) {
  if (log.never) debugger;
  for (const item of items) { try { if (item === 'bad') throw new Error('walk ' + item); log.push('ok ' + item); } finally { log.push('fin ' + item); } }
}
function * produce (log) {
  if (log.never) debugger;
  try { yield 1; throw new Error('produce'); } finally { log.push('produce fin'); }
}
export const scenarios = {
  interpretedCalleeFinallyCaughtByRewrittenCaller: log => {
    const b = () => { if (log.never) debugger; for (const x of [1]) { try { throw new Error('b' + x); } finally { log.push('cleanup'); } } };
    let r;
    try { b(); } catch (e) { r = 'caught ' + e.message + ' ' + log.length; }
    debugger;
    return r;
  },
  moduleInterpretedFunctionFinallyCaught: log => {
    let r;
    try { walkAll(['a', 'bad', 'c'], log); } catch (e) { r = 'caught ' + e.message + ' ' + log.length; }
    debugger;
    return r;
  },
  moduleInterpretedGeneratorFinallyCaught: log => {
    const it = produce(log);
    const out = [it.next().value];
    try { it.next(); } catch (e) { out.push('caught ' + e.message + ' ' + log.length); }
    debugger;
    return out;
  },
  interpretedCalleeFinallyCaughtTwoLevels: log => {
    const inner = () => { if (log.never) debugger; for (const x of [1]) { try { throw new Error('in' + x); } finally { log.push('f1'); } } };
    const middle = () => { try { inner(); } finally { log.push('f2'); } };
    let r;
    try { middle(); } catch (e) { r = 'caught ' + e.message + ' ' + log.length; }
    debugger;
    return r;
  },
  interpretedCalleeFinallyCaughtAfterStop: log => {
    const b = () => { if (log.never) debugger; for (const x of [1]) { try { throw new Error('b' + x); } finally { log.push('cleanup'); } } };
    debugger;
    try { b(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  }
};
