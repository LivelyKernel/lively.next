// Exceptions after a stop that pass through finally blocks, for…of loops, generators, native callers,
// getters, constructors and recursion, caught by debugged callers or leaving the computation.
class Res {
  constructor (log, name) { this.log = log; this.name = name; }
  use (fail) { try { if (fail) throw new Error('use ' + this.name); return 'used ' + this.name; } finally { this.log.push('release ' + this.name); } }
}
class Strict { constructor (v) { if (v < 0) throw new Error('negative'); this.v = v; } }

export const scenarios = {
  stopThenThrowInForOfClosesNativeGenerator: log => {
    function * g () { try { yield 1; yield 2; } finally { log.push('closed'); } }
    debugger;
    for (const x of g()) { log.push('x' + x); if (x === 1) throw new Error('in loop'); }
    return 'no';
  },
  stopThenThrowInForOfClosesNativeGeneratorCaught: log => {
    function * g () { try { yield 1; yield 2; } finally { log.push('closed'); } }
    debugger;
    try { for (const x of g()) { log.push('x' + x); if (x === 1) throw new Error('in loop'); } } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopThenThrowInForOfOfInterpretedGenerator: log => {
    function * g () { if (false) debugger; try { yield 1; yield 2; } finally { log.push('closed'); } }
    debugger;
    for (const x of g()) { log.push('x' + x); if (x === 1) throw new Error('in loop'); }
    return 'no';
  },
  stopThenThrowInCalleeForOf: log => {
    function * g () { try { yield 1; yield 2; } finally { log.push('closed'); } }
    const walk = () => { for (const x of g()) { if (x === 2) throw new Error('walk ' + x); log.push('x' + x); } };
    debugger;
    try { walk(); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopThenThrowInsideFinallyReplacesPassing: log => {
    debugger;
    try { throw new Error('a'); } finally { log.push('f'); throw new Error('b'); }
  },
  stopThenNonErrorThroughFinally: log => {
    debugger;
    try { throw 'str'; } finally { log.push('f'); }
  },
  stopThenNonErrorCaughtByCaller: log => {
    const f = () => { try { throw { code: 7 }; } finally { log.push('f'); } };
    debugger;
    try { f(); } catch (e) { return 'code ' + e.code + ' ' + log.length; }
  },
  stopThenRecursionUnwindsThroughFinally: log => {
    const f = n => { if (n === 0) throw new Error('deep'); try { return f(n - 1); } finally { log.push('f' + n); } };
    debugger;
    try { return f(3); } catch (e) { return e.message + ' ' + log.length; }
  },
  stopThenRecursionUnwindsThroughFinallyUncaught: log => {
    const f = n => { if (n === 0) throw new Error('deep'); try { return f(n - 1); } finally { log.push('f' + n); } };
    debugger;
    return f(3);
  },
  stopThenThrowInForEachCaught: log => {
    debugger;
    try { [1, 2, 3].forEach(x => { log.push(x); if (x === 2) throw new Error('fe'); }); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopThenThrowInMapForEachCaught: log => {
    debugger;
    try { new Map([[1, 'a'], [2, 'b']]).forEach((v, k) => { log.push(v); if (k === 1) throw new Error('mfe'); }); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopThenThrowInMapForEachUncaught: log => {
    debugger;
    new Map([[1, 'a']]).forEach(() => { throw new Error('mfe2'); });
    return 'no';
  },
  stopThenGetterThrowsCaught: log => {
    const o = { get v () { try { throw new Error('g'); } finally { log.push('gf'); } } };
    debugger;
    try { return o.v; } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopThenModuleClassThrowsInConstructor: log => {
    debugger;
    try { return new Strict(-1).v; } catch (e) { return 'caught ' + e.message; }
  },
  stopThenModuleMethodFinallyThrowsUncaught: log => {
    const r = new Res(log, 'db');
    debugger;
    return r.use(true);
  },
  stopThenModuleMethodFinallyThrowsCaught: log => {
    const r = new Res(log, 'db');
    debugger;
    try { return r.use(true); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopInMethodThenItThrows: log => {
    const r = { log, name: 'x', use (fail) { try { debugger; if (fail) throw new Error('use ' + this.name); return 'ok'; } finally { this.log.push('rel'); } } };
    const out = [];
    try { out.push(r.use(true)); } catch (e) { out.push('caught ' + e.message); }
    return out;
  },
  stopThenCallThrowsThroughApply: log => {
    function f (a) { try { throw new Error('ap ' + a); } finally { log.push('af'); } }
    debugger;
    try { return f.apply(null, [1]); } catch (e) { return 'caught ' + e.message + ' ' + log.length; }
  },
  stopThenBoundThrows: log => {
    const o = { n: 'b', m () { throw new Error('bound ' + this.n); } };
    const b = o.m.bind(o);
    debugger;
    try { return b(); } catch (e) { return 'caught ' + e.message; }
  },
  stopThenThrowInSortComparatorCaught: log => {
    debugger;
    try { return [3, 1, 2].sort((a, b) => { if (a === 2 || b === 2) throw new Error('cmp'); return a - b; }); } catch (e) { return 'caught ' + e.message; }
  },
  stopThenJsonReviverThrowsCaught: log => {
    debugger;
    try { return JSON.parse('{"a":1}', (k, v) => { if (k === 'a') throw new Error('rev'); return v; }); } catch (e) { return 'caught ' + e.message; }
  },
  stopThenThrowInPromiseExecutor: async log => {
    debugger;
    try { return await new Promise(() => { throw new Error('exec'); }); } catch (e) { return 'caught ' + e.message; }
  },
  stopThenAwaitInLoopRejectsWithFinally: async log => {
    const fail = n => new Promise((resolve, reject) => setTimeout(() => n === 2 ? reject(new Error('r' + n)) : resolve(n), 0));
    debugger;
    const out = [];
    try { for (let i = 1; i < 4; i++) { try { out.push(await fail(i)); } finally { log.push('f' + i); } } } catch (e) { out.push('caught ' + e.message); }
    return out;
  },
  stopInsideAsyncThenThrowNoAwait: async log => {
    const inner = async () => { debugger; throw new Error('sync part'); };
    try { await inner(); } catch (e) { return 'caught ' + e.message; }
  },
  stopInsideAsyncThenThrowFireAndForget: async log => {
    const inner = async () => { debugger; throw new Error('ff'); };
    const p = inner();
    const r = await p.then(() => 'ok', e => 'rejected ' + e.message);
    return r;
  },
  stopInStepOverOfThrowingStatementCaughtInSameFrame: log => {
    const f = () => { throw new Error('same'); };
    try { debugger; f(); log.push('never'); } catch (e) { log.push('c'); } finally { log.push('fin'); }
    return log.length;
  },
  stopThenThrowInLabelledLoopWithFinally: log => {
    const out = [];
    debugger;
    try {
      outer: for (let i = 0; i < 2; i++) { for (let j = 0; j < 2; j++) { try { if (i === 1) throw new Error('ij'); out.push(i + '' + j); } finally { out.push('f' + i + j); } } }
    } catch (e) { out.push(e.message); }
    return out;
  }
};
