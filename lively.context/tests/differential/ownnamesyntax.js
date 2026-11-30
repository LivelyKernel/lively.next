// Top-level functions that refer to themselves by their name, in a module with syntax that lively.ast does not read:
// a regular expression with the d flag, a class static block and a private brand check.
const indices = /a(b)/d;
class Holder { static { this.z = 1; } #p = 1; static has (o) { return #p in o; } }
const pingTarget = new EventTarget();
let pings = 0;
function onPing () { pings++; pingTarget.removeEventListener('ping', onPing); }
function counted () { counted.calls = (counted.calls || 0) + 1; return counted.calls; }
function selfReference () { return selfReference; }

export const scenarios = {
  selfRemovingListener: log => {
    pings = 0;
    pingTarget.addEventListener('ping', onPing);
    pingTarget.dispatchEvent(new Event('ping'));
    pingTarget.dispatchEvent(new Event('ping'));
    return pings;
  },
  functionOwnState: log => { counted.calls = 0; counted(); counted(); return [counted.calls, counted()]; },
  ownNameIdentity: log => selfReference() === selfReference,
  newerSyntax: log => [indices.exec('ab').indices[1], Holder.z, Holder.has(new Holder()), Holder.has({})],
  ownNamesAfterStop: log => { debugger; return [selfReference() === selfReference, counted.calls = 0, counted(), counted.calls]; }
};
