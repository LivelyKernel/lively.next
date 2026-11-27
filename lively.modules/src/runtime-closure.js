import { string } from 'lively.lang';

/**
 * Define `name` on `mapping` as an accessor of a binding cell `{kind, initialized, value}`.
 * Checked accessors raise the TDZ and const errors themselves; cells that view a native
 * binding are left unchecked because that binding raises them.
 */
export function defineBindingCell(mapping, name, cell, {checked = true, configurable = false} = {}) {
  const ensureInitialized = () => {
    if (checked && !cell.initialized) throw new ReferenceError("Cannot access '" + name + "' before initialization");
  };
  return Object.defineProperty(mapping, name, {enumerable: true, configurable,
    get() { ensureInitialized(); return cell.value; },
    set(value) {
      ensureInitialized();
      if (checked && cell.kind === 'const') throw new TypeError('Assignment to constant variable.');
      cell.value = value;
    }});
}

/** Record on `func` the receiver and `arguments` of an arrow that uses them (`captures.this`/`.arguments`). */
export function defineLexicalCaptures(func, captures, receiver, args) {
  if (captures.this) Object.defineProperty(func, '_lexicalThis', {value: receiver, configurable: true, writable: true});
  if (captures.arguments) Object.defineProperty(func, '_lexicalArguments', {value: args, configurable: true, writable: true});
}

/** The module id of the class `cls`, and whether the module recorder that `serializer` reads holds `cls` under its name. */
function classReference(cls, serializer) {
  const meta = cls?.[Symbol.for('lively-module-meta')];
  const moduleId = meta?.package?.name ? string.joinPath(meta.package.name, meta.pathInPackage) : meta?.pathInPackage;
  return {moduleId, stable: !!moduleId && !!cls.name && serializer.getModuleRecorder(moduleId)[cls.name] === cls};
}

function saveDeclaringClass(pool) {
  const serializer = pool.expressionSerializer;
  const cls = this.value, {moduleId, stable} = classReference(cls, serializer);
  // The save fails, also of a debugger frame, whose values that cannot be saved otherwise restore as undefined.
  if (!stable) throw Object.assign(new Error('Cannot save super callback: declaring class ' + (cls?.name || '<anonymous>') + ' has no stable module reference (' + (moduleId || 'unknown module') + ')'), {[Symbol.for('lively-serialize-refusal')]: true});
  const expression = serializer.exprStringDecode(serializer.getExpressionForFunction(cls));
  const helperModule = 'lively.context/lib/exception.js';
  return {...expression, __expr__: '__restoreDeclaringClassCell(' + expression.__expr__ + ')',
    bindings: {...expression.bindings, [helperModule]: [...(expression.bindings[helperModule] || []), {exported: 'declaringClassCell', local: '__restoreDeclaringClassCell'}]}};
}

/**
 * Keep a declaring class reference stable when a closure or a frame is saved. A class that its module recorder does
 * not hold under its name, such as a class defined in a function, has no such reference (see unsavedClass).
 */
export function declaringClassCell(declaringClass) {
  return {kind: 'const', initialized: true, value: declaringClass, __serialize__: saveDeclaringClass};
}

/**
 * The class and the module id of the declaring-class cell `cell` (see declaringClassCell) when saved code cannot refer
 * to that class through `serializer`, and undefined otherwise.
 */
export function unsavedClass(cell, serializer) {
  if (cell?.__serialize__ !== saveDeclaringClass) return;
  const {moduleId, stable} = classReference(cell.value, serializer);
  return stable ? undefined : {cls: cell.value, moduleId};
}
