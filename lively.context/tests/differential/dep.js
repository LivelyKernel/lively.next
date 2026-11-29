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
/** Calls the change hooks of `morph` and of its owners inside a try/catch, as informMorph in lively.morphic/changes.js does. */
function informMorph (change, morph) {
  try {
    morph.onChange(change);
    morph.log.push('signal ' + change.prop);
    for (let owner = morph.owner; owner; owner = owner.owner) owner.onSubmorphChange(change, morph);
  } catch (err) {
    morph.log.push('informMorph caught ' + (err instanceof Error ? err.name + ': ' + err.message : 'non-error ' + String(err)));
  }
}
/**
 * A morph shaped like those of lively.morphic: its extent setter records the change and informs the morph and its
 * owners (see informMorph), its width setter calls a hook without a try/catch, its items setter passes a hook to
 * forEach, and its getters ask an overridable method and read an overridable property.
 */
export class NativeMorph {
  constructor (log, name) { this.log = log; this.name = name; this.props = { extent: 0 }; this.owner = null; }
  addMorph (morph) { morph.owner = this; return morph; }
  get extent () { return this.props.extent; }
  set extent (value) {
    const change = { prop: 'extent', value };
    this.props.extent = value;
    informMorph(change, this);
    this.log.push('dirty ' + this.name);
  }
  get width () { return this.props.width; }
  set width (value) { this.props.width = value; this.onResize(value); this.log.push('resized ' + this.name); }
  set items (values) { this.props.items = values; values.forEach(this.onItem, this); this.log.push('items ' + this.name); }
  onItem (item) {}
  onResize (width) {}
  onChange (change) { this.log.push('base change ' + this.name); }
  onSubmorphChange (change, morph) { this.log.push('base submorph change ' + this.name); }
  get label () { return 'label:' + this.labelText(); }
  labelText () { return this.name; }
  get title () { return 'title:' + this.caption; }
  get caption () { return this.name; }
}
