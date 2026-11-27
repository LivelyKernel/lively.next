// A module without interception that the fixtures import.
export let depCount = 0;
export function bump (n = 1) { depCount = depCount + n; return depCount; }
export function reset () { depCount = 0; }
export class Base { constructor (name) { this.name = name; } hello () { return 'hello ' + this.name; } }
export const util = { twice: x => x * 2 };
/** Calls `callback` for each item, as uninstrumented library code does. */
export function each (items, callback) { const out = []; for (const item of items) out.push(callback(item)); return out; }
export default function defaultHelper (x) { return 'd' + x; }
