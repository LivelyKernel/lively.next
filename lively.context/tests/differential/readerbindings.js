// Native iterations (a spread, Array.from, a destructuring, a natively running for…of method) and a debugged for…of
// loop of a generator that the debugger interprets and that calls a closure with a debugger statement whose variables
// only the desktop scope reader supplies, created by `new Function`; a closure that debugged code creates needs no
// reader.
const readerClosure = log => globalThis.Function('log', 'return function scale (x) { debugger; log.push(x); return x * 10; }')(log);
function * scaled (items, f) {
  if (items.never) debugger;
  for (const x of items) yield f(x);
}
function collect (iterable) {
  const out = [];
  for (const value of iterable) out.push(value);
  return out;
}

export const scenarios = {
  spreadReaderClosure: log => [...scaled([1, 2], readerClosure(log))],
  arrayFromReaderClosure: log => Array.from(scaled([1, 2], readerClosure(log))),
  destructureReaderClosure: log => { const [first, second] = scaled([1, 2], readerClosure(log)); return [first, second]; },
  nativeLoopReaderClosure: log => collect(scaled([1, 2], readerClosure(log))),
  debuggedLoopReaderClosure: log => {
    if (log.never) debugger;
    const out = [];
    for (const value of scaled([1, 2], readerClosure(log))) out.push(value);
    return out;
  },
  spreadDebuggedClosure: log => [...scaled([1, 2], x => { if (log.never) debugger; log.push(x); return x * 10; })]
};
