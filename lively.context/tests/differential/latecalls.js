// Closures that a scenario creates and calls once and that native code, such as a timer, a promise callback, a
// lively.bindings connection or a conversion, calls again after that call returned; the debugger interprets them in the
// interpreted entry and after a restore. Async closures and async functions that a stopped frame holds and calls, also
// after a save and restore.
import { connect } from 'lively.bindings';
import { later } from './dep.js';

function makeAsync (log) { return async x => { log.push('run ' + x); await null; log.push('ran ' + x); return x * 2; }; }

export const scenarios = {
  closureCalledThenByTimer: log => { const h = () => { log.push('h ' + log.length); if (log.length > 1) debugger; return log.length; }; h(); return later(h); },
  closureCalledThenByPromiseCallback: log => {
    const h = () => { log.push('h ' + log.length); if (log.length > 1) debugger; return log.length; };
    h();
    return Promise.resolve().then(h);
  },
  loopClosureCalledThenByTimer: log => {
    const handlers = [];
    for (const k of [1, 2]) handlers.push(() => { log.push('handler ' + k); if (log.length > 2) debugger; log.push('done ' + k); return k * 10; });
    handlers[0]();
    return later(handlers[0]);
  },
  connectedHandlerCalledThenByChange: log => {
    const view = { label: '' }, model = { value: 0 };
    const refresh = value => { view.label = 'value ' + value; log.push(view.label); if (value > 1) debugger; log.push('shown ' + value); return view.label; };
    refresh(model.value);
    connect(model, 'value', { refresh }, 'refresh');
    return later(() => { model.value = 2; return view.label; });
  },
  closureCalledThenConverted: log => {
    const v = { n: 4 };
    v.toString = () => { log.push('arrow ' + v.n); debugger; return 'v' + v.n; };
    debugger;
    return [v.toString(), `${v}`];
  },
  asyncClosureAcrossStop: log => { const f = makeAsync(log); debugger; return [f(1) instanceof Promise, log.push('caller')]; },
  asyncClosureThenAcrossStop: log => { const f = makeAsync(log); debugger; return f(2).then(v => [v, log.length]); },
  awaitedAsyncClosureAcrossStop: async log => { const f = makeAsync(log); debugger; return [await Promise.all([f(3), log.push('caller')]), log.length]; },
  asyncDeclarationAcrossStop: log => {
    async function load (x) { log.push('load ' + x); await null; log.push('loaded ' + x); return x + 1; }
    debugger;
    return [load(3) instanceof Promise, log.push('caller')];
  }
};
