// A module without interception that the fixtures import.
import { signal } from 'lively.bindings';
export let depCount = 0;
export function bump (n = 1) { depCount = depCount + n; return depCount; }
export function reset () { depCount = 0; }
export class Base { constructor (name) { this.name = name; } hello () { return 'hello ' + this.name; } }
export const util = { twice: x => x * 2 };
/** Calls `callback` for each item, as uninstrumented library code does. */
export function each (items, callback) { const out = []; for (const item of items) out.push(callback(item)); return out; }
/** Reads the fill of `morph` in each of `frames` frames, as the renderer of lively.morphic reads the fill of a dirty morph. */
export function renderFrames (morph, frames) { const fills = []; for (let frame = 0; frame < frames; frame++) fills.push(morph.fill); return fills; }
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
/** How a catch clause logs the value `err` that it receives. */
const caught = err => err instanceof Error ? err.name + ': ' + err.message : 'non-error ' + String(err);
/** Calls the change hooks of `morph` and of its owners inside a try/catch, as informMorph in lively.morphic/changes.js does. */
function informMorph (change, morph) {
  try {
    morph.onChange(change);
    morph.log.push('signal ' + change.prop);
    for (let owner = morph.owner; owner; owner = owner.owner) owner.onSubmorphChange(change, morph);
  } catch (err) {
    morph.log.push('informMorph caught ' + caught(err));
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
/** A morph whose onChange reads its caption, as uninstrumented hooks read overridable properties. */
export class ReadingMorph extends NativeMorph {
  onChange (change) { this.log.push('reads ' + this.caption); }
}
/**
 * The source of lively.bindings connections from its data property `value`, whose world logs the errors of the
 * connection updates, as lively.bindings passes them to the world of a morph.
 */
export class NativeSource {
  constructor (log) { this.log = log; this.value = 0; }
  world () { return { logError: err => this.log.push('logged ' + caught(err)) }; }
}
/** Gives `object` an own accessor `key` that forwards to the accessor `key` of its prototype, as observing wrappers do. */
export function forwardAccessor (object, key) {
  const { get, set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(object), key);
  Object.defineProperty(object, key, { get () { return get.call(this); }, set (v) { set.call(this, v); }, configurable: true });
  return object;
}
/** A source whose value setter signals 'changed' to its lively.bindings connections, as widget setters signal. */
export class NativeSignaler extends NativeSource {
  get value () { return this._value; }
  set value (v) { this._value = v; signal(this, 'changed', v); }
}
/** A list whose item setters read the label of each item inside a try/catch, with map or with an indexed loop, as list morphs render their items. */
export class NativeList {
  constructor (log) { this.log = log; this.count = 0; }
  set items (items) { this.render(() => items.map(item => item.label)); }
  set itemsLoop (items) { this.render(() => { const labels = []; for (let i = 0; i < items.length; i++) labels.push(items[i].label); return labels; }); }
  render (labels) {
    try { this.count = labels().length; this.log.push('rendered ' + this.count); } catch (err) { this.log.push('list caught ' + caught(err)); }
  }
}
