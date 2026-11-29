// A module without interception that the fixtures import.
export let depCount = 0;
export function bump (n = 1) { depCount = depCount + n; return depCount; }
export function reset () { depCount = 0; }
export class Base { constructor (name) { this.name = name; } hello () { return 'hello ' + this.name; } }
export const util = { twice: x => x * 2 };
/** Calls `callback` for each item, as uninstrumented library code does. */
export function each (items, callback) { const out = []; for (const item of items) out.push(callback(item)); return out; }
/** Calls `callback` from a timer and answers a promise of its result, as uninstrumented library code does. */
export function later (callback) { return new Promise(resolve => setTimeout(() => resolve(callback()), 0)); }
export default function defaultHelper (x) { return 'd' + x; }
// A module variable and a class named like globals of the browser and of Node.
let crypto = 'dep-crypto';
export function globalNames () { return crypto; }
export class Event { constructor (type) { this.type = 'dep:' + type; } }
// An export named like a global that compiled module code keeps out of the module recorder.
export function unescape (s) { return 'dep unescape ' + s; }
// A function that uses names that are neither module variables nor globals: an absent global and an undeclared function.
export function guardedLookup (name) {
  try { return lvDiffUndeclaredDep(name); } catch (error) { return typeof lvDiffAbsentDep + ' ' + error.name + ' ' + name; }
}
