// Control flow. Each scenario is self-contained and also runs through run(); `log` collects effects.
export const scenarios = {
  // scopes, temporal dead zone, block functions, Annex B
  bodyConstInFunction: log => { const k = 2; function g () { return k; } debugger; return g(); },
  blockFunction: log => { if (true) { const k = 2; function g () { return k; } debugger; return g(); } },
  annexB: log => { const before = typeof h; debugger; { function h () { return 1; } } return [before, typeof h]; },
  annexBInStrict: log => {
    function g () { 'use strict'; const inner = function () { { function blk () {} } return typeof blk; }; return inner(); }
    debugger;
    return g();
  },
  loopFunctionDeclaration: log => {
    const out = [];
    for (let i = 0; i < 2; i++) { function g () { return i; } if (i === 0) debugger; out.push(g()); }
    return out;
  },
  scopeAfterThrow: log => { let x = 'outer'; debugger; try { { let x = 'inner'; null.boom(x); } } catch (e) { log.push(x); } return x; },
  typeofUndeclared: log => { debugger; const r = [typeof nope, 2 * 3]; if (typeof nope === 'undefined') log.push('a'); return r; },
  temporalDeadZone: log => { debugger; try { log.push(later); } catch (e) { log.push(e.name); } let later = 1; return later; },
  // try, catch, finally
  finallyBeforeOuterCatch: log => {
    debugger;
    try { try { null.boom(); } finally { log.push('f'); } } catch (e) { log.push('c'); }
    return log.length;
  },
  finallyOverridesThrow: log => { const f = () => { try { throw new Error('t'); } finally { return 'f'; } }; debugger; return f(); },
  finallyAfterReturn: log => { const f = () => { try { log.push('try'); debugger; return 'r'; } finally { log.push('finally'); } }; return f(); },
  tryFinallyInLoop: log => {
    debugger;
    for (let i = 0; i < 2; i++) { try { if (i === 0) throw new Error('e'); log.push('ok'); } catch (e) { log.push('caught'); continue; } finally { log.push('fin'); } }
    return log.length;
  },
  stopInCatch: log => { try { throw new Error('x'); } catch (e) { debugger; log.push(e.message); } return log.length; },
  catchContinue: log => {
    let n = 0;
    for (let i = 0; i < 3; i++) { try { if (i === 1) throw i; n++; } catch (e) { debugger; log.push(e); continue; } log.push('after' + i); }
    return n;
  },
  catchBreak: log => { let e = 'outer'; while (true) { try { throw 'inner'; } catch (e) { debugger; log.push(e); break; } } return e; },
  catchClosures: log => {
    const fs = [];
    try { throw 1; } catch (e) { fs.push(() => e); }
    try { throw 2; } catch (e) { fs.push(() => e); }
    debugger;
    return fs.map(f => f());
  },
  catchClosuresInLoop: log => {
    const fs = [];
    for (let i = 0; i < 3; i++) { try { throw new Error('e' + i); } catch (err) { fs.push(() => err.message); } }
    debugger;
    return fs.map(f => f());
  },
  stopInCatchClosure: log => {
    const fs = [];
    for (let i = 1; i < 3; i++) { try { throw i; } catch (e) { fs.push(() => { debugger; return e; }); } }
    return [fs[0](), fs[1]()];
  },
  nestedCatch: log => {
    try { throw 'a'; } catch (x) { try { throw 'b'; } catch (y) { debugger; log.push(x + y); } log.push(x); }
    return log.length;
  },
  catchPattern: log => { try { throw { a: 1, b: [2, 3] }; } catch ({ a, b: [c, d] }) { debugger; return [a, c, d]; } },
  catchWithoutBinding: log => { let r = 0; debugger; try { throw 1; } catch { r = 2; } return r; },
  catchAssignsParameter: log => { let f; try { throw 1; } catch (e) { f = () => e; debugger; e = 2; } return f(); },
  calleeThrowsToCaller: log => {
    const child = () => { debugger; throw new Error('x'); };
    try { child(); } catch (e) { log.push('caught ' + e.message); }
    return log.length;
  },
  caughtErrorsInLoop: log => {
    let n = 0;
    debugger;
    for (const s of ['{', '1', '[']) { try { JSON.parse(s); n++; } catch (e) { log.push(e.name); } }
    return n;
  },
  throwNull: log => { debugger; try { throw null; } catch (e) { return e; } },
  uncaughtError: log => { debugger; log.push('before'); null.boom(); },
  uncaughtValue: log => { debugger; throw 'plain'; },
  // loops and labels
  ifElse: log => { let r = 0; debugger; if (r > 0) { r = 1; } else if (r === 0) { r = 2; } else { r = 3; } return r; },
  loopContinue: log => { let r = 0; debugger; for (let i = 0; i < 3; i++) { if (i % 2) continue; r += i; } return r; },
  doWhile: log => { let n = 0; debugger; do { n++; } while (n < 3); return n; },
  whileTrue: log => { let s = 0; debugger; let i = 0; while (true) { if (i++ > 2) break; s += i; } return s; },
  forIn: log => { let r = ''; debugger; for (const k in { a: 1, b: 2 }) { r += k; } return r; },
  forInAssignedKey: log => { const out = []; for (var k in { a: 1, b: 2 }) { k += '!'; debugger; out.push(k); } return out; },
  forInMemberKey: log => { const o = {}, out = []; for (o.k in { a: 1, b: 2 }) { debugger; out.push(o.k); } return out; },
  forOfEntries: log => { const r = []; debugger; for (const [k, v] of Object.entries({ a: 1, b: 2 })) { r.push(k + v); } return r; },
  labels: log => {
    let r = 0;
    debugger;
    outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue outer; if (i === 2) break outer; r += 1; } }
    return r;
  },
  labeledBlock: log => { blk: { log.push(1); debugger; if (log.length) break blk; log.push(2); } return log.length; },
  loopClosures: log => { const reads = []; for (let i = 0; i < 3; i++) { reads.push(() => i); if (i === 1) debugger; } return reads.map(r => r()); },
  forOfClosures: log => { const fns = []; for (const x of [1, 2]) { fns.push(() => x * 3); debugger; } return fns.map(f => f()); },
  forOfBreakCloses: log => {
    const items = { [Symbol.iterator] () { let i = 0; return { next: () => ({ value: i++, done: i > 3 }), return: () => { log.push('closed'); return {}; } }; } };
    for (const v of items) { debugger; if (v === 1) break; }
    return log.length;
  },
  // switch
  switchCase: log => { let r; debugger; switch (2) { case 1: r = 1; break; case 2: r = 2; } return r; },
  switchDefault: log => { let r = 0; debugger; switch (3) { case 1: r = 1; break; case 2: r = 2; break; default: r = 9; } return r; },
  switchFallthrough: log => { const s = 'b'; let r; debugger; switch (s) { case 'a': case 'b': r = 'ab'; break; case 'c': r = 'c'; } return r; },
  switchMiddleDefault: log => {
    for (const x of [1, 2, 3]) { debugger; switch (x) { case 1: log.push('a'); default: log.push('d'); case 2: log.push('b'); break; case 3: log.push('c'); } }
    return log.length;
  },
  switchInForOf: log => {
    let r = 0;
    for (const k of ['x', 'y']) { debugger; switch (k) { case 'x': r += 1; break; case 'y': r += 10; break; } }
    return r;
  },
  switchInForLet: log => {
    for (let i = 0; i < 2; i++) { debugger; switch (i) { case 0: log.push('a'); break; default: log.push('d'); } }
    return log.length;
  },
  switchInWhile: log => {
    let n = 0, s = '';
    while (n < 4) { debugger; switch (n) { case 0: n += 1; s += '0'; break; case 2: n += 1; s += '2'; continue; default: n += 1; s += 'd'; } s += '|'; }
    return s;
  },
  switchNested: log => {
    for (let i = 0; i < 2; i++) { switch (i) { case 0: debugger; switch (i + 1) { case 1: log.push('n1'); break; default: log.push('nd'); } log.push('after'); break; default: log.push('d' + i); } }
    return log.length;
  },
  switchLabels: log => {
    outer: for (let i = 0; i < 4; i++) { switch (i % 2) { case 0: debugger; if (i === 2) continue outer; log.push('even' + i); break; case 1: log.push('odd' + i); if (i === 3) break outer; } log.push('end' + i); }
    return log.length;
  },
  switchLexical: log => {
    const fns = [];
    for (const k of ['x', 'y']) { switch (k) { case 'x': { let v = 1; debugger; fns.push(() => v); break; } case 'y': { let v = 2; fns.push(() => v); } } }
    return fns.map(f => f());
  },
  switchCaseDeclarations: log => {
    let r;
    debugger;
    switch (1) { case 1: let y = 'a'; const f = () => y; function g () { return 'g'; } r = f() + g(); break; case 2: y = 'b'; }
    return r;
  },
  switchReturn: log => {
    const f = k => { switch (k) { case 1: debugger; return 'one'; case 2: return 'two'; default: return 'none'; } };
    return [f(1), f(2), f(3)];
  },
  switchCaseCalls: log => {
    const key = k => k;
    let r = 0;
    debugger;
    switch (key(3)) { case key(1): r += 1; break; case key(2): r += 2; break; case key(3): r += 3; case key(4): r += 4; break; default: r += 100; }
    return r;
  },
  switchStopInDiscriminant: log => {
    const stopper = v => { debugger; return v; };
    let r = '';
    switch (stopper('b')) { case 'a': r = 'A'; break; case 'b': r = 'B'; break; }
    return r;
  },
  switchStopInCaseTest: log => {
    const stopper = v => { debugger; return v; };
    for (let x = 0; x < 3; x++) { switch (x) { case stopper(0): log.push('zero'); break; case stopper(1): log.push('one'); break; default: log.push('other'); } }
    return log.length;
  },
  // generators and iterator close
  generatorForOf: log => { const g = function * () { yield 1; yield 2; }; debugger; const r = []; for (const v of g()) r.push(v); return r; },
  stopInGenerator: log => { function * g () { debugger; yield 1; yield 2; } const out = []; for (const v of g()) out.push(v); return out; },
  stopInDelegatedGenerator: log => {
    function * inner () { yield 1; debugger; yield 2; }
    function * outer () { yield 0; yield * inner(); yield 3; }
    const out = [];
    for (const v of outer()) out.push(v);
    return out;
  },
  generatorReturnRunsFinally: log => {
    function * g () { try { yield 1; yield 2; } finally { log.push('fin'); } }
    const it = g();
    it.next();
    debugger;
    return [it.return(5), log.length];
  },
  generatorDestructuring: log => { function * g () { yield 1; yield 2; yield 3; } debugger; const [a, b] = g(); return [a, b]; },
  spreadOfStoppingGenerator: log => { function * g () { debugger; yield 1; yield 2; } return [...g()]; },
  iteratorCloseOnThrow: log => {
    const items = { [Symbol.iterator] () { let i = 0; return { next: () => ({ value: i++, done: false }), return: () => { log.push('ret'); return {}; } }; } };
    const o = { set p (v) { throw new Error('setter'); } };
    debugger;
    try { [o.p] = items; } catch (e) { log.push(e.message); }
    return log.length;
  },
  // async functions
  awaitInLoop: async log => { const acc = []; for (let i = 0; i < 2; i++) { acc.push(await Promise.resolve(i)); debugger; } return acc; },
  awaitInTryFinally: async log => { try { debugger; await null; log.push('after'); return 'r'; } finally { log.push('fin'); } },
  awaitRejection: async log => { debugger; try { await Promise.reject(new Error('no')); } catch (e) { return 'caught ' + e.message; } },
  stopInAwaitedCallee: async log => {
    const f = async x => { await null; debugger; return x + 1; };
    const r = await f(1);
    log.push('after');
    return r;
  },
  asyncCallOrder: async log => {
    const f = async () => { log.push('f1'); await null; log.push('f2'); };
    debugger;
    const p = f();
    log.push('caller');
    await p;
    return log.length;
  }
};
