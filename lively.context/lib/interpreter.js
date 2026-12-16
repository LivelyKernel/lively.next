import { obj, arr } from "lively.lang";
import { walk, custom, escodegen, parse, query, withMozillaAstDo } from "lively.ast";
import { templateObject, isControlSignal, __debuggerSignal, UnwindException, __getClosure, __declareLexicalBindings, __initializeBinding, __cloneLexicalScope, __awaitValue, __forOf, __forIn, __forInNext, propertyCopy, continueCopy, evaluateInGlobalScope, __closeIteratorsAfterCatch, bindingCells, restoreBindingCells, capturedBindingMappings, freeVariableNames, runtimeFunctionAst, removeRuntimeClosureAnnotations, originalFunctions, markInstrumented, markBoundFunction, forwardedCall, isConstructor, enterCall, leaveCall, isDirectCall, callOf, continueCall, isAsyncFunction, isInstrumented, nativeCaller, withNativeCaller, withNativeIteration, nativeFrameClosure, currentComputation, isSuspendedComputation, callersCatch, runningCallers, withCallingFrame, passExceptionsOn } from "./exception.js";
import { getGlobal } from "lively.vm/lib/util.js";
import { Continuation, debugSupportEnabled, addRecorderBindings, defineRecorderBindings, callAtNativeBoundary, settleAtNativeBoundary, recordModuleFunction, bundledModuleFunction, unboundNames, recorderModule, interpretedArrayMethod } from './stackReification.js';

import { lexicalCaptures, lexicalDeclarations, annexBFunctions, isStrictFunction } from './lexical-captures.js';
import { unsavedClass } from '../../lively.modules/src/runtime-closure.js';
import { unsupportedSyntax, inferFunctionNames, containsSyntax, completesAbruptly } from './rewriter.js';

let Global = getGlobal();
// The state that every copy of the debugger modules shares (see debuggerState in exception.js).
const debuggerState = globalThis[Symbol.for('lively-debugger-state')] ||= {};

const serializedModuleSources = debuggerState.serializedModuleSources ||= new WeakMap();
const serializedArgumentLists = debuggerState.serializedArgumentLists ||= new WeakMap();
const serializedNodes = debuggerState.serializedNodes ||= new WeakMap();
const savedFrameStateScopes = debuggerState.savedFrameStateScopes ||= new WeakMap();

/** The value that `pool` keeps for `key` in the per-pool cache `cache`, which `make` makes once. */
function savedOnce(cache, pool, key, make) {
  let saved = cache.get(pool);
  if (!saved) cache.set(pool, saved = new WeakMap());
  if (!saved.has(key)) saved.set(key, make());
  return saved.get(key);
}

/**
 * The scope of the frame state `frameState` (see Scope.recreateFromFrameState), one for each frame state in the pool
 * `pool` of a save, so that the closures of one frame save its scopes once.
 */
export function scopeOfFrameState(frameState, pool) {
  if (!pool) return Scope.recreateFromFrameState(frameState);
  return savedOnce(savedFrameStateScopes, pool, frameState, () => {
    const scope = new Scope(frameState === Global ? Global : frameState[1]);
    if (frameState === Global) return scope;
    scope.computationState = frameState[0];
    if (frameState[3] !== undefined) scope.lexicalNodeIndex = frameState[3];
    if (frameState[2]) scope.setParentScope(scopeOfFrameState(frameState[2], pool));
    return scope;
  });
}

/**
 * The saved form of the arguments `args` of a frame or of the lexical arguments of an arrow: one wrapper of their
 * values for each pool, which restores one array for the frames and closures that share `args`, as the interpreter
 * uses argument arrays. The Arguments object of strict code or of a function with default values, patterns or a
 * rest parameter has a callee that throws when it is read.
 */
function savedArguments(pool, args) {
  const values = Array.from(args);
  if (!pool) return {values};
  let saved = serializedArgumentLists.get(pool);
  if (!saved) serializedArgumentLists.set(pool, saved = new WeakMap());
  let wrapper = saved.get(args);
  if (!wrapper) saved.set(args, wrapper = {values});
  else if (wrapper.values.length !== values.length || values.some((value, index) => value !== wrapper.values[index])) {
    wrapper.values = values;
    wrapper._rev = (wrapper._rev || 0) + 1;
  }
  return wrapper;
}

const savedVariableForms = debuggerState.savedVariableForms ||= new WeakMap();
/**
 * The saved form of the variables `entries` (names and values) of `owner`, a scope mapping or the binding cells of
 * one: one object for `owner`, which restores one mapping for the scopes that share `owner`, as the scope of a frame
 * and the lexical scope of a closure created in it do. It holds each value under the name of its variable with a
 * colon before it: lively.serializer2 reads properties of the objects that it saves, such as _rev, the revision of
 * a snapshot, isMorph and constructor, and none of their names starts with a colon. Its revision changes with its
 * entries, so that a save with the same pool saves its entries again.
 */
function savedVariables(owner, entries) {
  let saved = savedVariableForms.get(owner);
  if (!saved) savedVariableForms.set(owner, saved = {});
  const keys = Object.keys(saved).filter(key => key !== '_rev');
  if (keys.length !== entries.length || entries.some(([name, value]) => !Object.prototype.hasOwnProperty.call(saved, ':' + name) || saved[':' + name] !== value)) {
    for (const key of keys) delete saved[key];
    for (const [name, value] of entries) saved[':' + name] = value;
    saved._rev = (saved._rev || 0) + 1;
  }
  return saved;
}

/**
 * The restored saved form `saved` of variables (see savedVariables), with each variable under its own name and
 * without the revision of the form, which a plain object of a debugger snapshot keeps (see savesPlainly in
 * lively.serializer2): the object of the variables. Snapshots saved before 2026-11-28 hold the variables under their
 * own names, which stay.
 */
function restoredVariables(saved) {
  delete saved._rev;
  for (const key of Object.keys(saved)) {
    if (!key.startsWith(':')) continue;
    const value = saved[key];
    delete saved[key];
    Object.defineProperty(saved, key.slice(1), {value, writable: true, enumerable: true, configurable: true});
  }
  return saved;
}

/**
 * Whether a saved scope holds the variables of its mapping `mapping` in their saved form (see savedVariables): those
 * of a plain object, such as the mappings of frames and blocks, but not of the global object or of a mapping that a
 * snapshot refers to by an expression, such as the helpers of the Array replacements. A scope saves an object of
 * another class, such as a morph that a with statement uses as scope, as it is; the plain object of a with statement
 * restores as a copy.
 */
function savesVariablesOf(mapping) {
  const prototype = Object.getPrototypeOf(mapping);
  return mapping !== Global && (prototype === Object.prototype || prototype === null) && typeof mapping[Symbol.for('lively-serialize-closure')] !== 'function';
}

/** Whether the nodes `nodes`, such as the parameters of a function, contain a function or class expression. */
function createsClosures(nodes) {
  let found = false;
  for (const node of nodes) withMozillaAstDo(node, null, (next, child) => {
    if (['FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression'].includes(child.type)) found = true;
    else if (!found) next();
  });
  return found;
}

/** Whether `value` is a thenable, such as a Promise; a value whose then property cannot be read is none. */
function isThenable(value) {
  try { return !!value && typeof value.then === 'function'; } catch (error) { return false; }
}

/** Whether `args` is a list of arguments that savedArguments saves: an array or an Arguments object. */
function isArgumentList(args) { return Array.isArray(args) || Object.prototype.toString.call(args) === '[object Arguments]'; }

/**
 * A function that calls `call` with its receiver, its arguments as an array and its new.target. It is strict code,
 * compiled at runtime, which takes undefined and primitive receivers as they are, also where the code of
 * lively.context runs without the directives of its source, as in a bundle.
 */
const strictForwarder = globalThis.Function('call', "'use strict'; return function () { return call(this, Array.from(arguments), new.target); };");
/** A function like that of strictForwarder that, as an arrow function, has no prototype and cannot be constructed: a method. */
const strictArrowForwarder = globalThis.Function('call', "'use strict'; return ({ arrow () { return call(this, Array.from(arguments)); } }).arrow;");

export function RestoredFunction() {
  // A call of the restored closure continues as the call of the function of its interpreted function (see continueCall).
  const fn = markInstrumented(strictForwarder((receiver, args) => {
    const target = fn.interpretedFunction.asFunction(), {direct, conversion, native} = callOf(fn, receiver, args);
    return continueCall(target, {direct, passOn: !!nativeCaller() || direct || native, conversion, native}, () => Reflect.apply(target, receiver, args));
  }));
  Object.defineProperty(fn, Symbol.for('lively-serialize-closure'), {configurable: true, value(pool, snapshots, path) {
    return savesClosure(this.interpretedFunction) ? serializeManagedFunction(this, this.interpretedFunction, pool, snapshots, path) : undefined;
  }});
  defineClosureSaving(fn, () => savesClosure(fn.interpretedFunction));
  // An interpreted caller calls an async function, which owns its suspension, without interpreting it.
  Object.defineProperty(fn, Symbol.for('lively-debug-async'), {configurable: true, get: () => isAsyncFunction(fn.interpretedFunction?.node)});
  fn.__after_deserialize__ = function() {
    if (!fn.interpretedFunction.node) { fn.interpretedFunction._restoredFunction = fn; return; }
    // A closure restored inside a scope of its scope chain, such as a variable of that scope, completes with that scope.
    for (let scope = fn.interpretedFunction.lexicalScope; scope; scope = scope.parentScope)
      if (scope.restoredClosures) return scope.restoredClosures.push(fn);
    Object.assign(fn, fn.interpretedFunction.asFunction());
    Object.defineProperty(fn, 'name', {value: fn.interpretedFunction.name() || '', configurable: true});
  };
  return fn;
}

const astNodePrototype = Object.getPrototypeOf(parse(''));
/**
 * Give the nodes of the restored AST `node` the prototype of parsed nodes: a saved node is an expression that
 * restores plain objects, and the next save writes a node again as such an expression.
 */
function restoreNodePrototypes(node) {
  if (!node || typeof node !== 'object' || Object.getPrototypeOf(node) === astNodePrototype) return;
  if (Array.isArray(node)) return node.forEach(restoreNodePrototypes);
  if (typeof node.type === 'string') Object.setPrototypeOf(node, astNodePrototype);
  Object.values(node).forEach(restoreNodePrototypes);
}

/** The unsaved class (see unsavedClass) of a binding cell of the scopes of the interpreted function `interpreted`, or undefined. */
function unsavedClassOf(interpreted, serializer) {
  const scopes = [interpreted.lexicalScope, interpreted.capturedFrameState && Scope.recreateFromFrameState(interpreted.capturedFrameState)];
  for (let scope of scopes) {
    for (; scope; scope = scope.getParentScope()) {
      for (const cell of Object.values(bindingCells(scope.getMapping()) || {})) {
        const unsaved = unsavedClass(cell, serializer);
        if (unsaved) return unsaved;
      }
    }
  }
}

/**
 * Whether a snapshot saves the closure that runs the interpreted function `interpreted`: one that debugged code
 * created while the computation that created it is suspended (see newComputation in exception.js) or when its
 * module retains runtime closures, and one that no computation created, such as a retained runtime closure that a
 * snapshot restored.
 */
export function savesClosure(interpreted) {
  const {computation} = interpreted;
  return computation === undefined || isSuspendedComputation(computation) || !!interpreted.lexicalScope?.debugModule()?.retainRuntimeClosures;
}

const savesClosureKey = Symbol.for('lively-debug-saves-closure');
/** Define on the closure `fn` of debugged code whether a save keeps it, which `saves` answers (see functionSaved). */
export function defineClosureSaving(fn, saves) {
  Object.defineProperty(fn, savesClosureKey, {configurable: true, get: saves});
}

/**
 * Whether a save keeps the function `fn`: a closure of debugged code that the save keeps (see savesClosure), a
 * function with a serializer of its own, such as a retained runtime closure, and a function that its module holds,
 * such as a class or a top-level function, which a saved frame refers to through its module (see moduleReference in
 * lively.serializer2).
 */
function functionSaved(fn, serializer) {
  const saves = fn[savesClosureKey];
  if (saves !== undefined) return saves;
  return typeof fn[Symbol.for('lively-serialize-closure')] === 'function' || typeof fn.__serialize__ === 'function' || !!serializer.moduleReference(fn);
}

const unsavedFunctionWarnings = debuggerState.unsavedFunctionWarnings ||= new WeakMap();
/**
 * Warn once in the save of `pool` that the function `value` that `binding`, a variable, the receiver or an argument of a
 * saved frame, holds is not saved (see functionSaved), as a native function, a bound function or a callback that native code
 * created: it restores as undefined.
 */
function warnUnsavedFunction(pool, binding, value) {
  if (typeof value !== 'function') return;
  try { if (functionSaved(value, pool.expressionSerializer)) return; } catch (error) { /* warn */ }
  const warned = savedOnce(unsavedFunctionWarnings, pool, pool, () => new Set());
  if (warned.has(value)) return;
  warned.add(value);
  console.warn(`Lively debugger: ${binding} of a saved frame holds ${value.name ? 'the function ' + value.name : 'an anonymous function'}, ` +
    'which is not saved and restores as undefined: a save keeps the closures of the stopped computation and the functions that their module holds');
}

const unsavedClassWarnings = debuggerState.unsavedClassWarnings ||= new Set();
/**
 * Save the function `fn` that runs the interpreted function `interpreted`. A function in a scope of a method of a
 * class that saved code cannot refer to, such as a class defined in a function (see unsavedClass), is not saved, as a
 * closure that native code creates, and the first one of each class warns; with `rejectsUnsavedClasses`, as for
 * retained runtime closures, the save throws.
 */
export function serializeManagedFunction(fn, interpreted, pool, snapshots, path, rejectsUnsavedClasses = false) {
  const unsaved = !rejectsUnsavedClasses && unsavedClassOf(interpreted, pool.expressionSerializer);
  if (unsaved) {
    const name = unsaved.cls?.name || '<anonymous>', key = unsaved.moduleId + ' ' + name;
    if (!unsavedClassWarnings.has(key)) {
      unsavedClassWarnings.add(key);
      console.warn(`Lively debugger: closures of the class ${name} in ${unsaved.moduleId || 'an unknown module'} are not saved: the class has no stable module reference`);
    }
    return undefined;
  }
  const ref = pool.add(fn);
  if (snapshots[ref.id]) return ref.asRefForSerializedObjMap(ref.currentRev);
  const snapshot = snapshots[ref.id] = {rev: ref.currentRev, props: {}};
  pool.classHelper.addClassInfo(ref, {constructor: RestoredFunction}, snapshot);
  snapshot.props.interpretedFunction = {value: ref.snapshotProperty(ref.id, interpreted, path.concat('interpretedFunction'), snapshots, pool)};
  return ref.asRefForSerializedObjMap(ref.currentRev);
}

const binaryOperators = {
  '==': (a, b) => a == b, '!=': (a, b) => a != b, '===': (a, b) => a === b, '!==': (a, b) => a !== b,
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
  '<<': (a, b) => a << b, '>>': (a, b) => a >> b, '>>>': (a, b) => a >>> b,
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b, '%': (a, b) => a % b,
  '**': (a, b) => a ** b, '|': (a, b) => a | b, '^': (a, b) => a ^ b, '&': (a, b) => a & b,
  'in': (a, b) => a in b, 'instanceof': (a, b) => a instanceof b
};

/** Apply the binary `operator` to `left` and `right`. */
function binaryOperation(operator, left, right) {
  const operation = binaryOperators[operator];
  if (!operation) throw new Error('No semantics for BinaryExpression with ' + operator + ' operator!');
  return operation(left, right);
}

/** Delete the property `key` of `object` as sloppy-mode `delete` does, returning false for a property that remains. */
function deleteMember(object, key, strict) {
  if (object == null) throw new TypeError('Cannot convert undefined or null to object');
  const deleted = Reflect.deleteProperty(Object(object), key);
  if (!deleted && strict) throw new TypeError("Cannot delete property '" + String(key) + "' of " + Object.prototype.toString.call(object));
  return deleted;
}

/** The function declarations among the statements `nodes`, which a block binds at its start. */
function functionDeclarations(nodes) { return nodes.filter(node => node.type === 'FunctionDeclaration'); }

/**
 * Whether the exception `error`, which no catch clause of the frame `frame` or of its callers receives, stops the
 * computation `computation` in the debugger before the finally blocks around it run. An Error stops a computation of
 * run(). A computation that a call of the module debugger or of a function without module starts (one with `passOn`,
 * see newComputation) stops only for a caller outside debugged code (`passOn` false) and when one of its frames runs a
 * function of a module whose interception is enabled explicitly, as the module debugger opens the debugger for it (see
 * deliver in module-debugger.js), also while a debugger holds the computation: the frame and its callers, the frames
 * that the exception left (its `unwind`, see withDebugModule in exception.js) and, in the running computation, the
 * frames that run around them (see runningCallers). Other exceptions pass on as natively, to the caller of the
 * computation once they leave its frames (see ThrowCompletion in stackReification.js).
 */
export function exceptionStops(error, frame, computation = currentComputation(), unwind) {
  if (!(error instanceof Error)) return false;
  if (typeof computation?.passOn !== 'boolean') return true;
  if (computation.passOn) return false;
  if (unwind?.leftEnabledModule || runsEnabledModule(frame) || runsEnabledModule(unwind?.top)) return true;
  const callers = computation === currentComputation() && runningCallers();
  return !!callers && (callers.enabledFrames > 0 || callers.frames.some(runsEnabledModule));
}

/** Whether `frame` or one of its callers runs a function of a module whose interception is enabled explicitly. */
function runsEnabledModule(frame) {
  for (; frame; frame = frame.getParentFrame() || frame.resumeCaller) {
    if (frame.getScope().debugModule()?.explicitDebugging) return true;
  }
  return false;
}

/**
 * Whether the exception `error`, which leaves `node` of the running frame `frame`, or without a frame the try statement
 * of rewritten code that receives it (see __lvExceptionStops in exception.js), stops the computation before the finally
 * blocks around it run: no try statement of the frame, of its callers or of the code that runs around them in the
 * computation receives it (see canCatchAt and callersCatch), and it stops the computation (see exceptionStops).
 * `unwind` is the UnwindException of `error`, if any.
 */
export function stopsBeforeFinally(error, unwind, frame, node) {
  if (frame?.catchesExceptionAt(node) || callersCatch()) return false;
  return exceptionStops(error, frame, currentComputation(), unwind);
}

/** The value that a logical assignment returns instead of assigning one. */
const unassigned = Symbol('unassigned');

/** The Number or BigInt that `++` and `--` convert `value` to. */
function toNumeric(value) { return -(-value); }

/** The property key that `value` converts to, as a member access converts its computed key once. */
function toPropertyKey(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') ? Reflect.ownKeys({[value]: undefined})[0] : value;
}

/** The getter or setter (`kind`) of the property `key` that `object` owns or inherits, as __lookupGetter__ finds it. */
function lookupAccessor(object, key, kind) {
  for (let owner = Object(object); owner; owner = Reflect.getPrototypeOf(owner)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(owner, key);
    if (descriptor) return descriptor[kind];
  }
}

export class Interpreter {

  constructor({captureErrors = false} = {}) {
    this.captureErrors = captureErrors;
    this.breakAtStatement = false; // for e.g. step over
    this.breakAtCall    = false; // for e.g. step into
  }

  get statements() { 
     return ['EmptyStatement', 'ExpressionStatement', 'IfStatement', 'LabeledStatement', 'BreakStatement', 'ContinueStatement', 'WithStatement', 'SwitchStatement', 'ReturnStatement', 'ThrowStatement', 'WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'DebuggerStatement', 'VariableDeclaration', 'FunctionDeclaration', 'SwitchCase'] // without BlockStatement and TryStatement
  }

  run(node, optMapping) {
    var program = new Function(node),
        frame = Frame.create(program, optMapping);
    program.lexicalScope = frame.getScope(); // FIXME
    return this.runWithFrameAndResult(node, frame, undefined);
  }

  runWithContext(node, ctx, optMapping) {
    var program = new Function(node),
        frame = Frame.create(program);
    if (optMapping != null) {
      var parentScope = new Scope(optMapping);
      frame.getScope().setParentScope(parentScope);
    }
    program.lexicalScope = frame.getScope(); // FIXME
    frame.setThis(ctx);
    return this.runWithFrameAndResult(node, frame, undefined);
  }

  runWithFrame(node, frame, lastResult) {
    var isFunction = node.type == 'FunctionDeclaration' || node.type =='FunctionExpression' || node.type === 'ArrowFunctionExpression',
        result;
    try { result = this.runWithFrameAndResult(isFunction ? node.body : node, frame, lastResult); }
    catch (error) {
      // The return of a frame that is no generator from its position (see GeneratorReturn) completes the frame.
      if (error?.isGeneratorReturn && !frame.generator) return frame.completeReturnValue(error.value);
      throw error;
    }
    if (frame.returnTriggered || !isFunction || node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement')
      return frame.completeReturnValue(result);
    return frame.completeReturnValue(undefined);
  }

  runFromPC(frame, lastResult) {
    return this.runWithFrame(frame.getOriginalAst(), frame, lastResult);
  }

  runWithFrameAndResult(node, frame, result) {
    var state = {
      currentFrame: frame,
      labels: {},
      result: result
    };
    if (!frame.isResuming()) this.evaluateDeclarations(node, frame);

    try {
      // Interpreted code is instrumented: the functions it calls have no native caller.
      withNativeCaller(null, () => this.accept(node, state));
    } catch (e) {
      if (lively.Config && lively.Config.loadRewrittenCode && e?.unwindException)
        e = e.unwindException;
      if (e?.isUnwindException && !frame.isResuming()) {
        frame.setPC(custom.findNodeByAstIndex(frame.getOriginalAst(), e.error.astIndex));
        e.shiftFrame(frame);
      }
      throw e;
    }
    // finished execution, remove break
    this.breakAtStatement = false;
    return state.result;
  }

  setVariable(name, state) {
    var scope = state.currentFrame.getScope();
    // Sloppy code creates a global for an undeclared name, strict code throws a ReferenceError.
    if (name != 'arguments')
      scope = scope.findScope(name, !state.currentFrame.isStrict()).scope;
    scope.set(name, state.result);
  }

  /**
   * The object and the key of the member expression `node`, each evaluated once: a read of `node` that
   * follows uses them instead of evaluating them again. The member assignment or update `assignment` keeps
   * them in slots of its frame in each evaluation, as its rewritten code does (see memberUpdate in rewriter.js):
   * a frame that resumes in the assignment after one of them takes it from its slot, unless the frame resumes at
   * an exception of the member read, whose operands run again.
   */
  memberReference(node, state, assignment) {
    const frame = state.currentFrame, pc = assignment && frame.isResuming() && frame.getPC();
    const encloses = (outer, inner) => outer.start <= inner.start && outer.end >= inner.end;
    let after = pc && encloses(assignment, pc) && (pc !== node || frame.isAlreadyComputed(node));
    const evaluate = (part, name) => {
      const slot = name + assignment?.astIndex;
      // A frame that resumes inside the object or the key continues there, and evaluates the key after the object again.
      if (after && encloses(part, pc)) after = false;
      else if (after && Object.prototype.hasOwnProperty.call(frame.alreadyComputed, slot)) return frame.alreadyComputed[slot];
      this.accept(part, state);
      if (assignment) frame.alreadyComputed[slot] = state.result;
      return state.result;
    };
    const object = evaluate(node.object, '__assignObject_');
    const key = node.property.type !== 'Identifier' || node.computed ? toPropertyKey(evaluate(node.property, '__assignKey_')) : node.property.name;
    return state.memberReference = {node, object, key};
  }

  /**
   * Whether the interpreter calls the accessor `func` itself, as an implicit call that can stop and that Step Into
   * enters: an accessor of debugged code or one with a debugger statement. Other accessors run natively, through
   * the traps of proxies, as the native callers of the functions that they call.
   */
  callsAccessor(func) {
    return !!func && (isInstrumented(func) || func.livelyDebuggingEnabled === true || this.functionHasDebugger(func));
  }

  /**
   * Assign `value` to the member `node` of `reference` (evaluated now if absent) and make it the result.
   * A setter runs as an implicit call of `site`, the expression whose value is `siteValue`.
   */
  setSlot(node, state, site = node, siteValue = state.result, reference) {
    if (node.type != 'MemberExpression')
      throw new Error('setSlot can only be called with a MemberExpression node');
    var value = state.result;
    if (!reference) {
      reference = this.memberReference(node, state);
      delete state.memberReference;
    }
    var {object: obj, key: prop} = reference;
    var setter = obj != null && lookupAccessor(obj, prop, 'set');
    if (this.callsAccessor(setter)) {
      const frame = state.currentFrame;
      // A resumed setter completes the expression with its value instead of the setter result.
      frame.setterResult = {astIndex: site.astIndex, value: siteValue};
      this.invokeImplicitly(site, obj, setter, [value], state);
      delete frame.setterResult;
    } else if (obj === state.currentFrame.arguments && state.currentFrame.aliasesArguments()) {
      obj[prop] = value;
      state.currentFrame.setArguments(obj);
    } else if (state.currentFrame.isStrict() && obj != null) {
      // A strict assignment that cannot set the property throws, as for a frozen object or a primitive value.
      const assign = () => Reflect.set(Object(obj), prop, value, obj);
      if (!(setter ? withNativeCaller(setter, assign) : assign()))
        throw new TypeError("Cannot assign to read only property '" + String(prop) + "' of " + (typeof obj === 'object' ? 'object' : typeof obj));
    } else if (setter) {
      withNativeCaller(setter, () => { obj[prop] = value; });
    } else {
      obj[prop] = value;
    }
    state.result = value;
  }

  evaluateDeclarations(node, frame) {
    // lookup all the declarations but stop at new function scopes; nested blocks bind their own function declarations
    var self = this, functions = new Set(Array.isArray(node.body) ? node.body : []);
    custom.matchNodes(node, {
      VariableDeclaration: (node, state, depth, type)  =>{
        if (type != 'VariableDeclaration') return;
        if (node.kind !== 'var') return;
        query.helpers.declIds(node.declarations.map(decl => decl.id)).forEach(function(id) {
          const scope = frame.getScope(), parameters = scope.isBodyScope && scope.getParentScope();
          // A var of a body with a scope of its own starts with the value of the parameter of its name.
          if (parameters && !scope.has(id.name) && parameters.has(id.name)) scope.set(id.name, parameters.get(id.name));
          else scope.addToMapping(id.name);
        });
      },
      FunctionDeclaration: (node, state, depth, type) => {
        if (type != 'FunctionDeclaration') return;
        if (functions.has(node)) return self.visitFunctionDeclaration(node, { currentFrame: frame });
        // Sloppy code also binds the function of a block as a variable of the function (see bindBlockFunction).
        if (annexBFunctions(frame.getOriginalAst()).has(node)) frame.getScope().addToMapping(node.id.name);
      }
    }, null, { visitors: custom.visitors.stopAtFunctions });
  }

  /**
   * Call `func` with `recv` and `argValues` from `frame`, or with `isNew` construct it, with `newTarget` as new.target
   * when it is another constructor, as through Reflect.construct.
   */
  invoke(recv, func, argValues, frame, isNew, newTarget) {
    if (typeof func !== 'function') throw new TypeError(String(func) + ' is not a function');
    // The calls of parameter default values and computed parameter keys cannot wait for the debugger: the frame
    // whose parameters they initialize has not started and is no caller of their frames. They run past their stops.
    if (this.initializesParameters) return callAtNativeBoundary(() => {
      this.initializesParameters = false;
      try { return this.invoke(recv, func, argValues, null, isNew, newTarget); } finally { this.initializesParameters = true; }
    }, false, true);
    const generatorMethod = func === ManagedGenerator.prototype.next ? 'next' : func === ManagedGenerator.prototype.throw ? 'throw' : func === ManagedGenerator.prototype.return ? 'return' : null;
    if (recv instanceof ManagedGenerator && generatorMethod) {
      // Only Step Into continues stepping in the generator.
      if (!this.breakAtCall) return recv.advance(generatorMethod, argValues[0], frame, new Interpreter({captureErrors: this.captureErrors}));
      this.breakAtCall = false;
      this.breakAtStatement = true;
      return recv.advance(generatorMethod, argValues[0], frame, this);
    }
    // Calls through call, apply, Reflect.apply or a function that debugged code bound, and constructions of a debugged
    // function through Reflect.construct or such a bound function, are calls of this frame of the function they forward
    // to (see forwardedCall): the frame interprets a debugged one. Reflect.construct of another function, such as a
    // class, runs natively.
    const forwarded = forwardedCall(func, recv, argValues, isNew ? newTarget || func : undefined);
    if (forwarded && typeof forwarded.target === 'function' &&
        (!forwarded.construct || isInstrumented(forwarded.target) && isConstructor(forwarded.newTarget))) {
      // Use the native argument-list conversion before interpreting callbacks.
      const args = Array.isArray(forwarded.args) ? forwarded.args : Reflect.apply(Array.of, undefined, forwarded.args);
      return this.invoke(forwarded.receiver, forwarded.target, args, frame, forwarded.construct,
        forwarded.construct && forwarded.newTarget !== forwarded.target ? forwarded.newTarget : undefined);
    }
    const replacement = !isNew && interpretedArrayMethod(func);
    if (replacement && this.mayStop(argValues[0])) {
      // Step Into enters the first callback that the replacement calls, and the next statement of the caller
      // when it calls none.
      const interpreter = new Interpreter({captureErrors: this.captureErrors});
      if (this.shouldHaltAtNextCall()) { this.breakAtCall = false; interpreter.breakAtCall = true; }
      return withNativeCaller(null, () => replacement.forInterpretation(interpreter, undefined, frame).apply(recv, argValues));
    }
    // Async module calls must keep their own Promise/suspension boundary even
    // when their caller is being resumed by the interpreter.
    if (!isNew && func[Symbol.for('lively-debug-async')]) return this.callAsInstrumentedCode(func, recv, argValues, () => Reflect.apply(func, recv, argValues), frame);
    var origFunc = func;
    // A wrapper of debugged code that is no function of the debugger, such as a Proxy with an apply trap, is called as it is.
    const wrapper = !isInstrumented(func) && !this.isNative(func) && (func.isInterpretableFunction === true || func.livelyDebuggingEnabled === true);

    if (!wrapper && (this.shouldHaltAtNextCall() || !this.isNative(func) && func.livelyDebuggingEnabled || this.functionHasDebugger(func)))
      func = this.fetchInterpretedFunction(func) || func;

    const interpreted = !wrapper && this.shouldInterpret(frame, func);
    if (interpreted) {
      if (this.shouldHaltAtNextCall()) {
        this.breakAtCall = false;
        this.breakAtStatement = false;
        func = func.startHalted(this, isNew ? newTarget || origFunc : undefined, frame);
      } else {
        func = func.forInterpretation(new Interpreter({captureErrors: this.captureErrors}), isNew ? newTarget || origFunc : undefined, frame);
      }
    }
    // An uninstrumented callee is the native caller of the instrumented functions it calls.
    if (isNew) {
      // Constructors that run natively, such as ES classes, need construct semantics and their own new.target.
      if (!interpreted) return this.callAsInstrumentedCode(func, undefined, argValues, () => Reflect.construct(func, argValues, newTarget || func), frame);
      recv = this.newObject(newTarget || origFunc);
    }

    var result = interpreted ? withNativeCaller(null, () => func.apply(recv, argValues))
      : this.callAsInstrumentedCode(func, recv, argValues, () => markBoundFunction(func, recv, argValues, func.apply(recv, argValues)), frame);
    if (isNew && !obj.isObject(result) && typeof result !== 'function')
      return recv;
    return result;
  }

  /**
   * Run `call` of the function `func` that the interpreted `frame` calls with `recv` and `args` at its `callSite`: the
   * code that runs meanwhile sees the frame among its callers (see withCallingFrame).
   */
  callAsInstrumentedCode(func, recv, args, call, frame) {
    const previous = enterCall(func, recv, args);
    try { return withCallingFrame(frame, call); } finally { leaveCall(previous); }
  }

  /**
   * Invoke `func`, which `node` of the current frame calls implicitly, such as an accessor or an
   * iterator method. A stop or a step in the callee suspends the frame at `node`.
   */
  invokeImplicitly(node, recv, func, args, state) {
    const frame = state.currentFrame;
    frame.callSite = node;
    try { return this.invoke(recv, func, args, frame, false); }
    catch (e) {
      if (lively.Config && lively.Config.loadRewrittenCode && e?.unwindException) e = e.unwindException;
      if (e?.isUnwindException && !frame.isResuming()) {
        frame.setPC(node);
        e.shiftFrame(frame);
      }
      throw e;
    }
  }

  /** Whether a call of `func` can stop or be stepped into: a function of debugged code or one with a debugger statement. */
  mayStop(func) {
    return typeof func === 'function' && (isInstrumented(func) || func.livelyDebuggingEnabled === true ||
      func.isInterpretableFunction === true || this.functionHasDebugger(func));
  }

  isNative(func) {
    if (!this._nativeFuncRegex) this._nativeFuncRegex = /\{\s+\[native\scode\]\s+\}$/;
    return this._nativeFuncRegex.test(func.toString());
  }

  shouldInterpret(frame, func) {
    return !this.isNative(func) && !!func.isInterpretableFunction;
  }

  functionHasDebugger(func) {
    if (typeof func !== 'function' || !/\bdebugger\s*;/.test(func.toString())) return false;
    let ast;
    // A function whose source lively.ast cannot read runs natively.
    try { ast = runtimeFunctionAst(func); }
    catch (error) { if (error instanceof SyntaxError) return false; throw error; }
    return containsSyntax(removeRuntimeClosureAnnotations(ast), ['DebuggerStatement']);
  }

  /** The object that `new func` passes as receiver: one that inherits from the prototype of `func`. */
  newObject(func) {
    const prototype = func.prototype;
    return Object.create(prototype !== null && (typeof prototype === 'object' || typeof prototype === 'function') ? prototype : Object.prototype);
  }

  haltAtNextStatement() {
    this.breakAtStatement = true;
  }

  shouldHaltAtNextStatement(node) {
    return this.breakAtStatement;
  }

  stepToNextStatement(frame) {
    this.haltAtNextStatement();
    try { // should throw Break
      return frame.isResuming() ?
        this.runFromPC(frame) :
        this.runWithFrame(frame.getOriginalAst(), frame);
    } catch (e) {
      // TODO: create continuation
      if (!e?.isUnwindException && !e?.unwindException) throw e;
      if (e.isUnwindException && e.error.toString() == 'Break')
        e = e.error;
      return e;
    }
  }

  haltAtNextCall() {
    this.breakAtCall = true;
  }

  shouldHaltAtNextCall(node) {
    return this.breakAtCall;
  }

  stepToNextCallOrStatement(frame) {
    this.haltAtNextCall();
    return this.stepToNextStatement(frame);
  }

  resumeToAndBreak(node, frame) {
    frame.setPC(node);
    this.breakOnResume = true;
    return this.runFromPC(frame);
  }

  findNodeLabel(node, state) {
    return Object.getOwnPropertyNames(state.labels).reduce(function(res, label) {
      if (state.labels[label] === node) res = label;
      return res;
    }, undefined);
  }

  wantsInterpretation(node, frame) {
    if (node.type == 'FunctionDeclaration')
      return false; // is done in evaluateDeclarations()

    if (!frame.isResuming()) return true;

    // Have we reached the statement the pc is in already? If yes then we
    // need to resume interpretation
    if (frame.resumeHasReachedPCStatement()) return true;

    // An enclosing branch may need its recorded condition to reach the pc.
    if (frame.isAlreadyComputed(node)) return true;

    // is the pc is in sub-ast of node? return false if not
    if (node.astIndex < frame.pcStatement.astIndex) return false;

    return true;
  }

  fetchInterpretedFunction(func) {
    // ES class syntax is not interpreted; such constructors run natively like built-ins, and so do the helpers that
    // lowered code calls, such as the `_get` of lowered `super` (see lively-debug-native).
    if (typeof func !== 'function' || this.isNative(func) || func[Symbol.for('lively-debug-native')] || /^class\b/.test(func.toString())) return null;
    if (func.isInterpretableFunction !== undefined) return func;
    const closure = nativeFrameClosure(func);
    if (closure) return new Function(closure.ast, Scope.recreateFromFrameState(closure.frameState), func).asFunction();
    if (!func.livelyDebuggingEnabled) {
      let ast;
      recordModuleFunction(func);
      try { ast = removeRuntimeClosureAnnotations(runtimeFunctionAst(func, {locations: true, addSource: true, addAstIndex: true})); }
      catch (error) { if (error instanceof SyntaxError) return null; throw error; }
      // A function whose syntax the debugger cannot run, or cannot parse, runs natively.
      if (unsupportedSyntax(ast)) return null;
      inferFunctionNames(ast);
      const names = freeVariableNames(ast).filter(name => !(name in Global));
      // A recorded function runs at once with its recorded bindings, which hold the module variables that it uses, also
      // those named like globals (see addRecorderBindings), and with the globals that it uses, also absent ones (see
      // unboundNames). A function whose bindings only the desktop reader supplies, and a function of a bundled module,
      // whose source is read before it runs (see recordBundledFunction), run after an unwind that prepares them (see
      // settleBindings).
      const bindings = func[Symbol.for('lively-debug-bindings')];
      if (bindings) addRecorderBindings(bindings, ast);
      if (bundledModuleFunction(func) || unboundNames(func, bindings, names).length)
        throw new UnwindException({reason: 'bindings', func, names, toString() { return 'Function bindings'; }}, true);
      return new Function(ast, bindings ? new Scope(bindings, new Scope(Global)) : new Scope(Global), func).asFunction();
    }
    var topScope = Scope.recreateFromFrameState(func._cachedScopeObject);
    func = new Function(func._cachedAst, topScope, func);
    return func.asFunction();
  }

  accept(node, state) {
    function throwableBreak() {
      return new UnwindException({
        toString: function() { return 'Break'; },
        astIndex: node.astIndex,
        lastResult: state.result
      }, true);
    }

    var frame = state.currentFrame, pendingThrow, resumed = false;

    if (!this.wantsInterpretation(node, frame)) return;

    if (frame.isResuming()) {
      const pc = frame.getPC();
      // A node whose position encloses the pc runs again on the way to it, also code that a lowering generates for the
      // written code around the pc, such as the superclass method lookup of a `super` call (see lowerWrittenMethod).
      const enclosesPC = node !== pc && node.start <= pc.start && node.end >= pc.end;
      if (frame.isPCStatement(node)) frame.resumeReachedPCStatement();
      if (frame.resumesAt(node)) {
        resumed = true;
        frame.resumesNow();
        if (this.breakOnResume) {
          this.breakOnResume = false;
          throw throwableBreak();
        }
        // The call at the pc throws the exception of its callee, and the await or yield at the pc the rejection with
        // which the frame resumes; a for…of loop throws it with its completion (see visitForOfStatement).
        if (Object.prototype.hasOwnProperty.call(frame, 'pendingThrow')) {
          pendingThrow = frame.pendingThrow;
          delete frame.pendingThrow;
        } else if (Object.prototype.hasOwnProperty.call(frame, 'awaitRejection') && node.type !== 'ForOfStatement') {
          pendingThrow = {error: frame.awaitRejection};
          delete frame.awaitRejection;
        }
      }
      // A pending throw replaces the value that the node at the pc computed.
      if (!enclosesPC && !pendingThrow && frame.isAlreadyComputed(node.astIndex)) {
        state.result = frame.alreadyComputed[node.astIndex];
        return;
      }
    } else if (this.shouldHaltAtNextStatement(node) && (this.statements.includes(node.type) ||
        frame.func.node.type === 'ArrowFunctionExpression' && frame.func.node.body === node && node.type !== 'BlockStatement')) {
      if (node.type == 'DebuggerStatement')
        frame.alreadyComputed[node.astIndex] = undefined;
      // The loop runs from its start when the frame resumes (see visitForOfStatement).
      if (node.type === 'ForOfStatement') delete frame.alreadyComputed['__forOf_' + node.astIndex];
      this.breakAtStatement = false;
      this.breakAtCall = false;
      throw throwableBreak();
    }

    try {
      if (pendingThrow) throw pendingThrow.error;
      // A for…of loop or a delegating yield at which the frame resumes continues the iteration that it recorded.
      if (resumed && (node.type === 'ForOfStatement' || node.type === 'YieldExpression' && node.delegate)) state.resumedIteration = node;
      // A new iteration may suspend before overwriting its previous result.
      const recorded = node.astIndex != null && (node.type.endsWith('Expression') || node.type === 'TemplateLiteral');
      if (recorded) delete frame.alreadyComputed[node.astIndex];
      this['visit' + node.type](node, state);
      if (recorded && (typeof state.result !== 'function' || state.result.isInterpretableFunction)) frame.alreadyComputed[node.astIndex] = state.result;
    } catch (e) {
      throw this.unwindAt(node, e, frame);
    }
  }

  /**
   * The exception to throw for `e`, thrown at `node` of `frame`: an unwind that records the frame at `node`
   * when it captures errors or when it unwinds through `node` first.
   */
  unwindAt(node, e, frame) {
    if (e?.isGeneratorReturn || e?.isGeneratorThrow) return e;
    if ((this.captureErrors || lively.Config && lively.Config.loadRewrittenCode) && !(e instanceof UnwindException)) {
      if (e?.unwindException)
        e = e.unwindException;
      else {
        e = new UnwindException(e);
        frame.setPC(node);
        e.shiftFrame(frame);
      }
    }
    // Any value can be thrown, also null and undefined, and objects with an error property.
    if (!frame.isResuming() && e?.isUnwindException && e.error && e.error.toString() != 'Break') {
      frame.setPC(node);
      e.shiftFrame(frame);
    }
    return e;
  }

  /**
   * The property `key` of `object` that `site` reads without a member expression of its own: a property or rest
   * element of an object pattern, a spread in an object literal or the member of a method call. A getter of debugged
   * code runs as an implicit call of `site`, as for a member read (see visitMemberExpression), and a frame that
   * resumes at `site` continues with the value that the getter returned. The value is recorded at `site`, unless it
   * is a function that the debugger does not interpret (see accept).
   */
  readProperty(site, object, key, state) {
    const frame = state.currentFrame;
    try {
      if (frame.resumesAt(site)) {
        frame.resumesNow();
        if (Object.prototype.hasOwnProperty.call(frame, 'pendingThrow')) {
          const {error} = frame.pendingThrow;
          delete frame.pendingThrow;
          throw error;
        }
        if (frame.isAlreadyComputed(site)) return frame.alreadyComputed[site.astIndex];
      }
      delete frame.alreadyComputed[site.astIndex];
      const getter = object != null && lookupAccessor(object, key, 'get');
      const value = this.callsAccessor(getter) ? this.invokeImplicitly(site, object, getter, [], state)
        : getter ? withNativeCaller(getter, () => object[key]) : object[key];
      if (typeof value !== 'function' || value.isInterpretableFunction) frame.alreadyComputed[site.astIndex] = value;
      return value;
    } catch (e) { throw this.unwindAt(site, e, frame); }
  }

  /**
   * The copy of the own enumerable properties of `source` other than the property keys `excluded` that the spread
   * or object rest element `site` makes, reading each with readProperty. Its record (see propertyCopy) lies at
   * `'__copy_' + astIndex` of the frame while the copy runs, also in rewritten code (see __lvCopy): a frame that
   * resumes at `site` continues the copy at the property whose getter suspended it.
   */
  copyProperties(site, source, excluded, state) {
    const frame = state.currentFrame, key = '__copy_' + site.astIndex, resumed = frame.resumesAt(site) && frame.alreadyComputed[key];
    const record = resumed || (frame.alreadyComputed[key] = propertyCopy(source, excluded));
    continueCopy(record, property => this.readProperty(site, record.source, property, state), !!resumed);
    delete frame.alreadyComputed[key];
    return record.copy;
  }

  visitProgram(node, state) {
    var frame = state.currentFrame;
    for (var i = 0; i < node.body.length; i++) {
      this.accept(node.body[i], state);
      if (frame.returnTriggered) // frame.breakTriggered || frame.continueTriggered
        return;
    }
  }

  visitEmptyStatement(node, state) {
    // do nothing, not even change the result
  }

  visitBlockStatement(node, state) {
    var frame = state.currentFrame;
    const declarations = lexicalDeclarations(node.body);
    // Function-body lexical declarations live in the function scope, which hoisted function declarations close over.
    const functionBody = node === frame.getOriginalAst().body;
    const functions = functionBody ? [] : functionDeclarations(node.body);
    let blockScope = frame.getScope();
    if (declarations.length || functions.length) {
      if (!frame.isResuming()) blockScope = functionBody ? frame.getFunctionScope() : frame.enterLexicalScope(node.astIndex, {});
      else if (!(blockScope = frame.recordedLexicalScope(node.astIndex) || functionBody && frame.getFunctionScope()))
        throw new Error('Missing recorded block scope at ' + node.astIndex);
      __declareLexicalBindings(blockScope.getMapping(), declarations);
      if (!frame.isResuming()) for (const declaration of functions) this.visitFunctionDeclaration(declaration, state);
    }
    for (var i = 0; i < node.body.length; i++) {
      this.accept(node.body[i], state);
      this.bindBlockFunction(node.body[i], frame);
      if (frame.returnTriggered || frame.breakTriggered || frame.continueTriggered)
        break;
    }
    if ((declarations.length || functions.length) && blockScope.lexicalNodeIndex === node.astIndex) frame.setScope(blockScope.getParentScope());
  }

  /** When sloppy code evaluates the function declaration `node` of a block, it assigns the function to the variable of the function. */
  bindBlockFunction(node, frame) {
    if (node.type === 'FunctionDeclaration' && !frame.isResuming() && annexBFunctions(frame.getOriginalAst()).has(node))
      frame.getFunctionScope().set(node.id.name, frame.lookup(node.id.name));
  }

  visitExpressionStatement(node, state) {
    this.accept(node.expression, state);
  }

  visitIfStatement(node, state) {
    var oldResult = state.result,
        frame = state.currentFrame;
    this.accept(node.test, state);
    var condVal = state.result;
    if (node.test.astIndex != null) frame.alreadyComputed[node.test.astIndex] = condVal;
    state.result = oldResult;

    if (condVal) {
      this.accept(node.consequent, state);
    } else if (node.alternate) {
      this.accept(node.alternate, state);
    }
  }

  visitLabeledStatement(node, state) {
    var frame = state.currentFrame,
        label = node.label.name;
    state.labels[label] = node.body;
    this.accept(node.body, state);
    delete state.labels[label];
    if (frame.breakTriggered)
      frame.stopBreak(label);
    if (frame.continueTriggered)
      frame.stopContinue(label);
  }

  visitBreakStatement(node, state) {
    state.currentFrame.triggerBreak(node.label ? node.label.name : undefined);
  }

  visitContinueStatement(node, state) {
    state.currentFrame.triggerContinue(node.label ? node.label.name : undefined);
  }

  visitWithStatement(node, state) {
    var frame = state.currentFrame,
        oldResult = state.result;
    this.accept(node.object, state);
    var lexicalObj = state.result;
    state.result = oldResult;
    var withScope = frame.enterLexicalScope(node.astIndex, lexicalObj);
    this.accept(node.body, state);
    state.currentFrame.setScope(withScope.getParentScope());
  }

  visitSwitchStatement(node, state) {
    const frame = state.currentFrame, result = state.result;
    this.accept(node.discriminant, state);
    const discriminant = state.result;
    if (node.discriminant.astIndex != null) frame.alreadyComputed[node.discriminant.astIndex] = discriminant;
    state.result = result;
    // The cases share one block scope for their let, const and function declarations.
    const statements = node.cases.flatMap(switchCase => switchCase.consequent);
    const declarations = lexicalDeclarations(statements), functions = functionDeclarations(statements);
    if (!declarations.length && !functions.length) return this.runSwitchCases(node, discriminant, state);
    let switchScope;
    if (!frame.isResuming()) switchScope = frame.enterLexicalScope(node.astIndex, {});
    else if (!(switchScope = frame.recordedLexicalScope(node.astIndex))) throw new Error('Missing recorded switch scope at ' + node.astIndex);
    __declareLexicalBindings(switchScope.getMapping(), declarations);
    if (!frame.isResuming()) for (const declaration of functions) this.visitFunctionDeclaration(declaration, state);
    this.runSwitchCases(node, discriminant, state);
    frame.setScope(switchScope.getParentScope());
  }

  /**
   * Run the cases of the switch statement `node` that match the value `leftVal` of its discriminant, from the
   * first matching case or else from the default case on. A resumed frame continues in the case that holds its pc
   * (the case itself or a node in it): the cases before it did not match, and a pc in its test evaluates that test.
   */
  runSwitchCases(node, leftVal, state) {
    const frame = state.currentFrame, result = state.result, pc = frame.getPC(), cases = node.cases;
    const holds = (outer, inner) => !!outer && outer.start <= inner.start && inner.end <= outer.end;
    const resumed = pc ? cases.findIndex(switchCase => holds(switchCase, pc)) : -1;
    let entry = resumed >= 0 && !holds(cases[resumed].test, pc) ? resumed : -1;
    for (let i = Math.max(resumed, 0); entry < 0 && i < cases.length; i++) {
      if (!cases[i].test) continue;
      this.accept(cases[i].test, state);
      if (leftVal === state.result) entry = i;
      state.result = result;
    }
    if (entry < 0) entry = cases.findIndex(switchCase => !switchCase.test);
    for (let i = entry; entry >= 0 && i < cases.length; i++) {
      this.accept(cases[i], state);
      // A break, a continue and a return end the switch; only an unlabeled break stops there.
      if (frame.breakTriggered) { frame.stopBreak(); return; }
      if (frame.continueTriggered || frame.returnTriggered) return;
    }
  }

  visitReturnStatement(node, state) {
    if (node.argument)
      this.accept(node.argument, state);
    else
      state.result = undefined;
    state.currentFrame.triggerReturn();
  }

  visitTryStatement(node, state) {
    const frame = state.currentFrame, key = '__finally_' + node.astIndex, pc = frame.getPC();
    // The completion that the finally block delays holds while the frame resumes in the finally block.
    let completion = pc && node.finalizer && node.finalizer.start <= pc.start && pc.end <= node.finalizer.end ? frame.alreadyComputed[key] : undefined;
    const inHandler = pc && node.handler && node.handler.start <= pc.start && pc.end <= node.handler.end;
    if (!completion) {
      // The handler and the finalizer of a thrown exception run in the scope of the try statement.
      const scope = frame.isResuming() ? frame.scopeAt(node) : frame.getScope();
      completion = {};
      try {
        try { if (!inHandler) this.accept(node.block, state); }
        catch (error) {
          if (error?.isGeneratorReturn || !node.handler) throw error;
          const unwind = error?.isUnwindException ? error : error?.unwindException;
          if (unwind) {
            if (isControlSignal(unwind.error)) throw unwind;
            error = this.releaseCaughtUnwind(unwind, frame);
          }
          frame.setScope(scope);
          state.error = error?.isGeneratorThrow ? error.value : error;
          this.accept(node.handler, state);
          delete state.error;
        }
        if (inHandler) this.accept(node.handler, state);
      } catch (error) {
        const unwind = error?.isUnwindException ? error : error?.unwindException;
        // The finalizer runs before a catch clause of this frame or of a caller receives the exception, when it can
        // replace the exception (see completesAbruptly) and when the exception does not stop (see stopsBeforeFinally);
        // other unwinds keep the frame at the stop or throw.
        if (unwind && (isControlSignal(unwind.error) || !node.finalizer || !completesAbruptly(node.finalizer) &&
            stopsBeforeFinally(unwind.error, unwind, frame, node))) throw error;
        completion.error = unwind ? this.releaseCaughtUnwind(unwind, frame) : error;
        completion.hasError = true;
        frame.setScope(scope);
      }
      Object.assign(completion, {value: state.result, returning: frame.returnTriggered, breaking: frame.breakTriggered, continuing: frame.continueTriggered});
      if (node.finalizer) frame.alreadyComputed[key] = completion;
    }
    if (node.finalizer) {
      frame.returnTriggered = false;
      frame.breakTriggered = null;
      frame.continueTriggered = null;
      const abandon = completion.error?.abandons ? completion.error : null;
      if (abandon) this.runAbandonedFinalizer(node.finalizer, state, abandon);
      else this.accept(node.finalizer, state);
      delete frame.alreadyComputed[key];
      if (!abandon && (frame.returnTriggered || frame.breakTriggered || frame.continueTriggered)) return;
    }
    frame.returnTriggered = completion.returning;
    frame.breakTriggered = completion.breaking;
    frame.continueTriggered = completion.continuing;
    if (completion.returning) state.result = completion.value;
    if (completion.hasError) throw completion.error;
  }

  /**
   * Run the finally block `finalizer` of a frame whose computation is abandoned (see FrameAbandon): an exception that it
   * throws goes to the report of `abandon`, and the frame unwinds further.
   */
  runAbandonedFinalizer(finalizer, state, abandon) {
    try { this.accept(finalizer, state); } catch (error) {
      const unwind = error?.isUnwindException ? error : error?.unwindException;
      if (error?.isGeneratorReturn || error?.isGeneratorThrow || unwind && isControlSignal(unwind.error)) throw error;
      abandon.report(unwind ? this.releaseCaughtUnwind(unwind, state.currentFrame) : error);
    }
  }

  /** The error of `unwind`, which a try statement of `frame` handles: the frame continues without a pc. */
  releaseCaughtUnwind(unwind, frame) {
    __closeIteratorsAfterCatch(unwind);
    frame.setPC(null);
    return unwind.release();
  }

  visitCatchClause(node, state) {
    var frame = state.currentFrame;
    if (!frame.isResuming() || state.hasOwnProperty('error')) {
      const scope = frame.enterLexicalScope(node.astIndex, {});
      if (node.param) this.bindPattern(node.param, state.error, state, (id, value) => scope.set(id.name, value));
    }
    this.accept(node.body, state);
    frame.setScope(frame.getScope().getParentScope()); // restore original scope
  }

  visitThrowStatement(node, state) {
    this.accept(node.argument, state);
    throw state.result;
  }

  visitWhileStatement(node, state) {
    var result = state.result,
        frame = state.currentFrame;
    this.accept(node.test, state);
    var testVal = state.result;
    state.result = result;

    if (frame.isResuming()) testVal = true; // resuming node inside loop
    while (testVal) {
      this.accept(node.body, state);
      result = state.result;

      if (frame.breakTriggered) {
        frame.stopBreak(); // only non-labled break
        break;
      }
      if (frame.continueTriggered) {
        frame.stopContinue(this.findNodeLabel(node, state)); // try a labled continue
        if (frame.continueTriggered) // still on: different labeled continue
          break;
      }
      if (frame.returnTriggered)
        return;

      this.accept(node.test, state);
      testVal = state.result;
      state.result = result;
    }
  }

  /** A frame that resumes in the test of the loop continues there, without running the body of its iteration again. */
  visitDoWhileStatement(node, state) {
    var frame = state.currentFrame,
        testVal, result = state.result;
    const pc = frame.getPC();
    let inTest = !!pc && node.test.start <= pc.start && pc.end <= node.test.end;
    do {
      if (!inTest) {
        this.accept(node.body, state);
        result = state.result;

        if (frame.breakTriggered) {
          frame.stopBreak(); // only non-labled break
          break;
        }
        if (frame.continueTriggered) {
          frame.stopContinue(this.findNodeLabel(node, state)); // try a labled continue
          if (frame.continueTriggered) // still on: different labeled continue
            break;
        }
        if (frame.returnTriggered)
          return;
      }
      inTest = false;

      this.accept(node.test, state);
      testVal = state.result;
      state.result = result;
    } while (testVal);
    return result;
  }

  /**
   * A frame that resumes in the loop continues in the part that holds its pc, the init, the test, the body or the
   * update, without running the init or the earlier parts of the iteration again. A loop with `let` or `const` resumes
   * in the scope that the frame recorded: the scope of the iteration, in which the update already runs.
   */
  visitForStatement(node, state) {
    var result = state.result,
        frame = state.currentFrame;
    const pc = frame.getPC(), holdsPC = part => !!part && !!pc && part.start <= pc.start && pc.end <= part.end;
    const resumed = holdsPC(node) ? [node.init, node.test, node.body, node.update].find(holdsPC) : undefined;
    const lexical = node.init && node.init.type === 'VariableDeclaration' && node.init.kind !== 'var';
    let loopScope;
    if (lexical) {
      if (!resumed) loopScope = frame.enterLexicalScope(node.astIndex, __declareLexicalBindings({}, lexicalDeclarations([node.init])));
      else if (!(loopScope = frame.recordedLexicalScope(node.astIndex))) throw new Error('Missing recorded loop scope');
    }
    if (node.init && (!resumed || resumed === node.init)) this.accept(node.init, state);
    state.result = result;

    for (let part = resumed === node.body || resumed === node.update ? resumed : node.test; ; part = node.test) {
      if (part === node.test) {
        if (node.test) {
          this.accept(node.test, state);
          const testVal = state.result;
          state.result = result;
          if (!testVal) break;
        }
        part = node.body;
      }
      if (part === node.body) {
        this.accept(node.body, state);
        result = state.result;

        if (frame.breakTriggered) {
          frame.stopBreak(); // only non-labled break
          break;
        }
        if (frame.continueTriggered) {
          frame.stopContinue(this.findNodeLabel(node, state)); // try a labled continue
          if (frame.continueTriggered) // still on: different labeled continue
            break;
        }
        if (frame.returnTriggered) break;

        if (lexical) loopScope = frame.enterLexicalScope(node.astIndex,
          __cloneLexicalScope([frame.alreadyComputed, loopScope.getMapping(), null, node.astIndex])[1], loopScope.getParentScope());
      }
      if (node.update) {
        this.accept(node.update, state);
        state.result = result;
      }
    }
    if (lexical) frame.setScope(loopScope.getParentScope());
  }

  visitForInStatement(node, state) {
    var result = state.result,
        frame = state.currentFrame,
        left;
    const pc = frame.getPC(), inRight = pc && node.right.start <= pc.start && pc.end <= node.right.end;
    // Both engines record the keys and the index of the current one; a resumed loop continues its current
    // iteration with the binding that the iteration has.
    let iteration = frame.isResuming() && !inRight ? frame.alreadyComputed['__forInKeys_' + node.astIndex] : undefined;
    let resumed = iteration?.index >= 0;
    if (!iteration) {
      this.accept(node.right, state);
      iteration = __forIn(state.result, frame.alreadyComputed, node.astIndex);
    }
    const declaration = node.left.type === 'VariableDeclaration' ? node.left : null;
    const lexical = declaration && declaration.kind !== 'var';
    if (declaration) {
      if (!lexical) this.accept(node.left, state);
      left = node.left.declarations[0].id;
    } else
      left = node.left;
    state.result = result;

    while (resumed || __forInNext(iteration)) {
      const key = iteration.keys[iteration.index];
      let loopScope;
      if (lexical) {
        if (!resumed) {
          const mapping = __declareLexicalBindings({}, [[left.name, declaration.kind]]);
          __initializeBinding(mapping, left.name, key);
          loopScope = frame.enterLexicalScope(node.astIndex, mapping);
        } else if (!(loopScope = frame.recordedLexicalScope(node.astIndex))) throw new Error('Missing recorded for-in scope');
        frame.setScope(loopScope);
      } else if (!resumed) {
        state.result = key;
        if (left.type == 'Identifier') this.setVariable(left.name, state);
        else if (left.type == 'MemberExpression') this.setSlot(left, state);
      }
      resumed = false;
      state.result = result;

      this.accept(node.body, state);
      if (lexical) frame.setScope(loopScope.getParentScope());

      if (frame.breakTriggered) {
        frame.stopBreak(); // only non-labled break
        break;
      }
      if (frame.continueTriggered) {
        frame.stopContinue(this.findNodeLabel(node, state)); // try a labled continue
        if (frame.continueTriggered) // still on: different labeled continue
          break;
      }
      if (frame.returnTriggered) break;
    }
    delete frame.alreadyComputed['__forInKeys_' + node.astIndex];
  }

  /**
   * The loop records its iteration at `'__forOf_' + astIndex` of the frame while it runs (see __forOf). A frame that
   * resumes in the head pattern or the body of the loop, or at the loop itself, where an iterator request of the loop
   * suspended it, continues that iteration; a step that halts before the loop drops a record left by an earlier run
   * (see accept). Otherwise, as when the frame resumes in the iterable expression, the loop starts an iteration of its
   * own, and it drops its record when it ends. A frame restored from a save that left out the native iterator of the
   * loop (see RecordedIterator) resumes in the loop without its record: the loop throws instead of starting again.
   */
  visitForOfStatement(node, state) {
    const frame = state.currentFrame, key = '__forOf_' + node.astIndex, pc = frame.getPC();
    const holdsPC = part => !!pc && part.start <= pc.start && pc.end <= part.end;
    const resumedAtLoop = state.resumedIteration === node, resumesInLoop = holdsPC(node.left) || holdsPC(node.body);
    delete state.resumedIteration;
    let iterator = (resumedAtLoop || resumesInLoop) && frame.alreadyComputed[key];
    if (!iterator) {
      if (resumesInLoop) {
        throw new Error('The restored for…of loop cannot continue its iteration: a save leaves out a native iterator, ' +
          'such as a generator object or a Map iterator');
      }
      delete frame.alreadyComputed[key];
      this.accept(node.right, state);
      iterator = __forOf(state.result, frame.alreadyComputed, node.astIndex, !!node.await);
    } else if (holdsPC(node.body)) iterator.entered = true;
    // A frame that resumes at the loop after an iterator request of the loop rejected throws the rejection here; one
    // that resumes in the head pattern or the body throws a rejection at its await (see accept).
    if (resumedAtLoop) frame.throwAwaitRejection(iterator.completion);
    const declaration = node.left.type === 'VariableDeclaration' ? node.left : null;
    const left = declaration ? declaration.declarations[0].id : node.left;
    const lexical = declaration && declaration.kind !== 'var';
    while (iterator.phase !== 'done') {
      if (iterator.phase === 'next' || iterator.phase === 'close') {
        const operation = iterator.phase === 'next' ? 'next' : 'close';
        const receiver = iterator.iterator || iterator;
        const method = operation === 'next' ? receiver.next : receiver.return;
        let result;
        if (iterator.hasResult) { result = iterator.result; delete iterator.result; delete iterator.hasResult; }
        else if (method) {
          frame.pendingIterator = {key, operation};
          if (operation === 'close') iterator.suspended = false;
          result = receiver === iterator ? method.call(receiver) : this.invokeImplicitly(node, receiver, method, [], state);
          delete frame.pendingIterator;
        } else result = {done: true};
        if (node.await) {
          if (iterator.fromSync) result = Promise.resolve(result).then(async step => {
            if (step === null || typeof step !== 'object') throw new TypeError('Iterator result is not an object');
            return {value: await step.value, done: step.done};
          });
          __awaitValue(result, node.astIndex, {iteratorKey: key, operation});
        }
        iterator.acceptResult(operation, result);
      }
      if (iterator.phase === 'done') break;
      if (!iterator.entered) {
        if (lexical) {
          // A frame that resumes in the pattern of the loop head binds the rest of it in the scope of its iteration.
          const pc = frame.getPC(), resumed = pc && left.start <= pc.start && pc.end <= left.end && frame.recordedLexicalScope(node.astIndex);
          const mapping = (resumed || frame.enterLexicalScope(node.astIndex, __declareLexicalBindings({}, lexicalDeclarations([declaration])))).getMapping();
          this.bindPattern(left, iterator.value, state, (id, value) => __initializeBinding(mapping, id.name, value));
        } else {
          if (declaration) this.accept(declaration, state);
          state.result = iterator.value;
          this.bindPattern(left, iterator.value, state, (id, value) => { state.result = value; this.setVariable(id.name, state); });
        }
        iterator.entered = true;
      }
      let failure, hasFailure = false;
      try { this.accept(node.body, state); }
      catch (error) {
        const unwind = error?.isUnwindException ? error : error?.unwindException;
        if (unwind && (isControlSignal(unwind.error) || !frame.canCatchAt(node))) {
          (unwind.iteratorsToClose || (unwind.iteratorsToClose = [])).push(iterator);
          throw unwind;
        }
        hasFailure = true;
        failure = unwind ? unwind.release() : error;
        if (unwind) frame.setPC(null);
      }
      iterator.entered = false;
      if (lexical) frame.setScope(frame.recordedLexicalScope(node.astIndex).getParentScope());
      if (frame.continueTriggered) frame.stopContinue(this.findNodeLabel(node, state));
      if (hasFailure || frame.breakTriggered || frame.returnTriggered || frame.continueTriggered) {
        iterator.completion = {value: state.result, returning: frame.returnTriggered, breaking: frame.breakTriggered,
          continuing: frame.continueTriggered, error: failure, hasError: hasFailure};
        frame.returnTriggered = false;
        frame.breakTriggered = null;
        frame.continueTriggered = null;
        iterator.phase = 'close';
      } else iterator.phase = 'next';
    }
    delete frame.alreadyComputed[key];
    if (iterator.completion) {
      state.result = iterator.completion.value;
      frame.returnTriggered = iterator.completion.returning;
      frame.breakTriggered = iterator.completion.breaking;
      frame.continueTriggered = iterator.completion.continuing;
      frame.stopBreak();
      if (iterator.completion.hasError) throw iterator.completion.error;
    }
  }

  visitDebuggerStatement(node, state) {
    if (!debugSupportEnabled() && state.currentFrame.getScope().debugModule()?.debuggingEnabled === false) return;
    // FIXME: might not be in debug session => do nothing?
    //    node.astIndex might be missing
    const e = __debuggerSignal(node.astIndex);
    state.currentFrame.alreadyComputed[node.astIndex] = undefined;
    throw new UnwindException(e);
  }

  visitVariableDeclaration(node, state) {
    var oldResult = state.result;
    if (node.kind == 'var' || node.kind == 'let' || node.kind == 'const') {
      const previousKind = state.declarationKind;
      state.declarationKind = node.kind;
      // Interpreter traversal must not enter the debugger's array replacements.
      for (const decl of node.declarations) this.accept(decl, state);
      state.declarationKind = previousKind;
    } else
      throw new Error('No semantics for VariableDeclaration of kind ' + node.kind + '!');
    state.result = oldResult;
  }

  visitVariableDeclarator(node, state) {
    var oldResult = state.result, val;
    // A completed declarator is recorded, as rewritten code records it: a resumed declaration does not repeat it.
    delete state.currentFrame.alreadyComputed[node.astIndex];
    if (node.init || state.declarationKind !== 'var') {
      if (node.init) this.accept(node.init, state);
      else state.result = undefined;
      // addToMapping is done in evaluateDeclarations()
      this.bindPattern(node.id, state.result, state, (id, value) => {
        if (state.declarationKind === 'var') { state.result = value; this.setVariable(id.name, state); }
        else {
          let scope = state.currentFrame.getScope();
          while (scope && !scope.has(id.name)) scope = scope.getParentScope();
          if (!scope) throw new ReferenceError(id.name + ' has no lexical scope');
          __initializeBinding(scope.getMapping(), id.name, value);
        }
      });
      state.currentFrame.alreadyComputed[node.astIndex] = state.result;
    }
    state.result = oldResult;
  }

  /**
   * Bind the destructuring pattern or target `node` to `value` with `bind(identifier, value)`. An object pattern
   * reads its properties with readProperty, its rest element with copyProperties. A frame that resumes inside the
   * pattern continues it after its last completed element: the elements before the pc keep what they bound and are
   * not read again, and an element whose nested pattern or default value holds the pc continues with the value that
   * it read, which its property records (also in rewritten code, see __lvPatternValue), which is undefined for a
   * default value, or which an array pattern iterates again.
   */
  bindPattern(node, value, state, bind) {
    if (node.type === 'Identifier') return bind(node, value);
    if (node.type === 'MemberExpression') {
      // A frame that resumes at the target after its setter returned goes on with the next target. The record of the
      // target is the result of its setter in this evaluation.
      const frame = state.currentFrame;
      if (frame.resumesAt(node) && frame.isAlreadyComputed(node)) { frame.resumesNow(); return; }
      delete frame.alreadyComputed[node.astIndex];
      state.result = value;
      return this.setSlot(node, state);
    }
    if (node.type === 'RestElement') return this.bindPattern(node.argument, value, state, bind);
    if (node.type === 'AssignmentPattern') {
      if (value === undefined) { this.accept(node.right, state); value = state.result; }
      return this.bindPattern(node.left, value, state, bind);
    }
    const frame = state.currentFrame, holdsPC = (child, pc = frame.getPC()) => !!pc && child.start <= pc.start && pc.end <= child.end;
    const completed = holdsPC(node) ? child => !!child && !!frame.getPC() && child.end <= frame.getPC().start : () => false;
    if (node.type === 'ObjectPattern') {
      if (value == null) throw new TypeError('Cannot destructure ' + value);
      const keys = [];
      for (const prop of node.properties) {
        if (prop.type === 'RestElement') {
          if (!completed(prop)) this.bindPattern(prop.argument, this.copyProperties(prop, value, keys, state), state, bind);
          continue;
        }
        let key = prop.key.name ?? prop.key.value;
        if (prop.computed) { this.accept(prop.key, state); key = state.result; }
        key = Reflect.ownKeys({[key]: undefined})[0];
        keys.push(key);
        if (completed(prop)) continue;
        const pc = frame.getPC(), resumesInside = pc !== prop && holdsPC(prop, pc);
        const element = !resumesInside ? this.readProperty(prop, value, key, state)
          : frame.isAlreadyComputed(prop) ? frame.alreadyComputed[prop.astIndex]
            : prop.value.type === 'AssignmentPattern' && holdsPC(prop.value.right, pc) ? undefined : this.readProperty(prop, value, key, state);
        this.bindPattern(prop.value, element, state, bind);
      }
      return;
    }
    if (node.type === 'ArrayPattern') {
      // The destructuring iterates natively (see withNativeIteration). It closes an iterator that is not done, as
      // JavaScript's IteratorClose: after an exception of its own, which an exception of return() does not replace,
      // and at its end, where the result of return() must be an object. An iterator whose next method threw is done.
      const iterator = withNativeIteration(() => __forOf(value, state.currentFrame.alreadyComputed, node.astIndex));
      let done = false;
      const next = () => {
        try { return withNativeIteration(() => iterator.next()); } catch (error) { done = true; throw error; }
      };
      try {
        for (const element of node.elements) {
          const skip = completed(element);
          if (element?.type === 'RestElement') {
            const rest = [];
            while (!done) { const step = next(); done = !!step.done; if (!done) rest.push(step.value); }
            if (!skip) this.bindPattern(element.argument, rest, state, bind);
          } else {
            const step = done ? {done: true} : next();
            done = !!step.done;
            if (element && !skip) this.bindPattern(element, done ? undefined : step.value, state, bind);
          }
        }
      } catch (error) {
        if (!done) try { withNativeIteration(() => iterator.return()); } catch (closeError) { /* the exception of the destructuring stays */ }
        throw error;
      }
      if (!done) {
        const result = withNativeIteration(() => iterator.return());
        if (result === null || typeof result !== 'object' && typeof result !== 'function') throw new TypeError('Iterator result ' + String(result) + ' is not an object');
      }
      return;
    }
    throw new Error('Cannot bind pattern ' + node.type);
  }

  visitThisExpression(node, state) {
    state.result = state.currentFrame.getThis();
  }

  visitSpreadElement(node, state) {
    this.accept(node.argument, state);
    const iterable = state.result;
    state.result = withNativeIteration(() => [...iterable]);
    state.currentFrame.alreadyComputed[node.astIndex] = state.result;
  }

  visitArrayExpression(node, state) {
    const result = [];
    for (const element of node.elements) {
      if (!element) { result.length++; continue; }
      this.accept(element, state);
      if (element.type === 'SpreadElement') result.push(...state.result);
      else result.push(state.result);
    }
    state.result = result;
  }

  visitObjectExpression(node, state) {
    var result = {};
    for (const prop of node.properties) {
      if (prop.type === 'SpreadElement') {
        this.accept(prop.argument, state);
        const copy = this.copyProperties(prop, state.result, [], state);
        for (const key of Reflect.ownKeys(copy)) Object.defineProperty(result, key, {value: copy[key], writable: true, enumerable: true, configurable: true});
        continue;
      }
      var propName;
      if (prop.key.type == 'Identifier' && !prop.computed)
        propName = prop.key.name;
      else {
        this.accept(prop.key, state);
        propName = state.result;
      }
      switch (prop.kind) {
      case 'init':
        this.accept(prop.value, state);
        if (propName === '__proto__' && !prop.computed && !prop.shorthand && !prop.method) {
          if (state.result === null || typeof state.result === 'object') Object.setPrototypeOf(result, state.result);
        } else Object.defineProperty(result, propName, {value: state.result, writable: true, enumerable: true, configurable: true});
        break;
      case 'get':
        this.accept(prop.value, state);
        Object.defineProperty(result, propName, {
          get: state.result,
          enumerable : true,
          configurable : true
        });
        break;
      case 'set':
        this.accept(prop.value, state);
        Object.defineProperty(result, propName, {
          set: state.result,
          enumerable : true,
          configurable : true
        });
        break;
      default: throw new Error('Invalid kind for ObjectExpression!');
      }
    }
    state.result = result;
  }

  visitFunctionDeclaration(node, state) {
    // IS NOT CALLED DIRECTLY FROM THE accept()
    var result = state.result;
    this.visitFunctionExpression(node, state);
    state.currentFrame.getScope().set(node.id.name, state.result);
    state.result = result;
  }

  visitFunctionExpression(node, state) {
    var fn = new Function(node, state.currentFrame.getScope());
    state.result = fn.asFunction();

    // if (node.defaults) {
    //   node.defaults.forEach(function(ea) {
    //     // ea is of type Expression
    //     this.accept(ea, state);
    //   }, this);
    // }
    // if (node.rest) {
    //   // rest is a node of type Identifier
    //   this.accept(node.rest, state);
    // }
  }

  visitArrowFunctionExpression(node, state) {
    const frame = state.currentFrame;
    const fn = new Function(node, frame.getScope());
    if (lexicalCaptures(node).this) fn.lexicalThis = frame.getThis();
    if (lexicalCaptures(node).arguments) try { fn.lexicalArguments = frame.getArguments(); } catch (error) {}
    if (lexicalCaptures(node).newTarget) fn.lexicalNewTarget = frame.getNewTarget();
    state.result = fn.asFunction();
  }

  visitSequenceExpression(node, state) {
    for (const expr of node.expressions) this.accept(expr, state);
  }

  visitTemplateLiteral(node, state) {
    let result = node.quasis[0].value.cooked;
    for (let index = 0; index < node.expressions.length; index++) {
      this.accept(node.expressions[index], state);
      result += `${state.result}` + node.quasis[index + 1].value.cooked;
    }
    state.result = result;
  }

  visitUnaryExpression(node, state) {
    if (node.operator == 'delete') {
      node = node.argument;
      if (node.type == 'Identifier') {
        // do not delete
        try {
          state.currentFrame.getScope().findScope(node.name);
          state.result = false;
        } catch (e) { // should be ReferenceError
          state.result = true;
        }
      } else if (node.type == 'MemberExpression') {
        this.accept(node.object, state);
        var obj = state.result, prop;
        if ((node.property.type == 'Identifier') && !node.computed)
          prop = node.property.name;
        else {
          this.accept(node.property, state);
          prop = state.result;
        }
        state.result = deleteMember(obj, prop, state.currentFrame.isStrict());
      } else if (node.type == 'ChainExpression' && node.expression.type == 'MemberExpression') {
        const previous = state.optionalChain;
        state.optionalChain = {shortCircuited: false};
        try {
          this.accept(node.expression.object, state);
          const object = state.result;
          if (this.shortCircuitChain(node.expression, object, state)) { state.result = true; return; }
          let key = node.expression.property.name;
          if (node.expression.computed) { this.accept(node.expression.property, state); key = state.result; }
          state.result = deleteMember(object, key, state.currentFrame.isStrict());
        } finally { state.optionalChain = previous; }
      } else {
        // Deleting a value that is no reference evaluates it.
        this.accept(node, state);
        state.result = true;
      }
      return;
    } else if (node.operator == 'typeof') {
      // An unresolvable name is 'undefined' without being evaluated: evaluating it records a ReferenceError.
      const frame = state.currentFrame, name = node.argument.type === 'Identifier' && node.argument.name;
      if (name && !frame.getScope().hasInChain(name)) {
        if (name !== 'arguments') state.result = 'undefined';
        else try { state.result = typeof frame.getArguments(); }
        catch (error) { if (!(error instanceof ReferenceError)) throw error; state.result = 'undefined'; }
        return;
      }
      this.accept(node.argument, state);
      state.result = typeof state.result;
      return;
    }

    this.accept(node.argument, state);
    switch (node.operator) {
      case '-':     state.result = -state.result; break;
      case '+':     state.result = +state.result; break;
      case '!':     state.result = !state.result; break;
      case '~':     state.result = ~state.result; break;
      case 'void':  state.result = void state.result; break; // or undefined?
      default: throw new Error('No semantics for UnaryExpression with ' + node.operator + ' operator!');
    }
  }

  visitBinaryExpression(node, state) {
    this.accept(node.left, state);
    var left = state.result;
    this.accept(node.right, state);
    state.result = binaryOperation(node.operator, left, state.result);
  }

  /**
   * Evaluate the target of the assignment or update `node` before its value, as JavaScript does: the
   * object and key of a member once, then `value(current)` with the current value of the target when
   * `read` is set, and assign the result. The expression's value is `result(assigned)`.
   */
  assign(node, target, state, read, value, result = assigned => assigned) {
    const reference = target.type === 'MemberExpression' && this.memberReference(target, state, node);
    let current;
    if (read) {
      this.accept(target, state);
      current = state.result;
    }
    delete state.memberReference;
    const assigned = value(current);
    if (assigned === unassigned) return state.result = current;
    if (target.type === 'Identifier') {
      state.result = assigned;
      this.setVariable(target.name, state);
    } else if (target.type === 'MemberExpression') {
      state.result = assigned;
      this.setSlot(target, state, node, result(assigned), reference);
    } else throw new Error('Invalid left-hand in AssigmentExpression!');
    state.result = result(assigned);
  }

  visitAssignmentExpression(node, state) {
    const operator = node.operator.slice(0, -1);
    if (node.left.type !== 'Identifier' && node.left.type !== 'MemberExpression') {
      // A destructuring assignment.
      this.accept(node.right, state);
      const value = state.result;
      this.bindPattern(node.left, value, state, (id, element) => { state.result = element; this.setVariable(id.name, state); });
      state.result = value;
      return;
    }
    this.assign(node, node.left, state, node.operator !== '=', current => {
      // A logical assignment keeps a current value that decides the operation.
      if (operator === '&&' ? !current : operator === '||' ? current : operator === '??' && current != null) return unassigned;
      this.accept(node.right, state);
      return node.operator === '=' || ['&&', '||', '??'].includes(operator) ? state.result : binaryOperation(operator, current, state.result);
    });
  }

  visitUpdateExpression(node, state) {
    let previous;
    this.assign(node, node.argument, state, true, current => {
      previous = toNumeric(current);
      return binaryOperation(node.operator[0], previous, typeof previous === 'bigint' ? BigInt(1) : 1);
    }, assigned => node.prefix ? assigned : previous);
  }

  visitLogicalExpression(node, state) {
    this.accept(node.left, state);
    var left = state.result;
    if ((node.operator == '||' && !left)
     || (node.operator == '&&' && left)
     || (node.operator == '??' && (left === null || left === undefined)))
     this.accept(node.right, state);
  }

  visitConditionalExpression(node, state) {
    this.visitIfStatement(node, state);
  }

  visitChainExpression(node, state) {
    const previous = state.optionalChain;
    state.optionalChain = {shortCircuited: false};
    try { this.accept(node.expression, state); }
    finally { state.optionalChain = previous; }
  }

  shortCircuitChain(node, value, state) {
    if (state.optionalChain?.shortCircuited || node.optional && (value === null || value === undefined)) {
      state.optionalChain.shortCircuited = true;
      state.result = undefined;
      return true;
    }
    return false;
  }

  visitNewExpression(node, state) {
    this.visitCallExpression(node, state);
  }

  visitTaggedTemplateExpression(node, state) {
    this.visitCallExpression(node, state);
  }

  /** Call the callee of a call, `new` or tagged template `node` (its tag) with the values of its arguments. */
  visitCallExpression(node, state) {
    var recv, prop, fn, args = [];
    const frame = state.currentFrame, callee = node.tag || node.callee;
    if (frame.pendingCall && frame.pendingCall.node === node) {
      ({recv, fn, args} = frame.pendingCall);
      delete frame.pendingCall;
    } else {
    // A member at the end of an optional chain in parentheses, like (foo?.bar)(), is called with its object as
    // receiver; a short-circuit of that chain leaves no function to call.
    const chainedMember = callee.type === 'ChainExpression' && callee.expression.type === 'MemberExpression';
    if (callee.type == 'MemberExpression' || chainedMember) {
      // send
      const member = chainedMember ? callee.expression : callee, chain = state.optionalChain;
      if (chainedMember) state.optionalChain = {shortCircuited: false};
      // A frame that resumes at the member after an exception there evaluates the member again with its object, as a
      // member read does (see accept); after a getter that stopped there, it continues with the getter's result.
      if (frame.resumesAt(member) && !frame.isAlreadyComputed(member) && !Object.prototype.hasOwnProperty.call(frame, 'pendingThrow'))
        frame.resumesNow();
      try {
        this.accept(member.object, state);
        recv = state.result;
        if (this.shortCircuitChain(member, recv, state)) {
          if (!chainedMember) return;
          recv = undefined;
        } else {
          if ((member.property.type == 'Identifier') && !member.computed)
            prop = member.property.name;
          else {
            this.accept(member.property, state);
            prop = toPropertyKey(state.result);
          }
          fn = frame.isResuming() && !frame.resumesAt(member) && frame.isAlreadyComputed(member.astIndex)
            ? frame.alreadyComputed[member.astIndex] : this.readProperty(member, recv, prop, state);
        }
      } finally { if (chainedMember) state.optionalChain = chain; }
    } else {
      // simple call
      this.accept(callee, state);
      fn = state.result;
    }
    if (this.shortCircuitChain(node, fn, state)) return;
    if (node.quasi) args.push(templateObject(node.quasi));
    for (const arg of node.quasi ? node.quasi.expressions : node.arguments) {
      this.accept(arg, state);
      if (arg.type === 'SpreadElement') args.push(...state.result);
      else args.push(state.result);
    }
    }
    try {
      frame.callSite = node;
      state.result = this.invoke(recv, fn, args, state.currentFrame, node.type === 'NewExpression');
    } catch (e) {
      // The frame whose callee needs its bindings prepared calls the prepared function when it resumes at the call;
      // its callers resume at their calls with the results they receive (see settleBindings).
      if (e?.isUnwindException && e.error?.reason === 'bindings' && !e.top) frame.pendingCall = {node, recv, fn, args};
      if (lively.Config && lively.Config.loadRewrittenCode && e?.unwindException)
        e = e.unwindException;
      state.result = e;
      // The frame stops at the call when a continuation records it; after a plain error that its own try
      // statement catches, it continues without a pc.
      if (e?.isUnwindException || e?.unwindException || this.captureErrors || lively.Config && lively.Config.loadRewrittenCode)
        state.currentFrame.setPC(node);
      if (e?.isUnwindException) {
        e.shiftFrame(state.currentFrame);
        e = e.error;
      }
      throw e?.unwindException || e;
    }
  }

  visitMemberExpression(node, state) {
    var object, property;
    if (state.memberReference?.node === node) ({object, key: property} = state.memberReference);
    else {
      this.accept(node.object, state);
      object = state.result;
      if (this.shortCircuitChain(node, object, state)) return;
      if ((node.property.type == 'Identifier') && !node.computed)
        property = node.property.name;
      else {
        this.accept(node.property, state);
        property = toPropertyKey(state.result);
      }
    }
    var getter = object != null && lookupAccessor(object, property, 'get');
    if (this.callsAccessor(getter)) {
      state.result = this.invokeImplicitly(node, object, getter, [], state);
    } else {
      state.result = getter ? withNativeCaller(getter, () => object[property]) : object[property];
    }
  }

  visitSwitchCase(node, state) {
    var frame = state.currentFrame;
    for (var i = 0; i < node.consequent.length; i++) {
      this.accept(node.consequent[i], state);
      this.bindBlockFunction(node.consequent[i], frame);
      if (frame.returnTriggered || frame.breakTriggered || frame.continueTriggered)
        return;
    }
  }

  visitIdentifier(node, state) {
    state.result = state.currentFrame.lookup(node.name);
  }

  visitMetaProperty(node, state) {
    if (node.meta.name !== 'new' || node.property.name !== 'target') throw new Error('Unsupported meta property');
    state.result = state.currentFrame.getNewTarget();
  }

  visitLiteral(node, state) {
    // Each evaluation of a regular expression literal creates a new RegExp.
    state.result = node.regex ? new RegExp(node.regex.pattern, node.regex.flags) : node.value;
    return;
  }

  visitAwaitExpression(node, state) {
    this.accept(node.argument, state);
    __awaitValue(state.result, node.astIndex);
  }

  visitYieldExpression(node, state) {
    const frame = state.currentFrame, resumed = state.resumedIteration === node;
    delete state.resumedIteration;
    const request = frame.generatorRequest;
    delete frame.generatorRequest;
    if (node.delegate) return this.visitDelegatedYield(node, state, request, resumed);
    if (request && request.method !== 'next') {
      if (request.method === 'throw') throw new GeneratorThrow(request.value);
      throw new GeneratorReturn(request.value);
    }
    if (node.argument) this.accept(node.argument, state);
    else state.result = undefined;
    if (frame.func.node.async) {
      const key = '__yieldValue_' + node.astIndex;
      if (Object.prototype.hasOwnProperty.call(frame.alreadyComputed, key)) {
        state.result = frame.alreadyComputed[key];
        delete frame.alreadyComputed[key];
      } else __awaitValue(state.result, node.astIndex, {valueKey: key});
    }
    throw new UnwindException({reason: 'yield', value: state.result, astIndex: node.astIndex, toString() { return 'Yield'; }}, true);
  }

  /**
   * The delegation of `yield*` records its iterator at `'__delegate_' + astIndex` of the frame while it runs. A
   * generator that resumes at the yield (`resumed`) continues the delegation; otherwise, as after a delegation that an
   * exception ended, the yield delegates anew.
   */
  visitDelegatedYield(node, state, request = {method: 'next', value: undefined}, resumed = false) {
    const frame = state.currentFrame, key = '__delegate_' + node.astIndex;
    let iterator = resumed && frame.alreadyComputed[key];
    if (!iterator) {
      delete frame.alreadyComputed[key];
      this.accept(node.argument, state);
      iterator = frame.alreadyComputed[key] = __forOf(state.result, {}, node.astIndex, !!frame.func.node.async);
    }
    if (!iterator.hasResult) iterator.request = request;
    else request = iterator.request;
    let step;
    if (iterator.hasResult) { step = iterator.result; delete iterator.hasResult; delete iterator.result; }
    else {
      const method = request.method;
      const receiver = iterator.iterator || iterator;
      const operation = receiver[method];
      if ((iterator.indexed || iterator.keyed) && method === 'return') throw new GeneratorReturn(request.value);
      if (!operation) {
        if (method === 'return') throw new GeneratorReturn(request.value);
        if (receiver.return) this.invokeImplicitly(node, receiver, receiver.return, [], state);
        throw new TypeError('Delegated iterator has no throw method');
      }
      frame.pendingDelegate = {key};
      step = receiver === iterator ? operation.call(receiver, request.value) : this.invokeImplicitly(node, receiver, operation, [request.value], state);
      delete frame.pendingDelegate;
      if (frame.func.node.async) {
        if (iterator.fromSync) step = Promise.resolve(step).then(async result => ({value: await result.value, done: result.done}));
        __awaitValue(step, node.astIndex, {delegateKey: key});
      }
    }
    if (step === null || typeof step !== 'object') throw new TypeError('Iterator result is not an object');
    if (step.done) {
      delete frame.alreadyComputed[key];
      if (request.method === 'return') throw new GeneratorReturn(step.value);
      state.result = step.value;
      return;
    }
    throw new UnwindException({reason: 'yield', value: step.value, astIndex: node.astIndex, toString() { return 'Yield'; }}, true);
  }

  static stripInterpreterFrames(topFrame) {
    var allFrames = [topFrame];
    while (arr.last(allFrames).getParentFrame())
      allFrames.push(arr.last(allFrames).getParentFrame());
    allFrames = arr.filter(allFrames, function(frame) {
        return !frame.isInternal();
    });
    allFrames.push(undefined);
    allFrames.reduce(function(frame, parentFrame) {
      frame.setParentFrame(parentFrame);
      return parentFrame;
    });
    return allFrames[0];
  }

};

/**
 * The return of `value` from the position of a frame: thrown there, it runs the finally blocks around it, whose own
 * return, break or continue replaces it, and leaves the frame, as the return of a generator request does at its yield
 * and Return of the debugger does at any position (see returnFrom in stackReification.js).
 */
export class GeneratorReturn {
  constructor(value) { this.value = value; }
  get isGeneratorReturn() { return true; }
}

/**
 * The unwind of a frame whose computation its debugger abandons (see abandon in stackReification.js): like a return, it
 * runs the finally blocks around the position of the frame and leaves the frame, but neither their own return, break
 * or continue nor their exceptions, which go to `report`, end it.
 */
export class FrameAbandon extends GeneratorReturn {
  constructor(report) { super(undefined); this.report = report; }
  get abandons() { return true; }
}

export class GeneratorThrow {
  constructor(value) { this.value = value; }
  get isGeneratorThrow() { return true; }
}

/** Put `generator` in `state` with its `frame` detached from the frame that resumed it, and pass `result` on. */
function settleGenerator(generator, frame, state, result) {
  generator.state = state;
  frame.setParentFrame(null);
  return result;
}

export class ManagedGenerator {
  constructor(frame) {
    this.frame = frame;
    this.state = 'start';
    this.async = !!frame.func.node.async;
    frame.generator = this;
    frame.setParentFrame(null);
    this.__after_deserialize__();
  }

  get isManagedGenerator() { return true; }
  get __dont_serialize__() { return ['queue', 'debuggerRuntime']; }
  __after_deserialize__() {
    Object.defineProperty(this, this.async ? Symbol.iterator : Symbol.asyncIterator, {value: undefined, configurable: true});
  }
  [Symbol.iterator]() { return this; }
  [Symbol.asyncIterator]() { return this; }
  next(value) { return this.request('next', value); }
  throw(value) { return this.request('throw', value); }
  return(value) { return this.request('return', value); }

  /**
   * Instrumented code that calls next, throw or return continues its computation in the generator. Another
   * caller, such as the iteration of a spread or native code, cannot wait for a stop: the generator runs to its
   * next yield, and an async generator stops through the debugger of its module or of native boundaries. A
   * synchronous generator that would wait for the desktop scope reader ends with an exception (see
   * continuePastStops).
   */
  request(method, value) {
    const direct = isDirectCall(ManagedGenerator.prototype[method]);
    // The request passes the exceptions of the generator on to its caller.
    const execute = () => passExceptionsOn(() => {
      try { return this.advance(method, value); }
      catch (error) {
        if (error?.isUnwindException && !isControlSignal(error.error)) { this.state = 'done'; throw error.release(); }
        // An async generator settles its awaits and stops by itself; its requests are promises.
        if (this.async) return settleAtNativeBoundary(error, this.debuggerRuntime, false, direct);
        if (direct) throw error;
        // A caller that cannot take a promise ends the generator with the exception of a computation that would wait.
        try { return settleAtNativeBoundary(error, null, true); } catch (exception) { this.state = 'done'; throw exception; }
      }
    });
    if (!this.async) return execute();
    const result = (this.queue || Promise.resolve()).then(async () => {
      if (method === 'return') value = await value;
      const result = await execute();
      return result?.isContinuation ? result : {value: await result.value, done: result.done};
    });
    this.queue = result.catch(() => {});
    return result;
  }

  advance(method, value, parentFrame = null, interpreter = new Interpreter({captureErrors: true})) {
    if (this.state === 'executing') throw new TypeError('Generator is already running');
    if (this.state === 'done' || this.state === 'start' && method !== 'next') {
      this.state = 'done';
      if (method === 'throw') throw value;
      return {value: method === 'return' ? value : undefined, done: true};
    }
    if (this.state === 'yield') {
      const pc = this.frame.getPC();
      if (method === 'next' && !pc.delegate) this.frame.alreadyComputed[pc.astIndex] = value;
      else {
        delete this.frame.alreadyComputed[pc.astIndex];
        this.frame.generatorRequest = {method, value};
      }
    }
    this.frame.setParentFrame(parentFrame);
    return this.resume(interpreter);
  }

  resume(interpreter) {
    const frame = this.frame;
    this.state = 'executing';
    try {
      const value = frame.isResuming() ? interpreter.runFromPC(frame) : interpreter.runWithFrame(frame.func.node, frame);
      return settleGenerator(this, frame, 'done', {value, done: true});
    } catch (error) {
      if (error.isGeneratorReturn) return settleGenerator(this, frame, 'done', {value: error.value, done: true});
      if (error.isGeneratorThrow) throw settleGenerator(this, frame, 'done', error.value);
      if (error.isUnwindException && error.error.reason === 'yield')
        return settleGenerator(this, frame, 'yield', {value: error.error.value, done: false});
      this.state = 'debugger';
      throw error;
    }
  }
}

// The requests of a managed generator run its interpreted body.
for (const method of ['next', 'throw', 'return']) markInstrumented(ManagedGenerator.prototype[method]);

export class Function {

  get __dont_serialize__() { return ['node', '_cachedFunction', 'originalFunction', 'capturedFrameState', '_restoredFunction', '_restoredFrames', 'runtimeObjectMeta', 'lexicalArguments', 'lexicalThis', 'lexicalNewTarget']; }

  __after_deserialize__() {
    if (this.serializedNode) {
      this.node = this.serializedNode.node;
      delete this.serializedNode;
    }
    restoreNodePrototypes(this.node);
    if (this.serializedLexicalArguments) {
      this.lexicalArguments = this.serializedLexicalArguments.values;
      delete this.serializedLexicalArguments;
    }
    if (this.serializedModuleSource) {
      this.runtimeObjectMeta.moduleSource = this.serializedModuleSource.moduleSource;
      delete this.serializedModuleSource;
    }
    if (this._restoredFunction) {
      this._restoredFunction.__after_deserialize__();
      delete this._restoredFunction;
    }
    if (this._restoredFrames) {
      for (const frame of this._restoredFrames) frame.__after_deserialize__();
      delete this._restoredFrames;
    }
  }

  __additionally_serialize__(snapshot, ref, pool, addFn) {
    // The functions of one syntax tree save it once. A saved function keeps no source that its node holds (see
    // getSource), nor the code of the rewritten function that it was created from.
    addFn('serializedNode', savedOnce(serializedNodes, pool, this.node, () => ({node: this.node})));
    if (this.node.source !== undefined || this.originalFunction && Object.prototype.hasOwnProperty.call(this.originalFunction, '_cachedAst'))
      delete snapshot.props.source;
    if (this.lexicalArguments !== undefined && lexicalCaptures(this.node).arguments) {
      const args = this.lexicalArguments;
      addFn(isArgumentList(args) ? 'serializedLexicalArguments' : 'lexicalArguments', isArgumentList(args) ? savedArguments(pool, args) : args);
    }
    if (this.runtimeObjectMeta) {
      const {moduleSource, ...meta} = this.runtimeObjectMeta;
      let sources = serializedModuleSources.get(pool);
      if (!sources) serializedModuleSources.set(pool, sources = new Map());
      if (!sources.has(moduleSource)) sources.set(moduleSource, {moduleSource});
      addFn('runtimeObjectMeta', meta);
      addFn('serializedModuleSource', sources.get(moduleSource));
    }
    if (this.capturedFrameState) addFn('lexicalScope', scopeOfFrameState(this.capturedFrameState, pool));
    if (!this.managedPropertyAccessor) {
      const managedAccessor = this._cachedFunction?.[Symbol.for('lively-managed-property-accessor')];
      if (managedAccessor) addFn('managedPropertyAccessor', { ...managedAccessor });
    }
    if (lexicalCaptures(this.node).this)
      addFn('lexicalThis', typeof this.lexicalThis === 'function' && this.lexicalThis.hasOwnProperty(Symbol.for('lively-instance-superclass'))
        ? pool.expressionSerializer.getExpressionForFunction(this.lexicalThis) : this.lexicalThis);
  }

  get isInterpretableFunction() { return true }

  constructor(node, scope, optFunc) {
    this.originalFunction = optFunc;
    const managedAccessor = optFunc?.[Symbol.for('lively-managed-property-accessor')];
    if (managedAccessor) this.managedPropertyAccessor = { ...managedAccessor };
    // The computation that creates the function (see savesClosure).
    this.computation = currentComputation();
    const parent = !optFunc && node._parentEntry != null && originalFunctions.get(__getClosure(node.sourceFile || '[runtime]', node._parentEntry));
    const meta = parent && parent[Symbol.for('lively-object-meta')];
    this.runtimeObjectMeta = optFunc && optFunc[Symbol.for('lively-object-meta')] || meta && {...meta, start: meta.start + (node.methodStart ?? node.start), end: meta.start + node.end};
    this.runtimeModuleMeta = (optFunc || parent)?.[Symbol.for('lively-module-meta')];
    if (lexicalCaptures(node).this) this.lexicalThis = optFunc && optFunc._lexicalThis;
    if (lexicalCaptures(node).arguments) this.lexicalArguments = optFunc && optFunc._lexicalArguments;
    this.lexicalScope = scope;
    this.node = node;
    this.source = undefined;

    if (!optFunc && node.type == 'FunctionExpression' && node.source) {
      // A native copy of the function provides its prototype and source; it is compiled in the global scope.
      try { optFunc = evaluateInGlobalScope(node.source); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Method/accessor slices omit the function keyword; valid source keeps its formatting.
        optFunc = evaluateInGlobalScope(escodegen.generate(node));
      }
    }
    this.prepareFunction(optFunc);
    this.lexicalScope = this.withOwnName(scope);
  }

  /** `scope`, or for a named function expression a scope around it that binds the name to the function, as JavaScript does. */
  withOwnName(scope) {
    const name = this.node.type === 'FunctionExpression' && this.node.id?.name;
    if (!name) return scope;
    const ownName = new Scope({[name]: this.originalFunction || this._cachedFunction}, scope);
    ownName.isFunctionNameScope = true;
    return ownName;
  }

  /** The scope in which the function was created, outside of the scope of its own name. */
  outerScope() { return this.lexicalScope?.isFunctionNameScope ? this.lexicalScope.getParentScope() : this.lexicalScope; }

  /**
   * Whether the function is strict code, with a 'use strict' directive of its own or of a function around it that the
   * debugger compiled with it (see markStrictFunctions): its receiver is not converted to an object.
   */
  isStrict() { return isStrictFunction(this.node); }

  prepareFunction(optFunc) {
    if (this._cachedFunction)
      return this._cachedFunction;

    var self = this;
    // An interpreted arrow, as an arrow, has no prototype and cannot be constructed; its receiver only tells whether the
    // call converts the receiver to a primitive (see callOf). The receivers of the others reach the frame as they are
    // (see strictForwarder).
    const forward = this.node.type === 'ArrowFunctionExpression' ? strictArrowForwarder((receiver, args) => self.callFromOutside(receiver, args))
      : strictForwarder((receiver, args, newTarget) => self.callFromOutside(receiver, args, newTarget));
    // forInterpretation and startHalted give the function for one call from `parentFrame`, the frame of the
    // interpreted caller (see apply).
    var fn = obj.extend(forward, {
      isInterpretableFunction: true,
      forInterpretation: function(interpreter, newTarget, parentFrame) {
        return strictForwarder((receiver, args) => self.apply(receiver, args, interpreter, newTarget, parentFrame));
      },
      ast: function() { return self.node; },
      startHalted: function(interpreter, newTarget, parentFrame) {
        interpreter.haltAtNextStatement();
        return strictForwarder((receiver, args) => self.apply(receiver, args, interpreter, newTarget, parentFrame));
      },
      // TODO: reactivate when necessary
      // evaluatedSource: function() { return ...; }
      // custom Lively stuff
      methodName: (optFunc && optFunc.methodName) || this.name(),
      declaredClass: (optFunc && optFunc.declaredClass),
      sourceModule: (optFunc && optFunc.sourceModule),
      argumentNames: function() {
        return self.argNames();
      },
      toString: function() {
        return self.getSource();
      }
    });
    // The name can be inferred from a property key that is no identifier. The length counts the parameters before
    // the first default value or rest element.
    const params = this.node.params || [], length = params.findIndex(param => param.type === 'AssignmentPattern' || param.type === 'RestElement');
    Object.defineProperties(fn, {
      name: {value: this.name() || '', configurable: true},
      length: {value: length < 0 ? params.length : length, configurable: true}
    });
    Object.defineProperty(fn, Symbol.for('lively-serialize-closure'), {configurable: true, value(pool, snapshots, path) {
      return savesClosure(self) ? serializeManagedFunction(fn, self, pool, snapshots, path) : undefined;
    }});
    defineClosureSaving(fn, () => savesClosure(self));
    if (fn.methodName && fn.declaredClass)
      fn.displayName = fn.declaredClass + '$' + fn.methodName;
    else if (optFunc && optFunc.displayName)
      fn.displayName = optFunc.displayName;

    if (optFunc) {
      if (this.node.type !== 'ArrowFunctionExpression') fn.prototype = optFunc.prototype;
      this.source = optFunc.toString();
      // TODO: prepare more stuff from optFunc
    }
    // An interpreted caller calls an async function, which owns its suspension, without interpreting it.
    if (isAsyncFunction(this.node)) Object.defineProperty(fn, Symbol.for('lively-debug-async'), {value: true});
    if (this.runtimeObjectMeta) Object.defineProperty(fn, Symbol.for('lively-object-meta'), {value: this.runtimeObjectMeta});
    if (this.runtimeModuleMeta) Object.defineProperty(fn, Symbol.for('lively-module-meta'), {value: this.runtimeModuleMeta});
    markInstrumented(fn);
    const module = this.lexicalScope?.debugModule();
    if (module) fn = module.System.get('@lively-env').moduleDebugger.wrapFunction(fn, module);
    return this._cachedFunction = fn;
  }

  /**
   * Run the function for a caller outside the interpreter. A function without module is the boundary of a
   * native caller; the module debugger wraps the function of a module. A direct call that a restored closure
   * continues (see RestoredFunction) is a direct call of the function.
   */
  callFromOutside(thisObj, argValues, newTarget) {
    if (this.lexicalScope?.debugModule()) return this.apply(thisObj, argValues, undefined, newTarget);
    const {direct, continued, conversion, native} = callOf(this._cachedFunction, newTarget === undefined ? thisObj : undefined, argValues);
    return callAtNativeBoundary(() => this.apply(thisObj, argValues, undefined, newTarget), isAsyncFunction(this.node), conversion,
      direct || !!continued?.direct, native);
  }

  argNames() {
    return query.helpers.declIds(this.node.params).map(param => param.name);
  }

  name() {
    // The rewriter gives an anonymous function that it compiles an empty name.
    return this.node.id?.name || this.node.inferredName;
  }

  /** The `{owner, key, kind}` of a managed-property accessor of lively.classes, or undefined. */
  managedAccessor() {
    return this.managedPropertyAccessor || this._cachedFunction?.[Symbol.for('lively-managed-property-accessor')];
  }

  getAst() {
    return this.node;
  }

  isFunction() {
    var astType = this.getAst().type;
    return astType == 'FunctionExpression' || astType == 'FunctionDeclaration' || astType === 'ArrowFunctionExpression';
  }

  getSource() {
    var source = this.node.methodSource || this.node.type === 'ArrowFunctionExpression' && this.getAst().source || this.source || this.getAst().source;
    if (source) return source;

    var ast = this.getAst();
    if (ast._parentEntry != null) {
      source = __getClosure(ast.sourceFile || "[runtime]", ast._parentEntry).source;
    }
    if (!source && ast.sourceFile) {
      //source = resource(System.baseURL).join(ast.sourceFile).read();
    }
    if (source)
      return source.substring(ast.start, ast.end);

    return escodegen.generate(this.getAst());
  }

  /**
   * Run the function with `thisObj` and `argValues` in a frame whose caller is `parentFrame`, the frame of its
   * interpreted caller. A call from outside the interpreter has no caller frame: the frames of rewritten callers join
   * the stack when an unwind passes them (see shiftFrame of UnwindException), and a native caller has none.
   */
  apply(thisObj, argValues, interpreter, newTarget, parentFrame) {
    if (this.capturedFrameState) {
      this.lexicalScope = this.withOwnName(Scope.recreateFromFrameState(this.capturedFrameState));
      delete this.capturedFrameState;
    }
    var // mapping = obj.extend({}, this.getVarMapping()),
        argNames = this.argNames();
    // work-around for $super
    // if (mapping['$super'] && argNames[0] == '$super')
    //     argValues.unshift(mapping['$super']);

    var frame = (parentFrame || Frame.global()).newFrame(this, this.lexicalScope);
    if (!parentFrame?.func) frame.setParentFrame(null);
    frame.newTarget = newTarget;
    frame.constructorInvocation = !!this.originalFunction?.[Symbol.for('lively-debug-constructor')];
    // FIXME: add mapping to the new frame.getScope()
    if (this.node.type === 'ArrowFunctionExpression') frame.setThis(this.lexicalThis);
    // A sloppy function receives the global object for undefined and null, and an object for a primitive value.
    else if (thisObj !== undefined) frame.setThis(this.isStrict() || thisObj === null ? thisObj : Object(thisObj));
    frame.setArguments(argValues);
    if (this.node.generator) return new ManagedGenerator(frame);
    // TODO: reactivate when necessary
    // frame.setCaller(lively.ast.Interpreter.Frame.top);
    return this.basicApply(frame, interpreter);
  }

  basicApply(frame, interpreter) {
    interpreter = interpreter || new Interpreter();
    try {
      // TODO: reactivate?!
      // Frame.top = frame;
      // important: lively.ast.Interpreter.Frame.top is only valid
      // during the native VM-execution time. When the execution
      // of the interpreter is stopped, there is no top frame anymore.
      // Interpreted code is instrumented: the functions it calls have no native caller.
      return withNativeCaller(null, () => interpreter.runWithFrame(this.node, frame));
    } catch (ex) {
      if (lively.Config && lively.Config.loadRewrittenCode && ex?.unwindException)
        ex = ex.unwindException;
      if (ex?.isUnwindException && !frame.getPC()) {
        var pc = custom.findNodeByAstIndex(frame.getOriginalAst(), ex.error.astIndex);
        frame.setPC(pc);
        ex.shiftFrame(frame);
      }
      throw ex;
    }
  }

  asFunction() {
    return this.prepareFunction();
  }

  resume(frame) {
    return this.basicApply(frame);
  }

  browse(thisObject) {
    var fn = this.asFunction();
    if (fn.sourceModule && fn.methodName && fn.declaredClass) {
      $world.browseCode(fn.declaredClass, fn.methodName, fn.sourceModule.name());
    } else if (thisObject && lively.Class.isClass(thisObject) && fn.displayName) {
      $world.browseCode(thisObject.name, fn.displayName, (fn.sourceModule || thisObject.sourceModule).name());
    } else if (thisObject && thisObject.isMorph && this.node.type != 'Program') {
      $world.openObjectEditorFor(thisObject, function(ed) {
        ed.targetMorph.get('ObjectEditorScriptList').setSelection(fn.methodName || this.name());
      });
    } else
      //TODO: Add browse implementation for other functions
      throw new Error('Cannot browse anonymous function ' + this);
  }

};

export class Frame {

  get __dont_serialize__() { return ['alreadyComputed', 'pc', 'pcStatement', 'callSite', 'resumeCaller', 'arguments']; }

  /**
   * Before a save writes the frame as an ordinary object, it saves the frames of the stack below it that it has not
   * saved yet, from the bottom of the stack up: a frame then refers to callers that are saved, so the path to each
   * frame stays short, also in a deep stack such as a stop in a recursion. Answers nothing, so the save goes on with
   * the frame itself (see CustomSerializePlugin in lively.serializer2), and so does an export of expressions.
   */
  __serialize__(pool, snapshots, path) {
    if (typeof pool?.add !== 'function') return;
    const callers = [];
    for (let frame = this.parentFrame; frame && !pool.ref(frame); frame = frame.parentFrame) callers.unshift(frame);
    callers.forEach((frame, i) => pool.add(frame).snapshotObject(snapshots, pool, path.concat('caller ' + (callers.length - i))));
  }

  __additionally_serialize__(snapshot, ref, pool, addFn) {
    const resumed = this.resumedComputations();
    // The objects that member assignments keep, and their keys other than strings and numbers, are left out: a restored
    // frame evaluates them again, which gives it the objects and symbols of its module rather than copies (see memberReference).
    const leftOut = (key, value) => key.startsWith('__assignObject_') || key.startsWith('__assignKey_') && !['string', 'number'].includes(typeof value);
    const computed = Object.fromEntries(Object.entries(this.alreadyComputed)
      .filter(([key, value]) => !isThenable(value) && !leftOut(key, value) && (!resumed || !/^\d+$/.test(key) || resumed.has(Number(key)))));
    addFn('alreadyComputed', computed);
    warnUnsavedFunction(pool, 'the receiver', this.thisObj);
    if (this.arguments) Array.from(this.arguments).forEach((value, index) => warnUnsavedFunction(pool, 'argument ' + index, value));
    addFn('serializedPC', this.pc && this.pc.astIndex);
    addFn('serializedPCStatement', this.pcStatement && this.pcStatement.astIndex);
    if (isArgumentList(this.arguments)) addFn('serializedArguments', savedArguments(pool, this.arguments));
    else if (this.arguments !== undefined) addFn('arguments', this.arguments);
  }

  __after_deserialize__() {
    if (this.serializedArguments) {
      this.arguments = this.serializedArguments.values;
      delete this.serializedArguments;
    }
    if (!Object.prototype.hasOwnProperty.call(this, 'serializedPC')) return;
    // A frame that the saved properties of its function reach, such as a caller in a recursion that the function's
    // parent frame holds, restores before the node of the function: it restores its pc with the function.
    if (!this.func?.node) {
      if (this.func) (this.func._restoredFrames ||= []).push(this);
      return;
    }
    this.pc = this.serializedPC == null ? null : custom.findNodeByAstIndex(this.func.node, this.serializedPC);
    this.pcStatement = this.serializedPCStatement == null ? null : custom.findNodeByAstIndex(this.func.node, this.serializedPCStatement);
    delete this.serializedPC;
    delete this.serializedPCStatement;
  }

  constructor(func, scope) {
    this.func              = func;  // Function object
    this.scope             = scope; // lexical scope
    this.returnTriggered   = false;
    this.breakTriggered    = null;  // null, true or string (labeled break)
    this.continueTriggered = null;  // null, true or string (labeled continue)
    this.parentFrame       = null;
    this.pc                = null;  // program counter, actually an AST node
    this.pcStatement       = null;  // statement node of the pc
    this.alreadyComputed   = {};    // maps astIndex to values. Filled
                                    // when we unwind from captured state
  }

  /**
   * The ast indices of the nodes whose computed values resuming the frame can read, or null for a frame without pc:
   * the nodes whose innermost statement contains the pc, such as the test of an if statement around it and the callee
   * and arguments of the call at it. Resuming skips the statements that do not contain the pc.
   */
  resumedComputations() {
    const pc = this.getPC(), root = this.func?.node;
    if (!pc || !root) return null;
    const indices = new Set(), enclosing = [true];
    const isStatement = node => node.type.endsWith('Statement') || node.type === 'VariableDeclaration' || node.type === 'FunctionDeclaration';
    withMozillaAstDo(root, null, (next, node) => {
      const statement = node !== root && isStatement(node);
      if (statement) enclosing.push(node.start <= pc.start && pc.end <= node.end);
      if (node.astIndex != null && enclosing[enclosing.length - 1]) indices.add(node.astIndex);
      // A nested function has frames of its own.
      if (node === root || !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) next();
      if (statement) enclosing.pop();
    });
    return indices;
  }

  newFrame(func, scope, mapping) {
    mapping = mapping || {};
    var newScope = new Scope(mapping, scope); // create new scope
    var newFrame = new Frame(func, newScope);
    newFrame.setParentFrame(this);
    return newFrame;
  }

  newScope(mapping) { return new Scope(mapping, this.scope); }

	copy() {
	  var scope = this.scope.copy();
	  var func = new Function(this.func.node, scope);
    const managedAccessor = this.func.managedAccessor?.();
    if (managedAccessor) func.managedPropertyAccessor = { ...managedAccessor };
    var copy = new this.constructor(func, scope);
    copy.returnTriggered = this.returnTriggered;
    copy.breakTriggered = this.breakTriggered;
    copy.continueTriggered = this.continueTriggered;
    copy.newTarget = this.newTarget;
    copy.constructorInvocation = this.constructorInvocation;
    var parentFrame = this.getParentFrame();
    if (parentFrame) copy.setParentFrame(parentFrame.copy());
    copy.pc = this.pc;
    copy.pcStatement = this.pcStatement;
    copy.alreadyComputed = obj.extend({}, this.alreadyComputed);
    return copy;
	}

  reset() {
    try {
      var args = this.arguments;
    } catch (e) { /* might throw ReferenceError */ }
    this.scope       = new Scope(null, this.func.lexicalScope);
    this.returnTriggered   = false;
    this.breakTriggered  = null;    // null, true or string (labeled break)
    this.continueTriggered = null;    // null, true or string (labeled continue)
    this.pc        = null;    // program counter, actually an AST node
    this.pcStatement     = null;    // statement node of the pc
    this.alreadyComputed   = {};    // maps astIndex to values. Filled
                      // when we unwind from captured state
    // Pending calls, accessor results, iterator requests, awaits and exceptions belong to the execution that restarts.
    for (const key of ['pendingThrow', 'setterResult', 'awaitRejection', 'pendingIterator', 'pendingDelegate', 'pendingAwait', 'pendingCall', 'generatorRequest'])
      delete this[key];
    if (args != undefined) this.setArguments(args);
  }

  // accessing

  completeReturnValue(value) {
    return (this.newTarget || this.constructorInvocation) && (value === null || typeof value !== 'object' && typeof value !== 'function') ? this.getThis() : value;
  }

  setScope(scope) { return this.scope = scope; }

  getScope() { return this.scope; }

  /** The innermost scope recorded for the lexical (block or loop) node at `astIndex`. */
  recordedLexicalScope(astIndex) {
    let scope = this.scope;
    while (scope && scope.lexicalNodeIndex !== astIndex) scope = scope.getParentScope();
    return scope;
  }

  /** Make a scope of `mapping` for the lexical node at `astIndex` the current scope. */
  enterLexicalScope(astIndex, mapping, parent = this.scope) {
    const scope = new Scope(mapping, parent);
    scope.lexicalNodeIndex = astIndex;
    return this.setScope(scope);
  }

  /**
   * The scope of the declarations of the body of the function: the outermost scope of the frame, or the scope of
   * the body inside the scope of the parameters (see setArguments).
   */
  getFunctionScope() {
    let scope = this.scope;
    while (!scope.isBodyScope && scope.getParentScope() && scope.getParentScope() !== this.func.lexicalScope) scope = scope.getParentScope();
    return scope;
  }

  setParentFrame(frame) { return this.parentFrame = frame; }

  getParentFrame() { return this.parentFrame; }

  getOriginalAst() { return this.func.getAst(); }

 // accessing - mapping

  lookup(name) {
    if (name === 'undefined') return undefined;
    if (name === 'NaN') return NaN;
    if (name === 'arguments')
      return this.scope.has(name) ? this.scope.get(name) : this.getArguments();
    var result = this.scope.findScope(name);
    if (result) return result.val;
    return undefined;
  }

  setArguments(argValues) {
    this.arguments = argValues;
    const interpreter = new Interpreter(), state = {currentFrame: this};
    interpreter.initializesParameters = true;
    const complex = this.func.node.params.some(param => param.type !== 'Identifier');
    if (complex) __declareLexicalBindings(this.scope.getMapping(), this.func.argNames().map(name => [name, 'let']));
    else for (const name of this.func.argNames()) this.scope.addToMapping(name);
    for (let idx = 0; idx < this.func.node.params.length; idx++) {
      const param = this.func.node.params[idx];
      interpreter.bindPattern(param,
        param.type === 'RestElement' ? Array.from(argValues).slice(idx) : argValues[idx], state,
        (id, value) => complex ? __initializeBinding(this.scope.getMapping(), id.name, value) : this.scope.set(id.name, value));
    }
    // The closures that parameters create see the parameters, not the declarations of the body: the body has a scope
    // of its own inside the scope of the parameters, as in JavaScript.
    if (complex && createsClosures(this.func.node.params)) {
      this.setScope(this.newScope({}));
      this.scope.isBodyScope = true;
    }
    return argValues;
  }

  getArguments() {
    if (this.func.node.type === 'ArrowFunctionExpression') {
      if (this.func.lexicalArguments === undefined) throw new ReferenceError('arguments is not defined');
      return this.func.lexicalArguments;
    }
    if (this.scope && this.scope.getMapping() != Global && this.func.isFunction())
      return this.arguments;
    throw new ReferenceError('arguments is not defined');
  }

  /** The new.target of the frame; an arrow reads the one of the frame that created it. */
  getNewTarget() { return this.func.node.type === 'ArrowFunctionExpression' ? this.func.lexicalNewTarget : this.newTarget; }

  setThis(thisObj) { return this.thisObj = thisObj; }

  /** The receiver of the frame: a sloppy function receives the global object for undefined and null, an arrow its lexical one. */
  getThis() {
    return this.isStrict() || this.func?.node?.type === 'ArrowFunctionExpression' || this.thisObj !== undefined && this.thisObj !== null
      ? this.thisObj : Global;
  }

  /** Whether the function of the frame is strict code (see Function.isStrict). */
  isStrict() { return !!this.func?.isStrict?.(); }

  /** Whether the elements of `arguments` are the parameters: in a sloppy function with simple parameters. */
  aliasesArguments() {
    return !this.isStrict() && !!this.func?.node?.params?.every(param => param.type === 'Identifier');
  }

  getException() { return this.exception; }

  /**
   * Whether a try statement of this frame receives an exception thrown at `pc`: one whose block holds `pc` and that
   * has a catch clause, or one whose block or catch clause holds `pc` and whose finally block can replace the
   * exception (see completesAbruptly).
   */
  canCatchAt(pc) {
    let handled = false;
    const inside = node => !!node && node.start <= pc.start && pc.end <= node.end;
    walk.simple(this.func.node.body, {TryStatement(node) {
      if (inside(node.block) && node.handler || (inside(node.block) || inside(node.handler)) && completesAbruptly(node.finalizer)) handled = true;
    }}, custom.visitors.stopAtFunctions);
    return handled;
  }

  /**
   * Whether a catch clause of this frame around `node`, or of a calling frame around its call, receives
   * an exception thrown at `node`. A running caller is at its `callSite`, a suspended one at its pc.
   */
  catchesExceptionAt(node) {
    for (let frame = this; frame && node; ) {
      if (frame.canCatchAt(node)) return true;
      frame = frame.getParentFrame() || frame.resumeCaller;
      node = frame && (frame.getPC() || frame.callSite);
    }
    return false;
  }

  /** The scope in effect at `node`: the current scope without the scopes of the lexical nodes inside `node`. */
  scopeAt(node) {
    const functionScope = this.getFunctionScope(), ast = this.getOriginalAst();
    let scope = this.scope;
    while (scope !== functionScope && scope.lexicalNodeIndex !== undefined) {
      const owner = custom.findNodeByAstIndex(ast, scope.lexicalNodeIndex);
      if (!owner || owner.start < node.start || node.end < owner.end) break;
      scope = scope.getParentScope();
    }
    return scope;
  }

 // control flow

  triggerReturn() { this.returnTriggered = true; }

  triggerBreak(label) { this.breakTriggered = label ? label : true; }

  stopBreak(label) {
    if (label === undefined) label = true;
    if (this.breakTriggered === label)
      this.breakTriggered = null;
  }

  triggerContinue(label) { this.continueTriggered = label ? label : true; }

  stopContinue(label) {
    if (label === undefined) label = true;
    if (this.continueTriggered === label)
      this.continueTriggered = false;
  }

  // resuming

  setAlreadyComputed(mapping) {
    // mapping == {astIndex: value}
    return this.alreadyComputed = mapping;
  }

  /**
   * Throw the rejection with which an iterator request of a for…of loop of this frame resumes; a request that closes
   * the iterator after an exception of the loop body throws that exception, the error of `completion`.
   */
  throwAwaitRejection(completion) {
    if (!Object.prototype.hasOwnProperty.call(this, 'awaitRejection')) return;
    const error = this.awaitRejection;
    delete this.awaitRejection;
    throw completion?.hasError ? completion.error : error;
  }

  supplyCallResult(value) {
    const pending = this.pendingIterator || this.pendingDelegate, setter = this.setterResult;
    delete this.setterResult;
    if (pending) {
      const iterator = this.alreadyComputed[pending.key];
      iterator.result = value;
      iterator.hasResult = true;
      delete this.pendingIterator;
      delete this.pendingDelegate;
    } else this.alreadyComputed[this.pc.astIndex] = setter?.astIndex === this.pc.astIndex ? setter.value : value;
  }

  isAlreadyComputed(nodeOrAstIndex) {
    var astIndex = typeof nodeOrAstIndex === "number" ?
        nodeOrAstIndex : nodeOrAstIndex.astIndex;
    return this.alreadyComputed.hasOwnProperty(astIndex);
  }

  setPC(node) {
    if (!node) {
      this.pcStatement = null;
      return this.pc = null;
    } else {
      var ast = this.getOriginalAst();
      this.pcStatement = custom.findStatementOfNode(ast, node) ||
        (ast.type === 'ArrowFunctionExpression' && ast.body.type !== 'BlockStatement' ? ast.body : ast);
      return this.pc = node;
    }
  }

  getPC(node) {
    if (Object.prototype.hasOwnProperty.call(this, 'serializedPC')) this.__after_deserialize__();
    return this.pc;
  }

  isResuming() { return this.getPC() !== null; }

  resumesAt(node) { return node === this.pc; }

  resumesNow() { this.setPC(null); }

  resumeHasReachedPCStatement() {
    // For now: Just remove the pcStatement attribute to signal that
    // resuming reached it
    return this.pcStatement == null;
  }

  resumeReachedPCStatement() { this.pcStatement = null; }

  isPCStatement(node) {
    return this.pcStatement
      && (node === this.pcStatement
       || node.astIndex === this.pcStatement.astIndex);
  }

 // testing

  isInternal() {
    if (!this._internalModules) {
      // FIXME: URL not available here
      // var internalModules = [
      //   lively.ast.AcornInterpreter
      // ];
      // this._internalModules = internalModules.map(function(m) {
      //   return new URL(m.uri()).relativePathFrom(URL.root);
      // });
      this._internalModules = [
        'lively/ast/AcornInterpreter.js'
      ];
    }
    return this._internalModules.includes(this.getOriginalAst().sourceFile);
  }

};

obj.extend(Frame, {

  create(func, mapping) {
    var scope = new Scope(mapping);
    return new Frame(func, scope);
  },

  global() {
    return this.create(null, Global);
  }

});

export class Scope {
  debugModule() {
    for (let scope = this; scope; scope = scope.getParentScope()) {
      const module = scope.getMapping()[Symbol.for('lively-debug-module')];
      if (module) return module;
    }
  }

  get __dont_serialize__() { return ['mapping', 'computationState']; }

  __additionally_serialize__(snapshot, ref, pool, addFn) {
    const cells = bindingCells(this.mapping);
    for (const [name, value] of this.savedBindingValues(cells)) warnUnsavedFunction(pool, 'the variable ' + name, value);
    if (cells) {
      addFn('serializedBindingCells', savedVariables(cells, Object.entries(cells)));
      const moduleNames = this.mapping[Symbol.for('lively-debug-module-bindings')] || [];
      const recorder = this.mapping.__lvVarRecorder, moduleId = recorder && recorderModule(recorder)?.shortName();
      if (moduleId) {
        addFn('serializedModuleId', moduleId);
        addFn('serializedModuleNames', moduleNames);
        for (const name of moduleNames) addFn('serializedModuleBinding_' + name, pool.expressionSerializer.exprStringEncode({
          __expr__: name, bindings: {[moduleId]: [name]}
        }));
      }
      addFn('serializedExtraBindings', savedVariables(this.mapping, Object.keys(this.mapping)
        .filter(name => !Object.prototype.hasOwnProperty.call(cells, name) && !moduleNames.includes(name)).map(name => [name, this.mapping[name]])));
    }
    else if (savesVariablesOf(this.mapping))
      addFn('serializedExtraBindings', savedVariables(this.mapping, Object.getOwnPropertyNames(this.mapping).map(name => [name, this.mapping[name]])));
    else addFn('mapping', this.mapping);
  }

  /**
   * The names and values of the variables that the scope saves with its binding `cells`, or with its mapping: none of the
   * global object or of a mapping that a snapshot refers to by an expression, such as the helpers of the Array replacements.
   */
  *savedBindingValues(cells) {
    const mapping = this.mapping;
    if (!cells && (mapping === Global || typeof mapping[Symbol.for('lively-serialize-closure')] === 'function' || typeof mapping.__serialize__ === 'function')) return;
    const moduleNames = mapping[Symbol.for('lively-debug-module-bindings')] || [];
    for (const name of Object.keys(mapping)) {
      if (moduleNames.includes(name)) continue;
      const cell = cells && Object.prototype.hasOwnProperty.call(cells, name) ? cells[name] : undefined;
      if (cell && (cell.initialized === false || typeof cell.__serialize__ === 'function')) continue;
      try { yield [name, cell ? cell.value : mapping[name]]; } catch (error) { /* a value that cannot be read is no function to warn about */ }
    }
  }

  /** While the scope is restored, the closures restored inside it wait for it (see RestoredFunction). */
  __deserialize__() { this.restoredClosures = []; }

  __after_deserialize__() {
    if (this.serializedBindingCells || this.serializedExtraBindings) {
      // The scopes of one mapping restore the same mapping (see savedVariables), each with the cells restored so far.
      this.mapping = restoredVariables(this.serializedExtraBindings || {});
      if (this.serializedBindingCells) restoreBindingCells(this.mapping, restoredVariables(this.serializedBindingCells));
      delete this.serializedBindingCells;
      delete this.serializedExtraBindings;
      if (this.serializedModuleId) {
        const recorder = Global.System.get('@lively-env').moduleEnv(Global.System.decanonicalize(this.serializedModuleId)).recorder;
        const names = this.serializedModuleNames || [];
        if (!this.mapping[Symbol.for('lively-debug-module-bindings')]) defineRecorderBindings(this.mapping, recorder, names);
        for (const name of names) delete this['serializedModuleBinding_' + name];
        if (!Object.prototype.hasOwnProperty.call(this.mapping, '__lvVarRecorder')) Object.defineProperty(this.mapping, '__lvVarRecorder', {value: recorder});
        delete this.serializedModuleId;
        delete this.serializedModuleNames;
      }
    }
    const closures = this.restoredClosures;
    delete this.restoredClosures;
    closures?.forEach(fn => fn.__after_deserialize__());
  }

  constructor(mapping, parentScope) {
    this.mapping     = mapping || {};
    this.parentScope = parentScope || null;
    this.nativeSnapshot = capturedBindingMappings.has(this.mapping);
  }

	copy() {
    return new this.constructor(
      obj.extend({}, this.mapping),
      this.parentScope ? this.parentScope.copy() : null
    );
	}

  // accessing

  getMapping() { return this.mapping; }

  setMapping(mapping) { this.mapping = mapping ; }

  getParentScope() { return this.parentScope; }

  setParentScope(parentScope) { this.parentScope = parentScope; }

  // accessing - mapping

  has(name) { return Object.prototype.hasOwnProperty.call(this.mapping, name); }

  hasInChain(name) { return this.has(name) || !!(this.parentScope && this.parentScope.hasInChain(name)); }

  get(name) { return this.mapping[name]; }

  set(name, value) { return this.mapping[name] = value; }

  addToMapping(name) {
    return this.has(name) ? this.get(name) : this.set(name, undefined);
  }

  findScope(name, isSet) {
    if (this.has(name)) {
      return { val: this.get(name), scope: this };
    }
    if (this.getMapping() === Global) { // reached global scope
      if (!isSet)
        throw new ReferenceError(name + ' is not defined');
      else
        return { val: undefined, scope: this };
    }
    // TODO: what is this doing?
    // lookup in my current function
    // if (!this.func) return null;
    // var mapping = this.func.getVarMapping();
    // if (mapping) {
    //     var val = mapping[name];
    //     if (val)
    //         return { val: val, frame: this };
    // }
    var parentScope = this.getParentScope();
    if (!parentScope)
      throw new ReferenceError(name + ' is not defined');
    return parentScope.findScope(name, isSet);
  }

}

// A saved frame, scope or function leaves out the values that a snapshot cannot hold or restore, such as events and
// DOM nodes, and restores them as undefined (see lively-serialize-leniently in lively.serializer2).
for (const cls of [Frame, Scope, Function]) Object.defineProperty(cls.prototype, Symbol.for('lively-serialize-leniently'), {value: true});

obj.extend(Scope, {

  recreateFromFrameState(frameState) {
    var scope, topScope, newScope;
    // frameState: [0], alreadyComputed, [1] = varMapping, [2] = parentFrameState
    do {
      newScope = new Scope(frameState == Global ? Global : frameState[1]);
      if (frameState !== Global) newScope.computationState = frameState[0];
      if (frameState !== Global && frameState[3] !== undefined) newScope.lexicalNodeIndex = frameState[3];
      if (scope)
        scope.setParentScope(newScope);
      else
        topScope = newScope;
      scope = newScope
      frameState = frameState == Global ? null : frameState[2];
    } while (frameState);
    return topScope;
  },

  varMappingOfFrameState(frameState) {
    return this.varMapping(this.recreateFromFrameState(frameState));
  },

  varMapping(scope) {
    // takes a scope instance and returns a simple JS obj (map) that
    // represents the var names / values captured in scope

    return obj.merge.apply(null,
      scopes(scope).invoke("getMapping").reverse());

    function scopes(scope) {
      return [scope].concat(scope.parentScope ?
        scopes(scope.parentScope) : []);
    }
  }

});
