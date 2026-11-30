// Parameters, locals, catch parameters and module variables named like the variables that rewritten code declares
// in each function.
import { util } from './dep.js';
const _ = { twice: x => x * 2 };
const lastNode = 'module lastNode';
function paramOnly (_) { return _ * 2; }
function paramTryFinally (_) { try { return _ * 2; } finally { } }
function localOnly () { const _ = 5; return _ * 2; }
function arrowReadsParam () { return [1, 2].map(_ => _ * 2); }
function moduleUnderscore (x) { return _.twice(x); }
function paramDebugging (debugging) { return debugging; }
function paramLastNode (lastNode) { return lastNode; }
function moduleLastNode () { return lastNode; }
function paramScope (_0, _1) { return [_0, _1]; }
function paramDefaults (_ = 'default', debugging = _ + '!') { return [_, debugging]; }
function restParam (..._) { return _.length; }
function readsArguments (_, lastNode) { return [arguments[0], arguments[1], arguments.length]; }
function catchUnderscore () { try { throw 3; } catch (_) { return _; } }
function importedUnderscore () { return util.twice(2); }
function stopper () { if (globalThis.lvDiff.never) debugger; }
export const scenarios = {
  underscores: log => { stopper(); return [paramOnly(4), paramTryFinally(4), localOnly(), arrowReadsParam(), moduleUnderscore(3)]; },
  paramDebugging: log => { stopper(); return paramDebugging('d'); },
  paramLastNode: log => { stopper(); return paramLastNode('l'); },
  moduleLastNode: log => { stopper(); return moduleLastNode(); },
  paramScope: log => { stopper(); return paramScope('a', 'b').map(v => typeof v === 'string' ? v : 'object'); },
  paramDefaults: log => { stopper(); return [paramDefaults(), paramDefaults('given'), restParam(1, 2, 3)]; },
  readsArguments: log => { stopper(); return readsArguments('u', 'l'); },
  catchUnderscore: log => { stopper(); return catchUnderscore(); },
  importedUnderscore: log => { stopper(); return importedUnderscore(); },
  destructuredUnderscore: log => (({ _ }) => _)({ _: 'destructured' }),
  methodParam: log => ({ m (_) { return _ + 1; } }).m(1),
  ownParameters: log => [(_ => _ * 3)(2), ((lastNode, debugging) => lastNode + debugging)('l', 'd')],
  stopAfterUnderscore: log => { const r = paramOnly(4); debugger; return [r, paramOnly(5), paramLastNode('after')]; }
};
