// Results that a world snapshot saves without a debugger open: data, and closures that module code creates next to
// locals that cannot be saved. The debugger statement in `dormant` makes the module intercepted.
import { util } from './dep.js';

export function dormant () { debugger; }

function makeRows (n) { const rows = []; for (let i = 0; i < n; i++) rows.push({ label: 'r' + i, onSelect: () => 'selected ' + i }); return rows; }
function nextToPromise () { const loading = Promise.resolve(1); return { label: 'p', onFire: () => 'fire', loading: typeof loading }; }
function nextToProxy () { const guarded = new Proxy({}, { get () { throw new Error('get'); }, ownKeys () { throw new Error('keys'); } }); return { check: () => typeof guarded }; }
function nextToTimer () { const timer = setTimeout(() => {}, 0); clearTimeout(timer); return { onTick: () => 'tick' }; }
function capturingImport () { const twice = util.twice; return { cb: () => twice(2) }; }
class Panel { constructor (records) { this.items = records.map(record => ({ record, onSelect: () => this.show(record) })); } show (r) { return r; } }

export const scenarios = {
  plainData: log => ({ a: [1, { b: 'c' }], d: new Date(0).getTime(), e: null }),
  closureRows: log => makeRows(3),
  closureNextToPromise: log => nextToPromise(),
  closureNextToProxy: log => nextToProxy(),
  closureNextToTimer: log => nextToTimer(),
  closureCapturingImport: log => capturingImport(),
  methodClosures: log => new Panel(['a', 'b']).items
};
