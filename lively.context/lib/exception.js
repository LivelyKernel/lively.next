/*global global, module*/
import { Scope, Frame, Function as AcornFunction, serializeManagedFunction, scopeOfFrameState, defineClosureSaving, stopsBeforeFinally } from "./interpreter.js";
import { getCurrentASTRegistry, inferFunctionNames } from "lively.context";
import { custom, query, escodegen, parseFunction, parseMethod, ReplaceVisitor, withMozillaAstDo } from "lively.ast";
import { addRecorderBindings, callAtNativeBoundary, isRecorderName } from './stackReification.js';
import { freeIdentifiers } from './lexical-captures.js';
import { defineBindingCell, defineLexicalCaptures } from '../../lively.modules/src/runtime-closure.js';
import { lowerClassMethod } from '../../lively.classes/class-to-function-transform.js';

let Global = typeof window !== "undefined" ? window : globalThis;
/**
 * The state of the debugger: what the functions of its modules record and look up later, such as the registries of
 * functions, closures, frames and saves, the keys of the properties that they define on such objects, and the native
 * methods that debug support replaces. A debugger module can run more than once: when the source of a bundled module
 * differs from its bundle, a fast-loaded world runs the module from source and runs its bundle chunk again, the module
 * over a frozen copy of its recorder, which holds the exports of the source module beside the other variables of the
 * bundled module (see recorderFor of the freezer runtime and revive of lively.modules), and the other modules of the
 * chunk over their recorders. Every copy and every run shares this object: the module variables that hold such state
 * are its properties, the other module variables hold code, constants and caches of the code that a copy compiles.
 */
const debuggerState = Global[Symbol.for('lively-debugger-state')] ||= {};
/** Whether module debugger interception is temporarily suppressed while collecting class property metadata. */
export function interceptionSuppressed() { return (debuggerState.suppressInterception || 0) > 0; }
const originalFunctionRefs = debuggerState.originalFunctionRefs ||= new WeakMap();
export const originalFunctions = {
  get(ast) { return originalFunctionRefs.get(ast)?.deref(); },
  set(ast, func) { originalFunctionRefs.set(ast, new WeakRef(func)); }
};
export const frameFunctions = debuggerState.frameFunctions ||= new WeakMap();
/** The first truthy `pick(frameState)` along the chain of a frame state and its parents. */
function findInFrameStates(state, pick) {
  for (; Array.isArray(state); state = state[2]) { const found = pick(state); if (found) return found; }
}
/** Recover function metadata from the invocation, rather than shared code. */
function frameFunction(state) { return findInFrameStates(state, state => frameFunctions.get(state)); }
export const capturedBindingMappings = debuggerState.capturedBindingMappings ||= new WeakSet();
/**
 * The distinct names of the free variables of the function `ast`, also those that only default values and computed
 * keys of patterns read, without the globals that lively.ast knows, unless `variables`, a set of the variables of the
 * function's module, has them. A function declaration binds its own name, as a function expression does.
 */
export function freeVariableNames(ast, variables) {
  const names = freeIdentifiers(ast.type === 'FunctionDeclaration' ? {...ast, type: 'FunctionExpression'} : ast).map(id => id.name);
  return [...new Set(names)].filter(name => !query.knownGlobals.includes(name) || variables?.has(name));
}
const lexicalBindings = debuggerState.lexicalBindings ||= new WeakMap();
const capturedScopes = debuggerState.capturedScopes ||= new WeakMap();

const suspendedComputations = debuggerState.suspendedComputations ||= new WeakSet();
const numberKey = Symbol.for('lively-computation-number');

/**
 * A new captured computation: a token that the continuations of one computation and the closures that its rewritten
 * and interpreted code creates share. The computation is suspended while a debugger holds one of its continuations
 * (see suspendComputation): only then do snapshots save the closures that it created. A computation that a call of the
 * module debugger or of a function without module starts for its caller has `passOn`: whether its exceptions reach
 * that caller as they are (see exceptionStops in interpreter.js). Computations are numbered in the order in which
 * they are created, under a symbol key, which snapshots leave out (see computationNumber).
 */
export function newComputation(passOn) {
  const number = debuggerState.computationCount = (debuggerState.computationCount || 0) + 1;
  return passOn === undefined ? {[numberKey]: number} : {passOn, [numberKey]: number};
}

/** The number of `computation` in the order of creation (see newComputation), Infinity for one that a restore created. */
export function computationNumber(computation) { return computation?.[numberKey] ?? Infinity; }

/** The number of the computation created last (see newComputation). */
export function lastComputationNumber() { return debuggerState.computationCount || 0; }

/** The computation that instrumented code runs in (see newComputation), or undefined. */
export function currentComputation() { return debuggerState.computation; }

/** Run `body` in `computation`, where no member assignment of rewritten code runs yet (see __lvAssigning). */
export function withComputation(computation, body) {
  const previous = debuggerState.computation, assigning = debuggerState.assigning;
  debuggerState.computation = computation;
  debuggerState.assigning = undefined;
  try { return body(); } finally { debuggerState.computation = previous; debuggerState.assigning = assigning; }
}

/**
 * Run `body`, the code that a call enters, without the marks of the member assignments that run around it (see
 * __lvAssigning).
 */
export function withoutAssignments(body) {
  const assigning = debuggerState.assigning;
  debuggerState.assigning = undefined;
  try { return body(); } finally { debuggerState.assigning = assigning; }
}

/**
 * Mark the property key `key` while a member assignment of rewritten code in the current computation assigns `value`
 * (see memberUpdate in rewriter.js), until __lvAssigned: a getter of debugged code that an uninstrumented setter
 * reads behind an earlier property with that key is a native caller's call (see isAccessorCall), as the setter that
 * lively.bindings installs on a connected instance reads the old value with the getter of the class before it assigns
 * and updates the connections. A key other than a string, a number or a symbol marks nothing.
 */
export function __lvAssigning(key, value) {
  (debuggerState.assigning ||= []).push(typeof key === 'number' ? String(key) : typeof key === 'string' || typeof key === 'symbol' ? key : undefined);
  return value;
}

/** The value `value` of a member assignment of rewritten code that has assigned (see __lvAssigning). */
export function __lvAssigned(value) {
  debuggerState.assigning?.pop();
  return value;
}

/** Mark `computation` suspended, as while a debugger holds one of its continuations, or (`suspended` false) settled. */
export function suspendComputation(computation, suspended = true) {
  if (!computation) return;
  if (suspended) suspendedComputations.add(computation);
  else suspendedComputations.delete(computation);
}

/** Whether a debugger holds a continuation of `computation` (see suspendComputation). */
export function isSuspendedComputation(computation) { return !!computation && suspendedComputations.has(computation); }

const runningCode = debuggerState.runningCode ||= new WeakMap();
/**
 * What runs of the current computation around the code that runs now, or undefined outside a computation: the number
 * of try statements of rewritten code and of boundaries that receive the exceptions of that code (`catching`, see
 * __lvCatching and passExceptionsOn), the interpreted frames that call it (`frames`, see withCallingFrame) and the
 * number of running functions of modules whose interception is enabled explicitly (`enabledFrames`, see
 * withDebugModule).
 */
export function runningCallers(computation = debuggerState.computation) {
  if (!computation) return undefined;
  let callers = runningCode.get(computation);
  if (!callers) runningCode.set(computation, callers = {catching: 0, frames: [], enabledFrames: 0});
  return callers;
}

/**
 * Enter (`delta` 1) or leave (-1) a try statement of rewritten code whose block, or whose block and catch clause,
 * receive the exceptions of the code that they run (see visitTryStatement in rewriter.js).
 */
export function __lvCatching(delta) {
  const callers = runningCallers();
  if (callers) callers.catching += delta;
}

/** Run `body`, whose exceptions a boundary of the computation passes on to its caller instead of stopping at them. */
export function passExceptionsOn(body) {
  __lvCatching(1);
  try { return body(); } finally { __lvCatching(-1); }
}

/** Run `body`, the call that the interpreted `frame` makes at its `callSite` to code that the interpreter does not run. */
export function withCallingFrame(frame, body) {
  const callers = frame && runningCallers();
  if (!callers) return body();
  callers.frames.push(frame);
  try { return body(); } finally { callers.frames.pop(); }
}

/** Whether a try statement of the code of the computation that runs around the code that runs now receives its exceptions. */
export function callersCatch() {
  const callers = runningCallers();
  return !!callers && (callers.catching > 0 || callers.frames.some(frame => frame.catchesExceptionAt(frame.callSite)));
}

/**
 * Whether the exception `e` that leaves a try statement of rewritten code, which its frame does not receive, stops the
 * computation before its finally block runs (see stopsBeforeFinally in interpreter.js): the frame then keeps its finally
 * blocks dormant and its position at the throw, as an interpreted frame does. Outside a computation it does not stop.
 */
export function __lvExceptionStops(e) {
  const unwind = e?.isUnwindException ? e : undefined, error = unwind ? unwind.error : e;
  return !!currentComputation() && !isControlSignal(error) && stopsBeforeFinally(error, unwind);
}

/**
 * Run `invoke`, a call of a function of `module`. While a function of a module whose interception is enabled
 * explicitly runs, it counts among the frames of its computation, and so it does for an exception that leaves it (see
 * exceptionStops in interpreter.js).
 */
export function withDebugModule(module, invoke) {
  const previous = debuggerState.executingDebugModule, callers = module?.explicitDebugging ? runningCallers() : undefined;
  debuggerState.executingDebugModule = module;
  if (callers) callers.enabledFrames++;
  try { return invoke(); } catch (error) {
    const unwind = error?.isUnwindException ? error : error?.unwindException;
    if (callers && unwind) unwind.leftEnabledModule = true;
    throw error;
  } finally {
    debuggerState.executingDebugModule = previous;
    if (callers) callers.enabledFrames--;
  }
}

const readableSources = debuggerState.readableSources ||= new WeakMap();
const loweredClassNames = ['__lively_classholder__', '__lively_class__', '__lively_superclass__'];
/**
 * What the compiled function `source` contains of the output of the module compiler for syntax that the debugger
 * does not run, or undefined: a lowered class, a lowered `import()` or `import.meta` (the `_context` of the module)
 * or a module binding that the recorder reads by a computed key.
 */
function compilerOutput(source) {
  let ast, found;
  try { ast = parseFunction(source); } catch (error) { if (error instanceof SyntaxError) return; throw error; }
  withMozillaAstDo(ast, null, (next, node) => {
    if (found) return;
    if (node.type === 'Identifier' && loweredClassNames.includes(node.name)) found = 'compiled class';
    else if (node.type === 'Identifier' && node.name === '_context') found = 'compiled import';
    else if (node.type === 'MemberExpression' && node.computed && node.object.type === 'Identifier' && isRecorderName(node.object.name))
      found = 'compiled module binding';
    else next();
  });
  return found;
}

/**
 * The source of `func` that the debugger compiles: its source in its module, or its compiled source when the
 * module source is syntax that lively.ast does not read, such as JSX. Compiled source with compiler output for
 * syntax that the debugger does not run (see compilerOutput) throws a SyntaxError, as source that the debugger
 * cannot read: the function runs natively.
 */
export function runtimeFunctionSource(func) {
  if (func[Symbol.for('lively-debug-function-source')]) return func[Symbol.for('lively-debug-function-source')];
  const meta = func[Symbol.for('lively-object-meta')];
  if (!func[Symbol.for('lively-debug-bindings')] || !meta) return func.toString();
  const source = meta.moduleSource.slice(meta.start, meta.end);
  if (!readableSources.has(meta)) {
    try { runtimeFunctionAst(func, {}, source); readableSources.set(meta, true); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; readableSources.set(meta, compilerOutput(func.toString()) || false); }
  }
  const readable = readableSources.get(meta);
  if (readable === true) return source;
  if (readable) throw new SyntaxError('The Lively debugger cannot run ' + readable + ' syntax');
  return func.toString();
}

// Module code reaches the class system of lively.classes through its recorder (see addRecorderBindings).
const classSystem = {type: 'Identifier', name: 'initializeES6ClassForLively'};
/**
 * The function of the class or object method `method` of module code, lowered as the class system lowers it. The code
 * that replaces `super` has the position of the written code that it stands for: a save keeps what a frame computed
 * in that code (see resumedComputations in interpreter.js), and a frame that resumes in the arguments of a `super(…)`
 * or `super.m(…)` call looks up the superclass method again, which a save does not keep (see accept in interpreter.js).
 */
export function lowerWrittenMethod(method) { return lowerClassMethod(method, {functionNode: classSystem}); }

/**
 * The function of `func` that the debugger compiles, parsed by lively.ast with `options` from `source` (see
 * runtimeFunctionSource), with positions in `source`. A class or object method as written in its module, which starts
 * at its key, parses as a member of a class that declares the private names `lively-debug-private-names` of `func`,
 * and is lowered by lowerWrittenMethod.
 */
export function runtimeFunctionAst(func, options = {}, source = runtimeFunctionSource(func)) {
  try { return parseFunction(source, options); } catch (error) {
    if (!(error instanceof SyntaxError) || !func[Symbol.for('lively-object-meta')]) throw error;
    const method = parseMethod(source, {...options, addAstIndex: false}, func[Symbol.for('lively-debug-private-names')]);
    const {key, kind, computed} = method;
    const symbol = key.type === 'MemberExpression' && !key.computed && key.object.name === 'Symbol';
    const name = !computed ? (key.type === 'PrivateIdentifier' ? '#' : '') + (key.name ?? String(key.value))
      : symbol ? '[Symbol.' + key.property.name + ']' : undefined;
    const accessor = !computed && (kind === 'get' || kind === 'set');
    const ast = Object.assign(lowerWrittenMethod(method), {
      methodSource: source,
      ...(name !== undefined && {inferredName: kind === 'get' || kind === 'set' ? kind + ' ' + name : name}),
      ...(accessor && {accessorKind: kind, accessorKey: key.type === 'PrivateIdentifier' ? '_' + key.name : name})
    });
    return options.addAstIndex ? custom.addAstIndex(ast) : ast;
  }
}

export function removeRuntimeClosureAnnotations(ast) {
  const cells = new Set();
  const isCapture = node => node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
    ['recordDebugClosure', 'recordDebugMethod'].includes(node.callee.property.name) &&
    (node.callee.object.type === 'CallExpression' && node.callee.object.callee.property?.name === 'moduleEnv' ||
      node.callee.object.type === 'MemberExpression' && node.callee.object.property.name === '__currentLivelyModule') &&
    node.arguments[1]?.type === 'ObjectExpression' &&
    node.arguments[4]?.type === 'Identifier';
  withMozillaAstDo(ast, null, (next, node) => {
    if (isCapture(node)) for (const property of node.arguments[1].properties)
      if (property.value?.type === 'Identifier') cells.add(property.value.name);
    next();
  });
  return ReplaceVisitor.run(ast, node => {
    if (!node) return node;
    if (isCapture(node)) return {...node.arguments[0], compilerClosureAnnotation: true};
    if (node.type === 'VariableDeclaration') {
      node.declarations = node.declarations.filter(declaration => !cells.has(declaration.id.name));
      if (!node.declarations.length) return {type: 'EmptyStatement', compilerClosureAnnotation: true};
    }
    if (node.type === 'ExpressionStatement' && node.expression.type === 'Identifier' && node.expression.compilerClosureAnnotation)
      return {type: 'EmptyStatement', compilerClosureAnnotation: true};
    if (node.type === 'BlockStatement' || node.type === 'Program') node.body = node.body.filter(statement =>
      statement.type !== 'EmptyStatement' || !statement.compilerClosureAnnotation);
    return node;
  });
}

Global.__serializeDebugClosure = (func, pool, snapshots, path) => {
  const ast = inferFunctionNames(runtimeFunctionAst(func, {locations: true, addSource: true, addAstIndex: true}));
  const bindings = func[Symbol.for('lively-debug-bindings')];
  addRecorderBindings(bindings, ast);
  const interpreted = new AcornFunction(ast, new Scope(bindings, new Scope(Global)), func);
  return serializeManagedFunction(func, interpreted, pool, snapshots, path, true);
};

export function bindingCells(mapping) {
  return lexicalBindings.get(mapping) || mapping[Symbol.for('lively-debug-binding-cells')];
}

export { declaringClassCell } from '../../lively.modules/src/runtime-closure.js';

/**
 * Define the binding `cells` of a restored scope on its `mapping` that it does not define yet; the serializer's
 * revision of the cells is no binding.
 */
export function restoreBindingCells(mapping, cells) {
  for (const [name, cell] of Object.entries(cells))
    if (cell && typeof cell === 'object' && !Object.prototype.hasOwnProperty.call(mapping, name)) defineBindingCell(mapping, name, cell);
  lexicalBindings.set(mapping, cells);
  return mapping;
}

// Keep the same mapping object in native rewritten closures and interpreted frames.
export function __createLexicalScope(parent, computed, astIndex, declarations, mapping = {}) {
  __declareLexicalBindings(mapping, declarations);
  return [computed, mapping, parent, astIndex];
}

export function __declareLexicalBindings(mapping, declarations) {
  const cells = lexicalBindings.get(mapping) || Object.create(null);
  for (const [name, kind] of declarations) {
    if (cells[name]) {
      if (cells[name].kind !== kind) throw new TypeError("Binding kind changed for '" + name + "'; restart the frame");
      continue;
    }
    defineBindingCell(mapping, name, cells[name] = { kind, initialized: false, value: undefined });
  }
  lexicalBindings.set(mapping, cells);
  return mapping;
}

export function __initializeBinding(mapping, name, value) {
  const cells = lexicalBindings.get(mapping), cell = cells && cells[name];
  if (!cell) return mapping[name] = value;
  if (cell.initialized) throw new ReferenceError("Binding '" + name + "' is already initialized");
  cell.value = value;
  cell.initialized = true;
  return value;
}

export function __initializationTarget(mapping) {
  return new Proxy(mapping, {set(target, name, value) { __initializeBinding(target, name, value); return true; }});
}

export function __cloneLexicalScope(scope) {
  const cells = lexicalBindings.get(scope[1]);
  const copy = __createLexicalScope(scope[2], scope[0], scope[3], Object.entries(cells).map(([name, cell]) => [name, cell.kind]));
  for (const [name, cell] of Object.entries(cells)) {
    if (cell.initialized) __initializeBinding(copy[1], name, cell.value);
  }
  return copy;
}

export function __captureLexicalScope(error, root, scope) {
  const original = error;
  error = error && (error.isUnwindException ? error.error : error.unwindException ? error.unwindException.error : error);
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    let scopes = capturedScopes.get(error);
    if (!scopes) capturedScopes.set(error, scopes = new Map());
    if (!scopes.has(root)) scopes.set(root, scope);
  }
  return original;
}

export function __scopeForUnwind(error, root) {
  const scopes = error && capturedScopes.get(error);
  const scope = scopes && scopes.get(root);
  if (scope) scopes.delete(root);
  return scope || root;
}

const controlSignals = debuggerState.controlSignals ||= new WeakSet();
/** Distinguish runtime controls from arbitrary JavaScript thrown values. */
export function isControlSignal(signal) { return !!signal && controlSignals.has(signal); }

/** Construct a branded stop; ordinary thrown objects cannot become control signals. */
export function __debuggerSignal(astIndex) {
  const signal = {reason: 'debugger', astIndex, toString() { return 'Debugger'; }};
  controlSignals.add(signal);
  return signal;
}
// Rewritten code reads the globals that it needs itself, such as lively.Config and UnwindException, through
// `__lvGlobal`, the global object: debugged code can declare variables and parameters named lively, window or global.
Object.assign(Global, {__debuggerSignal, __isControlSignal: isControlSignal, __lvGlobal: Global});

export function __awaitValue(value, astIndex, pending = {}) {
  throw new UnwindException({reason: 'await', promise: Promise.resolve(value), astIndex, pending,
    toString() { return 'Await'; }}, true);
}

// The native iterator of typed arrays, which a loop iterates by index as an array.
const typedArrayValues = Object.getPrototypeOf(Int8Array.prototype)[Symbol.iterator];

/** 'map' or 'set' for a Map or a Set that a loop iterates with the native iterator of its class, or undefined. */
function keyedCollection(iterable) {
  if (iterable instanceof Map && iterable[Symbol.iterator] === Map.prototype[Symbol.iterator]) return 'map';
  if (iterable instanceof Set && iterable[Symbol.iterator] === Set.prototype[Symbol.iterator]) return 'set';
}

/**
 * The iteration of a for…of loop or of a `yield*`. Arrays, strings and typed arrays iterate by index. Maps and Sets
 * iterate with their native iterator, which a save leaves out: the iteration records the key of each entry that it
 * visits, a save keeps its position after the last of them that the collection still holds, and a restored iteration
 * continues there (see collectionPosition). A save leaves out other native iterators, such as generator objects (see
 * visitForOfStatement in interpreter.js).
 */
export class RecordedIterator {
  constructor(iterable, async = false) {
    this.source = iterable;
    this.index = 0;
    this.done = false;
    this.suspended = false;
    this.async = async;
    this.phase = 'next';
    this.fromSync = async && !iterable?.[Symbol.asyncIterator];
    this.indexed = Array.isArray(iterable) && iterable[Symbol.iterator] === Array.prototype[Symbol.iterator] || typeof iterable === 'string' ||
      ArrayBuffer.isView(iterable) && iterable[Symbol.iterator] === typedArrayValues;
    this.keyed = !async || this.fromSync ? keyedCollection(iterable) : undefined;
    if (this.keyed) { this.entries = iterable[Symbol.iterator](); this.visited = []; }
    else if (iterable !== undefined && (!this.indexed || async && !this.fromSync)) this.iterator = iterable[async && !this.fromSync ? Symbol.asyncIterator : Symbol.iterator]();
  }

  get __dont_serialize__() { return ['iterator', 'computed', 'key', 'entries', 'visited']; }

  __additionally_serialize__(snapshot, ref, pool, addFn) {
    if (this.iterator?.isManagedGenerator) addFn('iterator', this.iterator);
    else if (this.keyed && !this.done) addFn('position', this.collectionPosition());
    else if (!this.indexed && !this.done) throw new Error('Cannot save a suspended native iterator. Use an array/string or finish the loop before saving.');
  }

  /**
   * The number of entries of the Map or Set of the iteration before the entry that it visits next: the entries up to
   * the last visited one that the collection still holds. The entries that the loop deleted were before it, those
   * that it added are after it.
   */
  collectionPosition() {
    if (!this.entries) return this.position;
    const keys = this.keyed === 'map' ? Map.prototype.keys.call(this.source) : Set.prototype.values.call(this.source);
    const positions = new Map([...keys].map((key, index) => [key, index + 1]));
    for (let i = this.visited.length - 1; i >= 0; i--) if (positions.has(this.visited[i])) return positions.get(this.visited[i]);
    return 0;
  }

  /** The native iterator of the Map or Set of the iteration; a restored iteration starts it at its saved position. */
  collectionEntries() {
    if (this.entries) return this.entries;
    const entries = this.source[Symbol.iterator]();
    this.visited = [];
    for (let skipped = 0; skipped < this.position; skipped++) {
      const step = entries.next();
      if (step.done) break;
      this.visited.push(this.keyed === 'map' ? step.value[0] : step.value);
    }
    delete this.position;
    return this.entries = entries;
  }

  /**
   * Drop the record of the iteration from the computed values of its frame (see __forOf): the native for…of loop of
   * rewritten code that iterates it has reached its end or closes it. The interpreter drops the record of its loops
   * itself (see visitForOfStatement in interpreter.js).
   */
  release() {
    if (this.computed?.[this.key] === this) delete this.computed[this.key];
  }

  next() {
    let step;
    if (this.done) step = {done: true};
    else if (this.indexed) {
      if (this.index >= this.source.length) step = {done: true};
      else if (typeof this.source === 'string') {
        const value = String.fromCodePoint(this.source.codePointAt(this.index));
        this.index += value.length;
        step = {value, done: false};
      } else step = {value: this.source[this.index++], done: false};
    } else step = (this.keyed ? this.collectionEntries() : this.iterator).next();
    if (step === null || typeof step !== 'object') throw new TypeError('Iterator result is not an object');
    this.done = !!step.done;
    this.value = this.done ? undefined : step.value;
    if (this.keyed && !this.done) this.visited.push(this.keyed === 'map' ? step.value[0] : step.value);
    this.phase = this.done ? 'done' : 'body';
    // The step of an async iteration is awaited before the loop ends.
    if (this.done && !this.async) this.release();
    return {value: this.value, done: this.done};
  }

  acceptStep(step) {
    if (step === null || typeof step !== 'object') throw new TypeError('Iterator result is not an object');
    this.done = !!step.done;
    this.value = step.value;
    this.phase = this.done ? 'done' : 'body';
  }

  /** Accept the result of a `next` step, or of the `return` call that closes the iterator. */
  acceptResult(operation, step) {
    if (operation === 'next') return this.acceptStep(step);
    if (step === null || typeof step !== 'object') throw new TypeError('Iterator result is not an object');
    this.done = true;
    this.phase = 'done';
  }

  return() {
    if (this.suspended) { this.suspended = false; return {}; }
    this.done = true;
    this.release();
    return this.iterator?.return ? this.iterator.return() : {};
  }

  [Symbol.iterator]() { return this; }
}

/** The iteration of `iterable` by the for…of loop at `astIndex`, recorded at `'__forOf_' + astIndex` of the computed values `computed` of its frame. */
export function __forOf(iterable, computed, astIndex, async = false) {
  const state = new RecordedIterator(iterable, async), key = '__forOf_' + astIndex;
  Object.assign(state, {computed, key});
  return computed[key] = state;
}

/** Record at `astIndex` of `computed` the iteration of a for-in loop over `object`: the keys it visits and the current index. */
export function __forIn(object, computed, astIndex) {
  const keys = [];
  if (object != null) for (const key in object) keys.push(key);
  return computed['__forInKeys_' + astIndex] = {object, keys, index: -1};
}

/** Advance the for-in `iteration` to its next key that its object still has, or return false at its end. */
export function __forInNext(iteration) {
  while (++iteration.index < iteration.keys.length) if (iteration.keys[iteration.index] in Object(iteration.object)) return true;
  return false;
}

/**
 * Record `completion` (`{returning}`, `{breaking}`, `{continuing}` or `{hasError, error}`) with `value` in the computed
 * values `computed` of a rewritten frame as the completion that the finally blocks of the try statements of `keys` delay
 * (see visitTryStatement in rewriter.js), and answer `value`.
 */
export function __lvCompletion(computed, keys, completion, value) {
  for (const key of keys) computed[key] = {...completion, value};
  return value;
}

/**
 * Settle an error that a catch clause takes: drop the block scopes captured for it and close the
 * iterators that its unwind left open. Control signals pass through catch clauses and keep both.
 */
export function __closeIteratorsAfterCatch(error) {
  const thrown = error?.isUnwindException ? error.error : error;
  if (isControlSignal(thrown)) return;
  if (thrown && (typeof thrown === 'object' || typeof thrown === 'function')) capturedScopes.delete(thrown);
  if (!error?.isUnwindException) return;
  for (const iterator of error.iteratorsToClose || []) {
    iterator.suspended = false;
    iterator.return();
  }
  delete error.iteratorsToClose;
}

Object.assign(Global, { __createLexicalScope, __initializeBinding, __initializationTarget, __cloneLexicalScope, __captureLexicalScope, __scopeForUnwind, __awaitValue, __forOf, __forIn, __forInNext, __closeIteratorsAfterCatch, __lvCompletion, __lvCatching, __lvExceptionStops });

// Native boundaries: an instrumented function that native, uninstrumented code calls inside a
// captured computation is the boundary of that computation. Instrumented calls record the
// uninstrumented function they call as the native caller while it runs; the uninstrumented code
// that an operation of instrumented code runs, such as a setter, is told by its calls (see callOf).
const instrumentedFunctions = debuggerState.instrumentedFunctions ||= new WeakSet();
const {call: functionCall, apply: functionApply, bind: functionBind} = Function.prototype;

/** Record `func` as a function whose code reports its calls: rewritten, interpreted or intercepted. */
export function markInstrumented(func) {
  instrumentedFunctions.add(func);
  return func;
}

/** Whether `func` is a function of the debugger whose code reports its calls (see markInstrumented). */
export function isInstrumented(func) { return instrumentedFunctions.has(func); }

/** The uninstrumented function that runs on top of instrumented code, or null. */
export function nativeCaller() { return debuggerState.nativeCaller || null; }

/** Whether instrumented code runs: null as native caller, rather than a function or no computation at all. */
export function instrumentedCodeRuns() { return debuggerState.nativeCaller === null; }

/**
 * The native caller of the functions that JavaScript calls while it iterates an iterable for instrumented code, as
 * for a spread or a destructuring, such as the next method of an iterator and the functions that the body of a
 * native generator calls. The iteration cannot wait for the debugger: they run past their stops.
 */
const nativeIteration = debuggerState.nativeIteration ||= function nativeIteration() {};

/** Run `body`, which iterates an iterable natively for instrumented code (see nativeIteration). */
export function withNativeIteration(body) { return withNativeCaller(nativeIteration, body); }

/**
 * The native caller of the functions that the parameter default values and computed parameter keys of rewritten
 * and interpreted code call, before the frame of their function runs: they cannot wait for the debugger and run
 * past their stops.
 */
const nativeParameters = debuggerState.nativeParameters ||= function nativeParameters() {};

/** The value of the parameter default value or computed parameter key `initialize` of rewritten code (see nativeParameters). */
export function __lvParameter(initialize) { return withNativeCaller(nativeParameters, initialize); }

/** Whether the native caller cannot wait for the debugger: an iteration or a parameter initialization of instrumented code. */
export function nativeCallerCannotWait() {
  return debuggerState.nativeCaller === nativeIteration || debuggerState.nativeCaller === nativeParameters;
}

/** The values of the iterable that a spread of rewritten code expands (see nativeIteration). */
export function __lvSpread(iterable) { return withNativeIteration(() => [...iterable]); }

const destructured = debuggerState.destructured ||= Symbol('destructured');

/**
 * The record of a copy of the own enumerable properties of `source` other than the property keys `excluded`, as a
 * spread or an object rest element makes it: its source, the keys to visit, the index of the next key and the copy.
 */
export function propertyCopy(source, excluded = []) {
  const skipped = new Set(excluded);
  return {source, keys: source == null ? [] : Reflect.ownKeys(Object(source)).filter(key => !skipped.has(key)), index: 0, copy: {}};
}

/**
 * Continue the copy `record` (see propertyCopy) at its index, reading each enumerable property with `read(key)`. A
 * getter that suspends the copy leaves the index at its key, where a `resumed` copy continues with the value that
 * `read` gives for that key.
 */
export function continueCopy(record, read, resumed = false) {
  for (; record.index < record.keys.length; record.index++, resumed = false) {
    const key = record.keys[record.index];
    if (!resumed && !Object.prototype.propertyIsEnumerable.call(record.source, key)) continue;
    Object.defineProperty(record.copy, key, {value: read(key), writable: true, enumerable: true, configurable: true});
  }
  return record.copy;
}

/**
 * The copy that the spread or object rest element at `astIndex` of rewritten code makes of `source` without the keys
 * `excluded`, recorded at `'__copy_' + astIndex` of the computed values `computed` of its frame while it runs: a
 * getter that stops resumes the copy at its property (see copyProperties in interpreter.js).
 */
export function __lvCopy(source, excluded, computed, astIndex) {
  const record = computed['__copy_' + astIndex] = propertyCopy(source, excluded);
  continueCopy(record, key => record.source[key]);
  delete computed['__copy_' + astIndex];
  return record.copy;
}

/**
 * An iterable that iterates `iterable` for an array destructuring of rewritten code (see nativeIteration). The
 * `shape` of the pattern lists the shapes of its elements (see __lvPatternValue): the values for nested patterns
 * are wrapped as well.
 */
export function __lvIterable(iterable, shape = [], computed) {
  if (iterable == null) return iterable;
  return {[destructured]: iterable, [Symbol.iterator]() {
    const iterator = withNativeIteration(() => iterable[Symbol.iterator]()), next = iterator?.next;
    let index = 0;
    return {
      next: (...args) => {
        const step = withNativeIteration(() => Reflect.apply(next, iterator, args)), inner = shape[index++];
        if (!inner || step === null || typeof step !== 'object' || step.done) return step;
        return {done: false, value: __lvPatternValue(step.value, inner, computed)};
      },
      get return() {
        const close = iterator.return;
        return close == null ? close : (...args) => withNativeIteration(() => Reflect.apply(close, iterator, args));
      }
    };
  }};
}

/**
 * The value that a destructuring pattern of rewritten code with nested patterns or an object rest element takes
 * apart, in the frame whose computed values are `computed`: `shape` is the list of element shapes of an array
 * pattern (see __lvIterable), `{properties, rest}` for an object pattern, or 0 for a pattern that needs no wrapping.
 * `properties` maps the keys of the properties with nested patterns to the ast index of the property and the shape
 * of its pattern, and `rest` is the ast index of the rest element. An object pattern reads the properties of `value`
 * through a proxy that records the values of the properties with nested patterns at their ast index, where a frame
 * that resumes inside the nested pattern reads it (see bindPattern in interpreter.js), and that makes the copy of the
 * rest element with __lvCopy when the rest element requests the keys. The proxy reads its keys and properties from
 * `value`, not from its own target: a proxy whose target is `value` cannot report another value for a read-only
 * property that `value` cannot reconfigure, such as a property of a frozen object.
 */
export function __lvPatternValue(value, shape, computed) {
  if (Array.isArray(shape)) return __lvIterable(value, shape, computed);
  if (!shape || value === null || typeof value !== 'object' && typeof value !== 'function') return value;
  const read = [];
  let rest;
  return new Proxy(Object.create(null), {
    get(target, key) {
      if (key === destructured) return value;
      if (rest) return rest[key];
      read.push(key);
      const property = Reflect.get(value, key), nested = Object.prototype.hasOwnProperty.call(shape.properties, key) && shape.properties[key];
      if (!nested) return property;
      computed[nested[0]] = property;
      return __lvPatternValue(property, nested[1], computed);
    },
    // The rest element copies the own enumerable properties of `value` that the pattern does not read.
    ownKeys: () => Reflect.ownKeys(rest = __lvCopy(value, read, computed, shape.rest)),
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(rest || value, key);
      return descriptor && {...descriptor, configurable: true};
    }
  });
}

/** The value of a destructuring assignment of rewritten code, whose right side `value` __lvPatternValue returned: the value it wrapped. */
export function __lvDestructured(value) { return value == null || value[destructured] === undefined ? value : value[destructured]; }

/**
 * The `value` that an object pattern takes apart: null and undefined throw the TypeError of the engine, which names the
 * source `text` of the value and the first property `key` of the pattern, if it has one.
 */
export function __lvDestructurable(value, text, key) {
  if (value != null) return value;
  throw new TypeError('Cannot destructure ' + (key === undefined ? '' : "property '" + key + "' of ") + "'" + text + "' as it is " + value + '.');
}

Object.assign(Global, {__lvSpread, __lvCopy, __lvIterable, __lvPatternValue, __lvDestructured, __lvDestructurable, __lvParameter});

/** Run `body` with `caller` as the native caller (null: instrumented code runs). */
export function withNativeCaller(caller, body) {
  const previous = debuggerState.nativeCaller;
  debuggerState.nativeCaller = caller;
  try { return body(); } finally { debuggerState.nativeCaller = previous; }
}

/**
 * The native caller for a call of `func` with `thisArg` and `args`: null when the call reaches an
 * instrumented function directly or through a forwarding built-in (call, apply, Reflect.apply,
 * Reflect.construct or a function that instrumented code bound to an instrumented target), else `func`.
 */
export function nativeCallerFor(func, thisArg, args) {
  return instrumentedFunctions.has(forwardedTarget(func, thisArg, args)) ? null : func;
}

const boundFunctions = debuggerState.boundFunctions ||= new WeakMap();

/**
 * The call that a call of `func` with `thisArg` and `args`, or its construction with the new.target `newTarget`,
 * forwards to through call, apply, Reflect.apply, Reflect.construct or a function that instrumented code bound to an
 * instrumented target (see markBoundFunction): its `target`, `receiver` and `args`, the array-like that apply and the
 * Reflect methods convert to the argument list, and for a construction `construct` and its `newTarget`. Undefined for
 * another call.
 */
export function forwardedCall(func, thisArg, args, newTarget) {
  const bound = boundFunctions.get(func);
  if (bound) return {...bound, args: [...bound.args, ...args], construct: newTarget !== undefined, newTarget: newTarget === func ? bound.target : newTarget};
  if (newTarget !== undefined) return undefined;
  if (func === functionCall) return {target: thisArg, receiver: args[0], args: args.slice(1)};
  if (func === functionApply) return {target: thisArg, receiver: args[0], args: args[1] ?? []};
  if (func === Reflect.apply) return {target: args[0], receiver: args[1], args: args[2]};
  if (func === Reflect.construct) return {target: args[0], args: args[1], construct: true, newTarget: args.length > 2 ? args[2] : args[0]};
}

/** The function that a call of `func` with `thisArg` and `args` reaches (see forwardedCall). */
function forwardedTarget(func, thisArg, args) {
  const forwarded = forwardedCall(func, thisArg, args);
  return forwarded ? forwarded.target : func;
}

/**
 * Enter a call of `func` with `thisArg` and `args` from instrumented code: an uninstrumented `func` runs as
 * the native caller of the functions it calls, an instrumented target is called directly. Returns the
 * native caller to restore with `leaveCall`.
 */
export function enterCall(func, thisArg, args) {
  const previous = debuggerState.nativeCaller, target = forwardedTarget(func, thisArg, args);
  const caller = debuggerState.nativeCaller = instrumentedFunctions.has(target) ? null : func;
  debuggerState.directCallee = caller ? null : target;
  return previous;
}

export function leaveCall(previous) {
  debuggerState.nativeCaller = previous;
  debuggerState.directCallee = null;
}

/**
 * Whether instrumented code calls `func` directly, rather than native code or a JavaScript operation such as
 * a conversion or the iteration of a spread. Consumes the direct call.
 */
export function isDirectCall(func) {
  if (debuggerState.directCallee !== func) return false;
  debuggerState.directCallee = null;
  return true;
}

/**
 * The result of calling `func` with `thisArg` and `args`: a function that bind binds to an instrumented target
 * forwards to instrumented code, with the receiver and the arguments it binds (see forwardedCall).
 */
export function markBoundFunction(func, thisArg, args, result) {
  if (func === functionBind && instrumentedFunctions.has(thisArg)) {
    markInstrumented(result);
    boundFunctions.set(result, {target: thisArg, receiver: args[0], args: args.slice(1)});
  }
  return result;
}

/** Call `func` (described by `text`) with `thisArg` and `args` from rewritten code. */
export function __lvCall(thisArg, func, args, text) {
  if (typeof func !== 'function') throw new TypeError(text + ' is not a function');
  const previous = enterCall(func, thisArg, args);
  try { return markBoundFunction(func, thisArg, args, Reflect.apply(func, thisArg, args)); } finally { leaveCall(previous); }
}

/** The receiver and the method `key` of `object`, read before the arguments of a method call. */
export function __lvMethod(object, key) { return [object, object[key]]; }

/** Whether `func` can be called with new; String construction only reads the prototype of a new target. */
export function isConstructor(func) {
  try { return typeof func === 'function' && !!Reflect.construct(String, [], func); } catch (error) { return false; }
}

/** Construct `func` (described by `text`) with `args` from rewritten code. */
export function __lvConstruct(func, args, text) {
  if (!isConstructor(func)) throw new TypeError(text + ' is not a constructor');
  const previous = enterCall(func, undefined, args);
  try { return Reflect.construct(func, args); } finally { leaveCall(previous); }
}

Object.assign(Global, { __lvCall, __lvMethod, __lvConstruct });

/**
 * The value of the expression `source`, evaluated in the global scope with the properties of `bindings` as its only
 * other variables: the names that it neither declares nor binds are globals, also for sloppy assignments, and it is
 * strict code only with directives of its own, as a script is. The debugger compiles generated code with it, so that
 * the code does not see the variables of the code that compiles it.
 */
export function evaluateInGlobalScope(source, bindings = {}) {
  const names = Object.keys(bindings);
  return globalThis.Function(...names, 'return (' + source + '\n);')(...names.map(name => bindings[name]));
}

/** The source of the function `ast` as written: that of a method or accessor starts at its property (see inferFunctionNames). */
export function writtenSource(ast) { return ast.methodSource || ast.source || escodegen.generate(ast); }

const writtenSources = debuggerState.writtenSources ||= new WeakMap();
/**
 * The toString method that a proxy of the debugger reports for `target`: a closure that rewritten code created
 * returns the source of its function as written, rather than the code that runs; another function its own toString.
 */
export function writtenToString(target) {
  const ast = nativeFrameClosure(target)?.ast || (Object.prototype.hasOwnProperty.call(target, '_cachedAst') ? target._cachedAst : undefined);
  if (!ast) return target.toString.bind(target);
  let toString = writtenSources.get(ast);
  if (!toString) writtenSources.set(ast, toString = function toString() { return writtenSource(ast); });
  return toString;
}

const boundaryProxy = debuggerState.boundaryProxy ||= Symbol('native boundary');
/** Whether the function `ast` is async and no generator: a call returns a promise. */
export function isAsyncFunction(ast) { return !!ast?.async && !ast.generator; }

/** Attach call metadata (`newTarget`, `managedAccessor`) onto the frameInfo of `compiled` in an unwind `error`. */
export function attachUnwindMetadata(error, compiled, {newTarget, managedAccessor} = {}) {
  const unwind = error && (error.isUnwindException ? error : error.unwindException);
  if (!unwind || !newTarget && !managedAccessor) return;
  const info = unwind.frameInfo.findLast(info => getCurrentASTRegistry()[info[4]]?.[info[5]] === compiled._cachedAst);
  if (!info) return;
  if (newTarget) info.newTarget = newTarget;
  if (managedAccessor) info.managedPropertyAccessor = managedAccessor;
}

const nativeBoundaries = {
  get(target, key, receiver) {
    if (key === 'toString') return writtenToString(target);
    // An interpreted caller calls an async function, which owns its suspension, without interpreting it.
    if (key === Symbol.for('lively-debug-async')) return isAsyncFunction(target._cachedAst);
    return Reflect.get(target, key, receiver);
  },
  apply(target, receiver, args) {
    const {direct, conversion, native} = callOf(target[boundaryProxy], receiver, args);
    return callAtNativeBoundary(() => {
      try { return Reflect.apply(target, receiver, args); } catch (error) {
        attachUnwindMetadata(error, target, {managedAccessor: target[Symbol.for('lively-managed-property-accessor')]});
        throw error;
      }
    }, isAsyncFunction(target._cachedAst), conversion, direct, native);
  },
  construct(target, args, newTarget) {
    const {native} = callOf(target[boundaryProxy], undefined, args);
    return callAtNativeBoundary(() => Reflect.construct(target, args, newTarget), false, false, false, native);
  }
};

const conversionMethods = ['valueOf', 'toString', '[Symbol.toPrimitive]'];
/**
 * Whether a call of the instrumented `func` with `receiver` and `args`, which instrumented code does not make directly,
 * converts `receiver` to a primitive value, as JavaScript does for an operator, a template literal or a property key:
 * `func` is named valueOf, toString or [Symbol.toPrimitive], or the conversion method of `receiver` that the call
 * matches, valueOf or toString without arguments or Symbol.toPrimitive with a hint, whichever name it has, such as a
 * function assigned to a prototype or a method with a computed key. The method is the value of the first property with
 * its key along the prototype chain of `receiver`, where that property is no accessor. One walk up the chain finds the
 * method for every key that the call matches: it reads the own property descriptors of each object for the keys that it
 * has not found yet, runs no getter, and ends where it has found them all, for most chains at Object.prototype, which
 * has both valueOf and toString. Such a call cannot wait for the debugger.
 */
export function isImplicitConversion(func, receiver, args) {
  if (conversionMethods.includes(func.name)) return true;
  if (receiver === null || typeof receiver !== 'object' && typeof receiver !== 'function') return false;
  let key, otherKey;
  if (args.length === 0) { key = 'valueOf'; otherKey = 'toString'; }
  else if (args.length === 1 && (args[0] === 'string' || args[0] === 'number' || args[0] === 'default')) key = Symbol.toPrimitive;
  else return false;
  try {
    for (let holder = receiver; holder; holder = Object.getPrototypeOf(holder)) {
      const descriptor = key && Object.getOwnPropertyDescriptor(holder, key);
      const otherDescriptor = otherKey && Object.getOwnPropertyDescriptor(holder, otherKey);
      if (descriptor) { if (descriptor.value === func) return true; key = undefined; }
      if (otherDescriptor) { if (otherDescriptor.value === func) return true; otherKey = undefined; }
      if (!key && !otherKey) return false;
    }
  } catch (error) { /* A proxy whose trap throws holds no conversion method. */ }
  return false;
}

/** The number of arguments that a proxy passes to the trap of each name of its handler. */
const trapArities = new Map([['get', 3], ['set', 4], ['has', 2], ['deleteProperty', 2], ['defineProperty', 3],
  ['getOwnPropertyDescriptor', 2], ['ownKeys', 1], ['getPrototypeOf', 1], ['setPrototypeOf', 2], ['isExtensible', 1],
  ['preventExtensions', 1], ['apply', 3], ['construct', 3]]);
/** The key of the property that held each instrumented function where isAccessorCall last found it. */
const receiverKeys = debuggerState.receiverKeys ||= new WeakMap();
/** How the property `descriptor` holds `func`: as its 'value', its getter ('get') or its setter ('set'), or not at all. */
const holding = (descriptor, func) => !descriptor ? undefined : descriptor.value === func ? 'value' : descriptor.get === func ? 'get'
  : descriptor.set === func ? 'set' : undefined;
/** Whether an object along the prototype chain of `object` before `holder` has an own property `key`. */
const shadows = (object, holder, key) => {
  for (let other = object; other !== holder; other = Object.getPrototypeOf(other)) {
    if (Object.prototype.hasOwnProperty.call(other, key)) return true;
  }
  return false;
};

/**
 * Whether JavaScript calls the instrumented `func` with `receiver` and `args` as an accessor or a proxy trap of
 * `receiver`, as for a property read or assignment of the code that runs: `func` is the getter, called without
 * arguments, or the setter, called with one argument, of a property along the prototype chain of `receiver`, or the
 * value of a property named like a proxy trap, called with as many arguments as that trap, the first of them an object.
 * A setter counts only where its property is the first with its key along the chain, which an assignment uses: other
 * code calls a setter behind an earlier property with the same key, such as the setter of a class whose instance has
 * the setter that lively.bindings installs for a connection from that property, which then updates the connections.
 * A getter or a trap behind such a property counts, as the getters that lively.bindings installs return its value,
 * except a getter that is read while rewritten code assigns its key (see __lvAssigning). The
 * properties along the chain with the key where `func` was found last are read first; where none holds `func`, the own
 * properties of the objects along the chain are read up to the first that holds it, without running a getter.
 */
export function isAccessorCall(func, receiver, args) {
  if (receiver === null || receiver === undefined || args.length > 4) return false;
  try {
    const object = Object(receiver);
    let key = receiverKeys.get(func), kind, shadowed = false;
    for (let holder = object; key !== undefined && !kind && holder; holder = Object.getPrototypeOf(holder)) {
      const descriptor = Object.getOwnPropertyDescriptor(holder, key);
      if (descriptor && !(kind = holding(descriptor, func))) shadowed = true;
    }
    for (let holder = object; !kind && holder; holder = Object.getPrototypeOf(holder)) {
      for (const own of Reflect.ownKeys(holder)) {
        if ((kind = holding(Object.getOwnPropertyDescriptor(holder, own), func))) { key = own; shadowed = shadows(object, holder, own); break; }
      }
    }
    if (!kind) return false;
    receiverKeys.set(func, key);
    if (shadowed && (kind === 'set' || kind === 'get' && debuggerState.assigning?.includes(key))) return false;
    if (kind !== 'value') return args.length === (kind === 'get' ? 0 : 1);
    return trapArities.get(key) === args.length && (typeof args[0] === 'object' && args[0] !== null || typeof args[0] === 'function');
  } catch (error) { return false; /* A proxy whose trap throws holds no accessor. */ }
}

/**
 * Run `body`, which calls or constructs `func`, the compiled function that the module debugger invokes for a call of a
 * module function, such as the rewritten function that a module wraps as well or the boundary of its native callers,
 * the function of the interpreted function of a restored closure (see RestoredFunction in interpreter.js), or the
 * function that `run` starts: the call of `func` continues that `call`, `{direct, passOn, conversion, native}`, which
 * instrumented code makes directly or not, whose exceptions reach its caller as they are or not, which is an implicit
 * conversion or not, and which is the call of a native caller in a computation or not (see callOf).
 */
export function continueCall(func, call, body) {
  debuggerState.continuedCall = {func, call};
  try { return body(); } finally { debuggerState.continuedCall = null; }
}

/**
 * How instrumented code calls the instrumented `func` with `receiver` and `args`: whether it calls it directly
 * (consuming the direct call), the call that the call of `func` continues (see continueCall), whether the call is
 * an implicit conversion (see isImplicitConversion), and whether it is the call of a native caller inside a
 * computation (`native`). While instrumented code runs, a call that it neither makes directly nor continues is one of
 * three: the call of an accessor or a trap of the receiver for an operation of instrumented code, such as a property
 * read (see isAccessorCall), which is no conversion; a conversion; or the call of an uninstrumented function that such
 * an operation runs, such as a setter that calls a hook of the object that it assigns, which is a native caller.
 * A continued call is a conversion where the call that it continues is one, or where that call is not direct and
 * `func` has the name of a conversion method: the compiled function of a class method has the name of the method,
 * while the module function that the class holds has a name of its own. It is the call of a native caller where the
 * call that it continues is one. Every call that this classifies consumes the continued call.
 */
export function callOf(func, receiver, args = []) {
  const continued = debuggerState.continuedCall?.func === func ? debuggerState.continuedCall.call : null;
  debuggerState.continuedCall = null;
  const direct = isDirectCall(func);
  if (continued) {
    const conversion = !direct && !continued.direct && (continued.conversion || conversionMethods.includes(func.name));
    return {direct, continued, conversion, native: !conversion && !!continued.native};
  }
  const implicit = !direct && instrumentedCodeRuns(), accessor = implicit && isAccessorCall(func, receiver, args);
  const conversion = !direct && !accessor && isImplicitConversion(func, receiver, args);
  return {direct, continued, conversion, native: implicit && !accessor && !conversion};
}

/**
 * Register the rewritten closure `f` with its AST and the frame state that it closes over. A closure of an
 * intercepted module is wrapped by the module debugger; another closure is the boundary of its native callers
 * unless `nativeBoundary` is false.
 */
export function __createClosure(namespace, idx, parentFrameState, f, lexical, nativeBoundary = true) {
  // FIXME: Either save idx and use __getClosure later or attach the AST here and now (code dup.)?
  var registry = getCurrentASTRegistry();
  // The debugger's records on the closure, parentFrameState = [computedValues, varMapping, parentParentFrameState], are not enumerable.
  Object.defineProperties(f, {
    _cachedAst: {value: registry && registry[namespace] && registry[namespace][idx], writable: true, configurable: true},
    _cachedScopeObject: {value: parentFrameState, writable: true, configurable: true}
  });
  // A method or function value of an object literal is named after its key.
  if (f._cachedAst?.inferredName && !f.name) Object.defineProperty(f, 'name', {value: f._cachedAst.inferredName, configurable: true});
  if (f._cachedAst?.iteratorFrame) {
    const original = originalFunctions.get(f._cachedAst);
    // The compiled entry belongs to its caller; only nested closures need a module boundary.
    const scope = original ? new Scope(Global) : Scope.recreateFromFrameState(parentFrameState);
    const interpreted = new AcornFunction(f._cachedAst, scope, original);
    interpreted.capturedFrameState = parentFrameState;
    if (lexical && 'this' in lexical) interpreted.lexicalThis = lexical.this;
    if (lexical && 'arguments' in lexical) interpreted.lexicalArguments = lexical.arguments;
    return interpreted.asFunction();
  }
  Object.defineProperty(f, 'livelyDebuggingEnabled', {value: true, writable: true, configurable: true});
  markInstrumented(f);
  const module = registerFrameClosure(f, namespace, f._cachedAst, parentFrameState, lexical);
  if (module) return module.System.get('@lively-env').moduleDebugger.wrapFunction(f, module);
  if (!nativeBoundary) return f;
  const proxy = adoptConstructor(f, markInstrumented(new Proxy(f, nativeBoundaries)));
  Object.defineProperty(f, boundaryProxy, {value: proxy});
  return proxy;
}

/**
 * The `wrapper` that stands for `func`, made the constructor of the prototype of `func` that names `func`:
 * natively `func.prototype.constructor` and the constructor of instances are the function that code refers to.
 */
export function adoptConstructor(func, wrapper) {
  const prototype = func.prototype, descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'constructor');
  if (descriptor?.value === func && descriptor.writable) Object.defineProperty(prototype, 'constructor', {...descriptor, value: wrapper});
  return wrapper;
}

/**
 * Record on the closure `f` of the function `ast` of the registry `namespace`, which rewritten code created in
 * `parentFrameState`, its lexical captures, its source location in its module and how it is saved: as an
 * interpreted closure of its frame state while the computation that created it is suspended or when its module
 * retains runtime closures (see savesClosure in interpreter.js). Returns the module of an intercepted frame.
 */
function registerFrameClosure(f, namespace, ast, parentFrameState, lexical) {
  if (lexical) defineLexicalCaptures(f, {this: 'this' in lexical, arguments: 'arguments' in lexical}, lexical.this, lexical.arguments);
  const module = findInFrameStates(parentFrameState, state => state[1]?.[Symbol.for('lively-debug-module')]) || debuggerState.executingDebugModule;
  const computation = currentComputation() || newComputation();
  Object.defineProperty(f, Symbol.for('lively-serialize-closure'), {configurable: true, value(pool, snapshots, path) {
    if (!isSuspendedComputation(computation) && !module?.retainRuntimeClosures) return undefined;
    const interpreted = new AcornFunction(ast, scopeOfFrameState(parentFrameState, pool), f);
    interpreted.computation = computation;
    return serializeManagedFunction(this, interpreted, pool, snapshots, path);
  }});
  defineClosureSaving(f, () => isSuspendedComputation(computation) || !!module?.retainRuntimeClosures);
  if (!module) return;
  const original = frameFunction(parentFrameState)?.func || originalFunctions.get(getCurrentASTRegistry()[namespace]?.[ast._parentEntry]);
  const meta = original?.[Symbol.for('lively-object-meta')];
  if (meta) Object.defineProperties(f, {
    [Symbol.for('lively-object-meta')]: {value: {...meta, start: meta.start + (ast.methodStart ?? ast.start), end: meta.start + ast.end}, configurable: true},
    [Symbol.for('lively-module-meta')]: {value: original[Symbol.for('lively-module-meta')], configurable: true}
  });
  return module;
}

const parameterClosures = debuggerState.parameterClosures ||= new WeakMap();
/**
 * The closure `f` of the function at `idx` of the registry `namespace`, the default value of a parameter of
 * rewritten code (see parameterClosures in rewriter.js): it runs natively and keeps the name that the default value
 * gives it. The body of its function registers it (see __lvParameterClosures).
 */
export function __lvParameterClosure(namespace, idx, f) {
  const ast = getCurrentASTRegistry()[namespace]?.[idx];
  if (ast?.inferredName && !f.name) Object.defineProperty(f, 'name', {value: ast.inferredName, configurable: true});
  if (ast) parameterClosures.set(f, {namespace, ast});
  return f;
}

/**
 * Register the closures among the parameter values `values` that the default values of the parameters created (see
 * __lvParameterClosure) with `frameState`, the frame state of the body of their function, and its `lexical` receiver
 * and arguments: they are saved as closures of that frame.
 */
export function __lvParameterClosures(frameState, values, lexical) {
  for (const f of values) {
    const closure = parameterClosures.get(f);
    if (!closure) continue;
    parameterClosures.delete(f);
    registerFrameClosure(f, closure.namespace, closure.ast, frameState, lexical);
  }
}

const nativeClosureKey = Symbol.for('lively-debug-native-closure');

/** The function and the frame state of a closure that rewritten code created to run natively, or undefined. */
export function nativeFrameClosure(func) { return func?.[nativeClosureKey]; }

/**
 * Register the closure `f` of the function at `idx` of the registry `namespace`, a generator or a function with a
 * for…of loop that rewritten code created in `parentFrameState`: its code runs natively and reads and assigns the
 * variables of its frames. The interpreter runs it when Step Into enters it. A closure of an intercepted module is
 * wrapped by the module debugger.
 */
export function __lvNativeClosure(namespace, idx, parentFrameState, f, lexical) {
  const ast = getCurrentASTRegistry()[namespace]?.[idx];
  if (ast?.inferredName && !f.name) Object.defineProperty(f, 'name', {value: ast.inferredName, configurable: true});
  Object.defineProperties(f, {
    [nativeClosureKey]: {value: {ast, frameState: parentFrameState}, configurable: true},
    [Symbol.for('lively-debug-function-source')]: {value: writtenSource(ast), configurable: true}
  });
  const module = registerFrameClosure(f, namespace, ast, parentFrameState, lexical);
  return module ? module.System.get('@lively-env').moduleDebugger.wrapFunction(f, module) : adoptConstructor(f, new Proxy(f, nativeClosures));
}

/** A native frame closure reports its source and is the native caller of the functions it calls. */
const nativeClosures = {
  get(target, key, receiver) { return key === 'toString' ? writtenToString(target) : Reflect.get(target, key, receiver); },
  apply(target, receiver, args) { return withNativeCaller(target, () => Reflect.apply(target, receiver, args)); },
  construct(target, args, newTarget) { return withNativeCaller(target, () => Reflect.construct(target, args, newTarget)); }
};

Object.assign(Global, {__createClosure, __lvNativeClosure, __lvParameterClosure, __lvParameterClosures});

// FIXME naming -- actually we return the ast node not a closure
export function __getClosure(namespace, idx) {
  var subRegistry = getCurrentASTRegistry()[namespace];
  return (subRegistry != null ? subRegistry[idx] : null); // ast
}

const templateObjects = debuggerState.templateObjects ||= new WeakMap();
/** The template object that a tagged template passes for the template literal `quasi`: the same frozen array at every evaluation. */
export function templateObject(quasi) {
  let strings = templateObjects.get(quasi);
  if (!strings) templateObjects.set(quasi, strings = restoreTemplateObject(quasi.quasis.map(element => element.value.cooked ?? null),
    quasi.quasis.map(element => element.value.raw), quasi.quasis.flatMap((element, index) => element.value.cooked == null ? [index] : [])));
  return strings;
}

/**
 * The frozen template object of the `cooked` strings, null at the indices `invalid` of strings whose escapes cook to
 * undefined, with its frozen `raw` strings. Saved as a property value, it is an expression that restores a copy, as
 * the serializer saves arrays by value.
 */
export function restoreTemplateObject(cooked, raw, invalid = []) {
  const strings = cooked.map((value, index) => invalid.includes(index) ? undefined : value);
  Object.defineProperties(strings, {
    raw: {value: Object.freeze(raw.slice())},
    [Symbol.for('lively-serialize-closure')]: {value(pool) {
      return pool.expressionSerializer.exprStringEncode({
        __expr__: '__restoreTemplateObject(' + [cooked, raw, invalid].map(value => JSON.stringify(value)).join(', ') + ')',
        bindings: {'lively.context/lib/exception.js': [{exported: 'restoreTemplateObject', local: '__restoreTemplateObject'}]}});
    }}
  });
  return Object.freeze(strings);
}

const templateSites = debuggerState.templateSites ||= new WeakMap();
/**
 * The object of an object literal with accessors, from its `[kind, key, value]` entries in source order:
 * kind 'init', 'get', 'set', 'proto' (a `__proto__: value` entry) or 'spread' (`[kind, source]`).
 */
export function __lvObject(entries) {
  const object = {};
  for (const [kind, key, value] of entries) {
    if (kind === 'spread') {
      if (key != null) for (const name of Reflect.ownKeys(Object(key))) {
        if (Object.prototype.propertyIsEnumerable.call(key, name))
          Object.defineProperty(object, name, {value: key[name], writable: true, enumerable: true, configurable: true});
      }
    } else if (kind === 'proto') {
      if (value === null || typeof value === 'object' || typeof value === 'function') Object.setPrototypeOf(object, value);
    } else if (kind === 'init') Object.defineProperty(object, key, {value, writable: true, enumerable: true, configurable: true});
    else Object.defineProperty(object, key, {[kind]: value, enumerable: true, configurable: true});
  }
  return object;
}

/** The Number or BigInt to which `++` and `--` convert `value`. */
export function __lvToNumeric(value) { return -(-value); }

/** The numeric `value` that `++` (`delta` 1) or `--` (`delta` -1) assigns. */
export function __lvIncrement(value, delta) { return typeof value === 'bigint' ? value + BigInt(delta) : value + delta; }

/** The template object of the tagged template at `astIndex` of the function registered at `namespace` and `idx`. */
export function __lvTemplateObject(namespace, idx, astIndex) {
  const root = __getClosure(namespace, idx);
  let sites = templateSites.get(root);
  if (!sites) templateSites.set(root, sites = new Map());
  if (!sites.has(astIndex)) sites.set(astIndex, templateObject(custom.findNodeByAstIndex(root, astIndex).quasi));
  return sites.get(astIndex);
}

Object.assign(Global, {__lvTemplateObject, __lvObject, __lvToNumeric, __lvIncrement, __lvAssigning, __lvAssigned});

/** The first statement of the function `ast` that runs: hoisted function declarations run at its start. */
function firstStatement(ast) {
  if (ast.body.type !== 'BlockStatement') return ast.body;
  return ast.body.body.find(statement => statement.type !== 'FunctionDeclaration') || ast.body;
}

const loopTypes = ['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'];
/** Whether the node `node` of the function `ast` lies in a loop of the function, which can evaluate it more than once. */
function inLoop(ast, node) {
  let found = false;
  withMozillaAstDo(ast, null, (next, child) => {
    if (found || !child || child === node || child.end < node.start || node.end < child.start) return;
    if (loopTypes.includes(child.type) && child.start <= node.start && node.end <= child.end) found = true;
    else next();
  });
  return found;
}

/**
 * Rewritten code records the scopes of catch clauses and with statements without their node. Assign
 * the catch clauses and with statements around the pc of `frame`, innermost first, to these scopes,
 * as the interpreter records them, when they match one to one.
 */
function markCatchAndWithScopes(frame, functionScope) {
  const unmarked = [], owners = [], pc = frame.getPC();
  for (let scope = frame.getScope(); scope && scope !== functionScope; scope = scope.getParentScope())
    if (scope.lexicalNodeIndex === undefined) unmarked.push(scope);
  if (!unmarked.length || !pc) return;
  withMozillaAstDo(frame.getOriginalAst().body, null, (next, node) => {
    if (!node || node.end < pc.start || pc.end < node.start) return;
    if ((node.type === 'CatchClause' || node.type === 'WithStatement') && node.body.start <= pc.start && pc.end <= node.body.end)
      owners.unshift(node);
    next();
  });
  if (owners.length === unmarked.length) unmarked.forEach((scope, i) => { scope.lexicalNodeIndex = owners[i].astIndex; });
}

export class UnwindException {

    constructor(error, control = false) {
      this.error = error;
      // The computation whose stack unwinds (see newComputation).
      this.computation = currentComputation();
      if (control) controlSignals.add(error);
      if (error && (typeof error === 'object' || typeof error === 'function') && Object.isExtensible(error))
        Object.defineProperty(error, 'unwindException', {value: this, configurable: true, writable: true});
      this.frameInfo = [];
    }

    release() {
      if (this.error?.unwindException === this) delete this.error.unwindException;
      return this.error;
    }

    get isUnwindException() { return true }

    toString() {
      return '[UNWIND] ' + String(this.error);
    }

    storeFrameInfo(/*...*/) {
        if (arguments[6]) arguments.newTarget = arguments[6];
        this.frameInfo.push(arguments);
    }

    recreateFrames() {
        this.frameInfo.forEach(function(frameInfo) {
            const frame = this.createAndShiftFrame.apply(this, Array.from(frameInfo));
            if (frameInfo.newTarget) frame.newTarget = frameInfo.newTarget;
            if (frameInfo.managedPropertyAccessor && !frame.func.managedPropertyAccessor)
                frame.func.managedPropertyAccessor = {...frameInfo.managedPropertyAccessor};
        }, this);
        this.frameInfo = [];
        return this;
    }

    createAndShiftFrame(thiz, args, frameState, lastNodeAstIndex, namespaceForOrigAst, pointerToOriginalAst) {
        var topScope = Scope.recreateFromFrameState(frameState),
            alreadyComputed = frameState[0],
            ast = __getClosure(namespaceForOrigAst, pointerToOriginalAst),
            functionScope = topScope,
            func,
            frame,
            pc;
        while (functionScope.getParentScope() && functionScope.getParentScope().computationState === frameState[0]) {
            functionScope = functionScope.getParentScope();
        }
        const origin = frameFunction(frameState);
        const original = origin?.ast === ast ? origin.func : originalFunctions.get(ast);
        func = new AcornFunction(ast, functionScope.getParentScope(), original);
        // The scope of a named function expression's own name is the parent of the function's scope.
        functionScope.setParentScope(func.lexicalScope);
        if (ast.type === 'ArrowFunctionExpression') {
            func.lexicalThis = thiz;
            if (functionScope.has('arguments')) func.lexicalArguments = functionScope.get('arguments');
        }
        frame = Frame.create(func /*, varMapping */);
        frame.constructorInvocation = !!original?.[Symbol.for('lively-debug-constructor')];
        frame.setThis(thiz);
        if (frame.func.node && frame.func.node.type != 'Program')
            frame.arguments = args;
        frame.setAlreadyComputed(alreadyComputed);
        const astIndex = !this.top && this.error?.astIndex != null ? this.error.astIndex : lastNodeAstIndex;
        // A caller is at the call, or the accessor, whose callee unwound. Rewritten code keeps the value that the
        // call had in an earlier loop iteration until the call completes again. A frame that recorded no node yet
        // is at its first statement.
        pc = astIndex === undefined ? firstStatement(frame.getOriginalAst()) : custom.findNodeByAstIndex(frame.getOriginalAst(), astIndex);
        // The node at which an exception leaves the frame that threw it is the pending node around the throw, which did
        // not complete (rewritten code assigns it to __lvLastNode before the operation that can throw), unless an
        // operation without a pending node of its own threw after the node completed. Rewritten code records a node
        // when it completes, so outside of loops a record means that the node completed, and the frame resumes after
        // it. In a loop, a record can come from an earlier iteration: the frame evaluates the node again there.
        if (!this.top && pc && !isControlSignal(this.error) && inLoop(frame.getOriginalAst(), pc)) delete alreadyComputed[pc.astIndex];
        // A setter that stopped completes its assignment with the value that the assignment recorded.
        const setterResult = '__setterResult_' + pc?.astIndex;
        if (this.top && Object.prototype.hasOwnProperty.call(alreadyComputed, setterResult))
            frame.setterResult = {astIndex: pc.astIndex, value: alreadyComputed[setterResult]};
        frame.setPC(pc);
        frame.setScope(topScope);
        markCatchAndWithScopes(frame, functionScope);

        return this.shiftFrame(frame, true);
    }

    shiftFrame(frame, isRecreating) {
        if (!isRecreating)
            this.recreateFrames();
        for (let existing = this.top; existing; existing = existing.getParentFrame()) {
            if (existing === frame) {
                // Interpreted callbacks can already link their caller. Keep the
                // tail current so appending an outer frame cannot overwrite it.
                this.last = frame;
                while (this.last.getParentFrame()) this.last = this.last.getParentFrame();
                return frame;
            }
        }
        if (!frame.isResuming()) console.log('Frame without PC found!', frame);
        if (!this.top) {
            this.top = this.last = frame;
            if (this.error && this.error.reason === 'await') frame.pendingAwait = {astIndex: frame.getPC().astIndex, ...this.error.pending};
        } else {
            this.last.setParentFrame(frame);
            this.last = frame;
        }
        return frame;
    }

    unshiftFrame() {
        this.recreateFrames();
        if (!this.top) return;

        var frame = this.top,
            prevFrame;
        while (frame.getParentFrame()) {
            prevFrame = frame;
            frame = frame.getParentFrame();
        }
        if (prevFrame) { // more then one frame
            prevFrame.setParentFrame(undefined);
            this.last = prevFrame;
        } else {
            this.top = this.last = undefined;
        }
        return frame;
    }

}

// fixme: User proper reqriting that does not depend on global var
Global.UnwindException = UnwindException;
