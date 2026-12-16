/*global global, module,Global*/
import { arr, Closure, string } from "lively.lang";
import { ReplaceVisitor, custom, escodegen, parse, parseFunction, query, withMozillaAstDo } from "lively.ast";
import { Interpreter, Function as AcornFunction, Scope, exceptionStops, GeneratorReturn, FrameAbandon } from "./interpreter.js";
import { __createClosure, __closeIteratorsAfterCatch, evaluateInGlobalScope, withNativeCaller, instrumentedCodeRuns, nativeCallerCannotWait, continueCall, isImplicitConversion, originalFunctions, frameFunctions, isControlSignal, capturedBindingMappings, freeVariableNames, runtimeFunctionSource, runtimeFunctionAst, removeRuntimeClosureAnnotations, newComputation, currentComputation, withComputation, suspendComputation, passExceptionsOn } from "./exception.js";
import { getCurrentASTRegistry, rewriteFunction } from "lively.context";
import { runsNatively, inferFunctionNames } from "./rewriter.js";

import { lexicalCaptures, lexicalDeclarations } from './lexical-captures.js';
import { defineBindingCell, defineLexicalCaptures } from '../../lively.modules/src/runtime-closure.js';

let Global = typeof window !== "undefined" ? window : globalThis;

// Code caches contain syntax only; per-invocation mappings stay on the closure.
const parsedSources = new Map(), compiledSources = new WeakMap();
const compilationKey = Symbol('runtime compilation');
/** Bound syntax caches to the most recently used source entries. */
function cacheCode(cache, key, value) {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > 256) cache.delete(cache.keys().next().value);
    return value;
}
/** Parse runtime source once without retaining the function or its captures. */
function runtimeAst(func) {
    const source = runtimeFunctionSource(func);
    const ast = parsedSources.get(source) || runtimeFunctionAst(func, {locations: true, addSource: true}, source);
    cacheCode(parsedSources, source, ast);
    return ast;
}

/** Whether intercepting `func` runs it natively (see runsNatively of the rewriter). */
export function interceptionRunsNatively(func) { return runsNatively(runtimeAst(func)); }

// Module code reaches its top-level bindings through a recorder: `__lvVarRecorder` in
// lively.modules, `__varRecorder__` in freezer bundles, where Rollup names the recorders
// of further modules in a chunk with a base-64 suffix: `__varRecorder__$1`, `__varRecorder__$1Z`, ...
const recorderName = /^(__lvVarRecorder|__varRecorder__(\$[\w$]+)?)$/;

/** Whether `name` is the name of a module recorder in compiled module code. */
export function isRecorderName(name) { return recorderName.test(name); }

function removeToplevelRecorderRefs(ast) {
    return ReplaceVisitor.run(removeRuntimeClosureAnnotations(ast), node => {
        if (!node) return node;
        if (node.type !== 'MemberExpression' || node.computed || !node.object) return node;
        if (node.object.type !== 'Identifier' || !recorderName.test(node.object.name)) return node;
        return node.property;
    });
}

/** Box receivers while preserving the native null/undefined rejection. */
function arrayObject(value) {
  if (value == null) throw new TypeError('Array method called on null or undefined');
  return Object(value);
}

/** Capture LengthOfArrayLike once, using ToLength numeric conversion. */
function arrayLength(object) {
  const length = +object.length;
  return length > 0 ? Math.min(Math.floor(length), Number.MAX_SAFE_INTEGER) : 0;
}

/** Validate callbacks even when the receiver is empty. */
function arrayCallback(callback) {
  if (typeof callback !== 'function') throw new TypeError('Array callback must be callable');
}

/** Create map/filter results with the receiver's Array species. */
function arraySpeciesCreate(object, length) {
  let constructor;
  if (Array.isArray(object)) {
    constructor = object.constructor;
    // The intrinsic Array from another realm is treated as the default species.
    if (typeof constructor === 'function' && constructor !== Array &&
        globalThis.Function.prototype.toString.call(constructor) === 'function Array() { [native code] }') constructor = undefined;
    if (constructor && (typeof constructor === 'object' || typeof constructor === 'function')) {
      constructor = constructor[Symbol.species];
      if (constructor === null) constructor = undefined;
    }
  }
  return constructor === undefined ? new Array(length) : new constructor(length);
}

/** Create result elements without invoking inherited setters. */
function arrayDefine(object, key, value) {
  Object.defineProperty(object, key, {value, writable: true, enumerable: true, configurable: true});
}

/** Preserve sort's throwing Set semantics on read-only indices. */
function arraySet(object, key, value) {
  if (!Reflect.set(object, key, value)) throw new TypeError('Cannot write array index ' + key);
}

/** Preserve sort's throwing Delete semantics when trailing holes remain. */
function arrayDelete(object, key) {
  if (!Reflect.deleteProperty(object, key)) throw new TypeError('Cannot delete array index ' + key);
}

/** Use ToString semantics, including the rejection of Symbols. */
function arraySortString(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value);
}

// The state that every copy of the debugger modules shares (see debuggerState in exception.js).
const debuggerState = Global[Symbol.for('lively-debugger-state')] ||= {};
// The Array methods that the replacements below stand in for while debug support is enabled, and the replacements.
const nativeArrayMethods = debuggerState.nativeArrayMethods ||= {}, rewrittenArrayMethods = debuggerState.rewrittenArrayMethods ||= {};

/**
 * The result of the native Array method `name` with `receiver` and `args`, which a replacement runs for a call other
 * than a direct call of instrumented code (see enableDebugSupport). While instrumented code runs, as for a setter that
 * an assignment of instrumented code runs, the native method is the native caller of its callbacks.
 */
function arrayNative(name, receiver, args) {
  const method = nativeArrayMethods[name];
  return debuggerState.nativeCaller === null ? withNativeCaller(method, () => Reflect.apply(method, receiver, args))
    : Reflect.apply(method, receiver, args);
}

/**
 * The variables of the Array replacements below. A saved frame of a replacement refers to them by an expression,
 * which restores the helpers of the debugger that loads the frame.
 * The top-level definitions of this module also apply to values that exist already: the bundle chunk runs again over
 * the exports of the module revived from source (see debuggerState in exception.js).
 */
export const arrayHelpers = {arrayObject, arrayLength, arrayCallback, arraySpeciesCreate, arrayDefine, arraySet, arrayDelete, arraySortString,
  arrayNative, nativeArrayMethods, rewrittenArrayMethods, debuggerState};
Object.defineProperty(arrayHelpers, Symbol.for('lively-serialize-closure'), {configurable: true, value(pool) {
  return pool.expressionSerializer.exprStringEncode({__expr__: '__lvArrayHelpers',
    bindings: {'lively.context/lib/stackReification.js': [{exported: 'arrayHelpers', local: '__lvArrayHelpers'}]}});
}});
// The interpreter calls the helpers natively, also for Step Into (see lively-debug-native).
for (const helper of Object.values(arrayHelpers)) {
  if (typeof helper === 'function') Object.defineProperty(helper, Symbol.for('lively-debug-native'), {value: true});
}

let NativeArrayFunctions = {
  sort: function(compare) {
    if (compare !== undefined) arrayCallback(compare);
    var object = arrayObject(this), length = arrayLength(object), values = [];
    for (var index = 0; index < length; index++) if (index in object) values.push(object[index]);
    // A stable merge keeps callback invocations resumable, unlike native sort.
    for (var width = 1; width < values.length; width *= 2) {
      var merged = [];
      for (var start = 0; start < values.length; start += width * 2) {
        var left = start, middle = Math.min(start + width, values.length), right = middle, end = Math.min(start + width * 2, values.length);
        while (left < middle && right < end) {
          var x = values[left], y = values[right], order;
          if (x === undefined) order = y === undefined ? 0 : 1;
          else if (y === undefined) order = -1;
          else if (compare !== undefined) order = +Reflect.apply(compare, undefined, [x, y]);
          else { var a = arraySortString(x), b = arraySortString(y); order = a < b ? -1 : a > b ? 1 : 0; }
          if (!(order > 0)) merged.push(values[left++]);
          else merged.push(values[right++]);
        }
        while (left < middle) merged.push(values[left++]);
        while (right < end) merged.push(values[right++]);
      }
      values = merged;
    }
    for (var index = 0; index < values.length; index++) arraySet(object, index, values[index]);
    for (; index < length; index++) arrayDelete(object, index);
    return object;
  },

  filter: function(iterator, context) {
    var object = arrayObject(this), length = arrayLength(object);
    arrayCallback(iterator);
    var result = arraySpeciesCreate(object, 0), next = 0;
    for (var index = 0; index < length; index++) {
      if (!(index in object)) continue;
      var value = object[index];
      if (Reflect.apply(iterator, context, [value, index, object])) arrayDefine(result, next++, value);
    }
    return result;
  },

  forEach: function(iterator, context) {
    var object = arrayObject(this), length = arrayLength(object);
    arrayCallback(iterator);
    for (var index = 0; index < length; index++) {
      if (index in object) Reflect.apply(iterator, context, [object[index], index, object]);
    }
  },

  some: function(iterator, context) {
    var object = arrayObject(this), length = arrayLength(object);
    arrayCallback(iterator);
    for (var index = 0; index < length; index++) {
      if (index in object && Reflect.apply(iterator, context, [object[index], index, object])) return true;
    }
    return false;
  },

  every: function(iterator, context) {
    var object = arrayObject(this), length = arrayLength(object);
    arrayCallback(iterator);
    for (var index = 0; index < length; index++) {
      if (index in object && !Reflect.apply(iterator, context, [object[index], index, object])) return false;
    }
    return true;
  },

  map: function(iterator, context) {
    var object = arrayObject(this), length = arrayLength(object);
    arrayCallback(iterator);
    var result = arraySpeciesCreate(object, length);
    for (var index = 0; index < length; index++) {
      if (index in object) arrayDefine(result, index, Reflect.apply(iterator, context, [object[index], index, object]));
    }
    return result;
  },

  reduce: function(iterator, memo) {
    var object = arrayObject(this), length = arrayLength(object), index = 0;
    arrayCallback(iterator);
    if (arguments.length < 2) {
      while (index < length && !(index in object)) index++;
      if (index === length) throw new TypeError('Reduce of empty array with no initial value');
      memo = object[index++];
    }
    for (; index < length; index++) {
      if (index in object) memo = Reflect.apply(iterator, undefined, [memo, object[index], index, object]);
    }
    return memo;
  },

  reduceRight: function(iterator, memo) {
    var object = arrayObject(this), length = arrayLength(object), index = length - 1;
    arrayCallback(iterator);
    if (arguments.length < 2) {
      while (index >= 0 && !(index in object)) index--;
      if (index < 0) throw new TypeError('Reduce of empty array with no initial value');
      memo = object[index--];
    }
    for (; index >= 0; index--) {
      if (index in object) memo = Reflect.apply(iterator, undefined, [memo, object[index], index, object]);
    }
    return memo;
  }
};

export const debugReplacements = {
        Function: {
            bind: {},
            call: {},
            applyt: {}
        },
        Array: {
            sort: {
                dbg: NativeArrayFunctions.sort
            },
            filter: {
                dbg: NativeArrayFunctions.filter
            },
            forEach: {
                dbg: NativeArrayFunctions.forEach
            },
            some: {
                dbg: NativeArrayFunctions.some
            },
            every: {
                dbg: NativeArrayFunctions.every
            },
            map: {
                dbg: NativeArrayFunctions.map
            },
            reduce: {
                dbg: NativeArrayFunctions.reduce
            },
            reduceRight: {
                dbg: NativeArrayFunctions.reduceRight
            }
        },
        String: {
            // TODO: second parameter can be function (replaceValue)
            replace: {}
        },
        JSON: {
            // TODO: second parameter can be function (replacer)
            stringify: {}
        }
    }

// The native Array methods that have replacements, by name.
const replacedArrayMethods = new Map(Object.keys(debugReplacements.Array).map(name => [nativeArrayMethods[name] || Array.prototype[name], name]));
const interpretedArrayMethods = {};

/**
 * The interpreted function of the replacement (see debugReplacements) of the native Array method `func`, in the scope
 * of the helpers of the replacements, or undefined for another function. Interpreted code that calls a native Array
 * method with a replacement runs it: the calls of its callbacks are calls of interpreted code, which stay in the
 * computation, as in rewritten code while debug support is enabled.
 */
export function interpretedArrayMethod(func) {
  const name = replacedArrayMethods.get(func);
  if (!name) return;
  if (!interpretedArrayMethods[name]) {
    const replacement = debugReplacements.Array[name].dbg;
    // The source of a bundle reads the helpers from the module recorder, which the scope of the helpers stands for.
    const ast = custom.addAstIndex(removeToplevelRecorderRefs(parseFunction(String(replacement), {locations: true, addSource: true})));
    // Native methods keep null and undefined receivers, as strict code does.
    Object.assign(ast, {inStrictCode: true, inferredName: name});
    interpretedArrayMethods[name] = new AcornFunction(ast, new Scope(arrayHelpers, new Scope(Global)), replacement).asFunction();
  }
  return interpretedArrayMethods[name];
}

debuggerState.supportDepth ||= 0;

export function debugSupportEnabled() { return debuggerState.supportDepth > 0; }

export function enableDebugSupport(astRegistry) {
  // FIXME currently only takes care of Array
  try {
      Global.lively ||= {};
      if (debuggerState.supportDepth++) return;
      debuggerState.configOption = Global.lively.Config?.enableDebuggerStatements;
      (Global.lively.Config ||= {}).enableDebuggerStatements = true;
      astRegistry = astRegistry || getCurrentASTRegistry();
      var replacements = debugReplacements;
      // Compile every replacement before installing any: the compiler uses the native methods.
      for (var method in replacements.Array) {
          if (!replacements.Array.hasOwnProperty(method)) continue;
          var spec = replacements.Array[method];
          if (spec.astRegistry !== astRegistry) {
              const closure = asRewrittenClosure(spec.dbg, arrayHelpers, astRegistry);
              // Native methods keep null/undefined receivers; the compiled body needs a directive outside its
              // generated try/catch for that too. Called other than directly by instrumented code (see enterCall),
              // such as by an uninstrumented helper or a setter that an assignment of instrumented code runs, it
              // runs the native method, whose exceptions and callbacks stay native (see arrayNative).
              if (!closure.ast.callsNativeMethod) closure.ast.body.body.unshift(
                  {type: 'ExpressionStatement', directive: 'use strict', expression: {type: 'Literal', value: 'use strict'}},
                  ...parseFunction('function () { if (__livelyClosureFrameState[1].debuggerState.nativeCaller || ' +
                      '__livelyClosureFrameState[1].debuggerState.directCallee !== __livelyClosureFrameState[1].rewrittenArrayMethods.' + method +
                      ') return __livelyClosureFrameState[1].arrayNative("' + method + '", this, arguments); }').body.body);
              closure.ast.callsNativeMethod = true;
              // A native caller of a replacement runs the native method instead.
              spec.rewritten = closure.getRewrittenFunc(false);
              Object.defineProperties(spec.rewritten, {
                  name: {value: method, configurable: true},
                  length: {value: Array.prototype[method].length, configurable: true}
              });
              spec.astRegistry = astRegistry;
          }
      }
      for (var method in replacements.Array) {
          if (!replacements.Array.hasOwnProperty(method)) continue;
          var spec = replacements.Array[method];
          nativeArrayMethods[method] = Array.prototype[method];
          Array.prototype[method] = rewrittenArrayMethods[method] = spec.rewritten;
      }
  } catch(e) {
      disableDebugSupport();
      throw e;
  }
}

export function disableDebugSupport() {
  if (!debuggerState.supportDepth || --debuggerState.supportDepth) return;
  Global.lively.Config.enableDebuggerStatements = debuggerState.configOption;
  for (var method in debugReplacements.Array) Array.prototype[method] = nativeArrayMethods[method] || Array.prototype[method];
}

/**
 * The debugger that handles the stops of instrumented functions without module that native code calls:
 * the module debugger, which opens a debugger window and returns a promise of the result. Returns the
 * previous one.
 */
export function setNativeBoundaryRuntime(runtime) {
  const previous = debuggerState.nativeBoundaryRuntime;
  debuggerState.nativeBoundaryRuntime = runtime;
  return previous;
}

/**
 * Call an instrumented function without module (`invoke` runs it): instrumented code continues its
 * computation in it. A native caller, also one that an operation of instrumented code runs (`native`, see
 * callOf), or no computation, makes it the boundary of its own computation: its exceptions reach the caller as
 * they are, its stops go to the native boundary runtime, without one it runs past them, and an async function
 * returns a promise. A `conversion` (see isImplicitConversion) is such a boundary for every caller, and so is a
 * `direct` call of an async function by instrumented code: as natively, its caller continues at its first await
 * with the promise of its result.
 */
export function callAtNativeBoundary(invoke, async = false, conversion = false, direct = false, native = false) {
  if (instrumentedCodeRuns() && !conversion && !native && !(async && direct)) return invoke();
  // A conversion and a call by native iteration or parameter initialization cannot wait for the debugger: they run past their stops.
  const runtime = conversion || nativeCallerCannotWait() ? null : undefined;
  // The exceptions of what the boundary runs reach the native caller as they are (see passExceptionsOn); without a
  // debugger for its stops, so do those of the computation after a stop.
  return withComputation(newComputation(runtime === null || !debuggerState.nativeBoundaryRuntime), () => passExceptionsOn(() => withNativeCaller(null, () => {
    if (async) return new Promise((resolve, reject) => {
      try { resolve(invoke()); } catch (error) { try { resolve(settleAtNativeBoundary(error, runtime, false, direct)); } catch (error) { reject(error); } }
    });
    try { return invoke(); } catch (error) { return settleAtNativeBoundary(error, runtime); }
  })));
}

/**
 * The result for the native caller of a function whose computation unwound with `error`: `runtime` (null:
 * none) handles a stop. A `synchronous` caller cannot receive a promise (see continuePastStops). The stops of a
 * `direct` call, an async call that instrumented code makes, open debuggers of their own (see deliver of the
 * module debugger).
 */
export function settleAtNativeBoundary(error, runtime = debuggerState.nativeBoundaryRuntime, synchronous = false, direct = false) {
  const unwind = error?.isUnwindException ? error : error?.unwindException;
  if (!unwind) throw error;
  if (!isControlSignal(unwind.error)) {
    // An exception reaches the native caller as it is; the iterators that its unwind left open close.
    __closeIteratorsAfterCatch(unwind);
    throw unwind.release();
  }
  return runtime ? runtime.capture(unwind, false, direct) : continuePastStops(Continuation.fromUnwindException(unwind), synchronous);
}

/** The number of stops that a computation runs past in one synchronous run at most (see resumePast). */
const runPastLimit = 100000;
/**
 * Resume the stopped `continuation` with `options`, whose computation ran past `count` stops without completing.
 * After runPastLimit stops, the computation ends with an Error for its native caller instead, also one whose resumes
 * reach a stop again each time.
 */
export function resumePast(continuation, count, options) {
  if (count < runPastLimit) return continuation.resume(options);
  throw new Error(`Lively debugger: a computation ran past ${runPastLimit} stops without completing, so the debugger ends ` +
    `it; it may reach its stop in ${continuation.currentFrame.func.name() || '<anonymous>'} again at every resume`);
}

const stopsRunPast = debuggerState.stopsRunPast ||= new WeakSet();
/**
 * Resume the stopped `continuation` until its computation completes, for a native caller that cannot wait
 * for the debugger, such as the iteration of a spread. Warns once for each function that runs past a stop.
 * The completion of a pending await or of a call that waits for the desktop scope reader is a promise, which a
 * `synchronous` caller, such as the request of a synchronous generator, cannot take: there the computation ends and
 * the caller receives an exception (see cannotWaitError).
 */
export function continuePastStops(continuation, synchronous = false) {
  for (let count = 0; ; continuation = resumePast(continuation, count++, {wait: !synchronous})) {
    if (typeof continuation?.then === 'function') return continuation.then(continuation => continuePastStops(continuation));
    if (continuation?.isThrowCompletion) throw continuation.error;
    if (continuation?.isReturnCompletion) return continuation.value;
    if (!continuation?.isContinuation) return continuation;
    if (continuation.reason === 'exception') throw continuation.exception;
    if (synchronous && ['await', 'bindings'].includes(continuation.reason)) throw cannotWaitError(continuation);
    const frames = continuation.frames(), entry = frames[frames.length - 1].func.node;
    if (!['await', 'bindings'].includes(continuation.reason) && !stopsRunPast.has(entry)) {
      stopsRunPast.add(entry);
      console.warn(`Lively debugger: ${frames[frames.length - 1].func.name() || '<anonymous>'} runs past its stop: its native caller cannot wait for the debugger`);
    }
  }
}

/**
 * The error for a native caller that cannot wait for the pending await or for the closure bindings that the desktop
 * scope reader reads (see continuePastStops) of the stopped `continuation`.
 */
function cannotWaitError(continuation) {
  const caller = 'a native caller that cannot wait, such as the iteration of a spread,';
  if (continuation.reason === 'await') return new Error('Lively debugger: ' + caller + ' reached a pending await');
  const {func, names} = continuation.error, variables = names.filter(name => !isRecorderName(name));
  if (variables.length < names.length) variables.push('the variables of its module');
  return new Error('Missing closure bindings: ' + variables.join(', ') + ' of ' + (func.name || '<anonymous>') + ': ' + caller +
    ' does not wait for the lively.next desktop app to read them.');
}

export function run(func, astRegistry, args, optMapping) {
  // FIXME: __getClosure - needed for UnwindExceptions also used here - uses
  //        lively.ast.Rewriting.getCurrentASTRegistry()
  astRegistry = astRegistry || getCurrentASTRegistry();
  // Compile before the Array methods are replaced: an error of the compiler is an ordinary exception.
  if (!func.livelyDebuggingEnabled)
      func = stackCaptureMode(func, optMapping, astRegistry);
  enableDebugSupport(astRegistry);
  try {
      // run captures the computation it starts, also when intercepted code calls it, and returns it suspended. Its call
      // of the function is neither a direct call nor a native caller's call (see callOf).
      const receiver = optMapping && optMapping.this, call = {direct: false, passOn: false, native: false,
        conversion: isImplicitConversion(func, receiver, args || [])};
      return { isContinuation: false, returnValue: withComputation(newComputation(), () => withNativeCaller(null, () =>
        continueCall(func, call, () => func.apply(receiver, args || [])))) };
  } catch (e) {
      // e will not be an UnwindException in rewritten system (gets unwrapped)
      if (!e?.isUnwindException && !e?.unwindException) throw e;
      e = e.isUnwindException ? e : e.unwindException;
      const continuation = Continuation.fromUnwindException(e);
      if (continuation.reason !== 'await') return continuation.suspend();
      return continuation.resume().then(result => {
          if (result?.isThrowCompletion) throw result.error;
          return result?.isContinuation ? result.suspend() : {isContinuation: false, returnValue: result?.isReturnCompletion ? result.value : result};
      });
  } finally {
      disableDebugSupport(astRegistry);
  }
}

export async function runWithCapturedBindings(func, astRegistry, args, mapping = {}) {
    if (func.livelyDebuggingEnabled) return run(func, astRegistry, args, mapping);
    const ast = removeRuntimeClosureAnnotations(runtimeFunctionAst(func));
    const missing = freeVariableNames(ast).filter(name => !Object.prototype.hasOwnProperty.call(mapping, name) && !(name in Global));
    const liveBindings = func[Symbol.for('lively-debug-bindings')];
    // A recorded function runs with its recorded bindings, also those named like globals.
    if (!missing.length && !liveBindings) return run(func, astRegistry, args, mapping);
    const capture = Global.livelyDesktop?.debugger?.captureFunctionBindings;
    if (liveBindings) addRecorderBindings(liveBindings, ast);
    const available = liveBindings && !unboundNames(func, liveBindings, missing).length;
    if (!capture && !available) throw missingBindingsError(func, missing);
    const bindings = available ? Object.defineProperties({}, Object.getOwnPropertyDescriptors(liveBindings)) : await capture(func, missing);
    addRecorderBindings(bindings, ast);
    if (!liveBindings) capturedBindingMappings.add(bindings);
    Object.defineProperties(bindings, Object.getOwnPropertyDescriptors(mapping));
    return run(func, astRegistry, args, bindings);
}

/**
 * Add the module bindings that `ast` references to the closure `bindings` of a module function, also the variables
 * that the module's evaluated source (see evaluatedSource of lively.modules) declares under the names of globals that
 * lively.ast knows, such as `escape` or `performance`. For a recorder that a reload detached from its module (see
 * detachedRecorder), these are the variables that the module source of the recorded function declares. A
 * module compiled without debugging keeps its variables named like some globals out of its recorder: a function of
 * such a module that the module intercepts (see setDebuggingEnabled) and that uses one throws, also in a workspace
 * doit in the module, and runs natively. While the module evaluates its own source (see isEvaluatingOwnSource of
 * lively.modules), whose declarations may not have run yet, it does not throw.
 */
export function addRecorderBindings(bindings, ast) {
    const recorder = bindings.__lvVarRecorder;
    if (!recorder) return;
    const module = recorder.__currentLivelyModule;
    const source = detachedRecorder(recorder) ? bindings[Symbol.for('lively-debug-module-source')] : module?.evaluatedSource();
    const declared = moduleDeclarations(recorder, source).names;
    const names = freeVariableNames(removeToplevelRecorderRefs(ast), declared).filter(name => !Object.prototype.hasOwnProperty.call(bindings, name));
    const held = name => { const descriptor = Object.getOwnPropertyDescriptor(recorder, name); return !!descriptor && !descriptor.get; };
    const unreachable = module?.debuggingEnabled && !module.isEvaluatingOwnSource() ? names.filter(name => declared.has(name) && !held(name)) : [];
    if (unreachable.length) {
        throw new Error(`The module variables ${unreachable.join(', ')} of ${module.id} are named like globals that the module's compiled ` +
            'code keeps out of its recorder; reload the module to debug the functions that use them');
    }
    defineRecorderBindings(bindings, recorder, names.filter(name => name in recorder));
}

/** Whether `module` exports another variable under the name of its variable `name`, as `export { other as name }`. */
function exportsOtherVariableAs(module, name) {
    return module.sourceExports().some(({local, exported}) => exported === name && local !== name);
}

/**
 * Whether `recorder`, a recorder of compiled module code, is one that a reload detached from its module (see unloadEnv
 * of lively.modules): the module interface that it names holds another recorder or none. The code of the replaced
 * evaluation keeps using it.
 */
function detachedRecorder(recorder) {
    const module = recorder.__currentLivelyModule;
    return !!module && module._recorder !== recorder;
}

/**
 * Define `names` on `bindings` as live views of the module `recorder`, listed under lively-debug-module-bindings.
 * An assignment has the effects of an assignment of the module's compiled code (see assignVariable in lively.modules):
 * the module updates the export of an exported variable for its importers. A recorder that a reload detached from its
 * module (see detachedRecorder) holds the assigned value, and the module's exports stay.
 */
export function defineRecorderBindings(bindings, recorder, names) {
    const namesKey = Symbol.for('lively-debug-module-bindings'), module = recorder.__currentLivelyModule;
    if (!bindings[namesKey]) Object.defineProperty(bindings, namesKey, {value: []});
    for (const name of names) {
        defineBindingCell(bindings, name, {get value() { return recorder[name]; }, set value(value) {
            if (module && !detachedRecorder(recorder)) module.assignVariable(name, value, exportsOtherVariableAs(module, name));
            else recorder[name] = value;
        }}, {checked: false, configurable: true});
        bindings[namesKey].push(name);
    }
}

/** The id of the module that the lively-module-meta `location` of a function or a class names. */
function moduleIdOfLocation({package: pkg, pathInPackage}) {
    return pkg?.name ? string.joinPath(pkg.name, pathInPackage) : pathInPackage;
}

/** The module of lively.modules that the lively-module-meta `location` names, if it lists the module. */
function moduleOfLocation(location, S = Global.System) {
    if (!location || typeof S?.get !== 'function') return;
    return S.get('@lively-env')?.loadedModules[S.decanonicalize(moduleIdOfLocation(location))];
}

/** The module of lively.modules whose variables `recorder` holds, a recorder of compiled module code or of a bundle. */
export function recorderModule(recorder) {
    if (recorder.__currentLivelyModule) return recorder.__currentLivelyModule;
    return Object.values(Global.System?.get?.('@lively-env')?.loadedModules || {})
        .find(module => module._frozenModule && module._recorder === recorder);
}

/**
 * Record the top-level function `func` of a module that lively.modules loaded without interception for debugging, as
 * an intercepted module records its functions (see recordDebugClosure): the module that the lively-module-meta of
 * `func` names, if its recorder holds `func`. The debugger then runs the source of `func` as written, whose module
 * variables are views of the recorder, without the desktop reader.
 */
export function recordModuleFunction(func) {
    const meta = func[Symbol.for('lively-object-meta')];
    if (func[Symbol.for('lively-debug-bindings')] || typeof meta?.moduleSource !== 'string') return;
    const module = moduleOfLocation(func[Symbol.for('lively-module-meta')]);
    if (module?.recorder[func.name] === func) module.recordDebugClosure(func, {}, meta.start, meta.end, meta.moduleSource, func.name, undefined, undefined, undefined, true);
}

/**
 * The module of a freezer bundle that defines the top-level function `func`, and the name of `func` in that module,
 * while the debugger has not recorded `func`. A fast-loaded world runs Lively's packages from bundles; lively.modules
 * lists their modules with the recorders of the bundles, which hold the variables of a module under their names.
 */
export function bundledModuleFunction(func) {
    if (func[Symbol.for('lively-debug-bindings')] || func[Symbol.for('lively-object-meta')]) return;
    const module = moduleOfLocation(func[Symbol.for('lively-module-meta')]);
    if (!module?._frozenModule) return;
    const recorder = module.recorder, name = Object.keys(recorder).find(key => recorder[key] === func);
    return name && {module, name};
}

/**
 * A binding cell of an import: a view of the export `imported` (`'*'`: the namespace) of the module `moduleName`,
 * which a snapshot saves by reference.
 */
export function importCell(moduleName, imported, S = Global.System) {
    return {
        kind: 'const', initialized: true,
        get value() {
            const exports = S.get(S.decanonicalize(moduleName));
            return imported === '*' ? exports : exports?.[imported];
        },
        set value(value) { throw new TypeError('Assignment to constant variable.'); },
        __serialize__() {
            return {__expr__: 'importCell(' + JSON.stringify(moduleName) + ', ' + JSON.stringify(imported) + ')',
                bindings: {'lively.context/lib/stackReification.js': ['importCell']}};
        }
    };
}

/**
 * Record the top-level function `func` of a module of a freezer bundle (see bundledModuleFunction) like
 * recordModuleFunction, with the source of the module's file, which the bundle does not contain: the debugger runs the
 * source of `func` as written, whose module variables are views of the bundle's recorder and whose imports are views
 * of the exports of the modules they name (see importCell), also those named like globals. Answers whether it
 * recorded `func`. A function stays as it is when the module's source cannot be read, does not declare it, or when it
 * uses a variable that is neither in the recorder, an import of a module that the loader has, nor a global.
 */
export async function recordBundledFunction(func) {
    const bundled = bundledModuleFunction(func);
    if (!bundled) return false;
    const {module, name} = bundled, S = module.System;
    let source, scope, used;
    try { source = await module.source(); scope = await module.scope(); } catch (error) { return false; }
    const declaration = scope.funcDecls.find(node => node.id?.name === name);
    if (!declaration || func[Symbol.for('lively-debug-bindings')]) return false;
    const {start, end} = declaration;
    try { used = freeVariableNames(parseFunction(source.slice(start, end))); } catch (error) { return false; }
    const cells = {};
    for (const {local, imported, fromModule} of query.imports(scope)) {
        const id = local && used.includes(local) && S.decanonicalize(fromModule, module.id);
        if (id && S.get(id)) cells[local] = importCell(S.get('@lively-env').loadedModules[id]?.shortName() || id, imported, S);
    }
    if (used.some(variable => !(variable in cells) && !(variable in module.recorder) && !(variable in Global))) return false;
    module.recordDebugClosure(func, cells, start, end, source, name, undefined, undefined, undefined, true);
    return true;
}

/**
 * The error for the closure bindings `names` of `func` that neither its recording nor the desktop reader supplies. A
 * recorder of compiled module code among them stands for the variables of the module of `func`.
 */
function missingBindingsError(func, names) {
    const recorders = names.filter(isRecorderName);
    const location = func[Symbol.for('lively-module-meta')] || func[Symbol.for('lively-class-member')]?.[Symbol.for('lively-module-meta')];
    const variables = recorders.length ? ['the module variables of ' + (location ? moduleIdOfLocation(location) : 'its module') +
        ' (' + recorders.join(', ') + ')'] : [];
    return new Error('Missing closure bindings: ' + names.filter(name => !isRecorderName(name)).concat(variables).join(', ') +
        '. Retained bindings are read by the lively.next desktop app unless LIVELY_APP_FUNCTION_SCOPES=0.');
}

/**
 * The interpreted function of `func` with the closure bindings `names` that it uses, from its recording or from the
 * desktop reader. A function of a bundled module is recorded first (see recordBundledFunction).
 */
export async function prepareCapturedFunction(func, names) {
    const recorded = await recordBundledFunction(func);
    const liveBindings = func[Symbol.for('lively-debug-bindings')];
    const capture = Global.livelyDesktop?.debugger?.captureFunctionBindings;
    const ast = inferFunctionNames(removeRuntimeClosureAnnotations(runtimeFunctionAst(func, {locations: true, addSource: true, addAstIndex: true})));
    if (recorded) names = freeVariableNames(ast).filter(name => !(name in Global));
    if (!names.length && !liveBindings) return new AcornFunction(ast, new Scope(Global), func).asFunction();
    if (liveBindings) addRecorderBindings(liveBindings, ast);
    const available = liveBindings && !unboundNames(func, liveBindings, names).length;
    if (!capture && !available) throw missingBindingsError(func, names);
    const bindings = available ? liveBindings : await capture(func, names);
    addRecorderBindings(bindings, ast);
    if (!liveBindings) capturedBindingMappings.add(bindings);
    const interpreted = new AcornFunction(ast, new Scope(bindings, new Scope(Global)), func).asFunction();
    return interpreted;
}

/**
 * The names among `names`, variables that the function `func` uses, that its recorded `bindings` lack and that only
 * the desktop reader supplies (see prepareCapturedFunction). A recorded function that runs from its source as written
 * and that lies in no node of its module source with variables of its own (see localScopeType), such as a top-level
 * function or a method of a top-level class, has only the variables of its module around it: a name that its
 * bindings lack and that its module source does not declare is a global. The debugger resolves it in the global scope
 * when the code reads it, as natively: `typeof` of an absent global is 'undefined', reading one throws a ReferenceError.
 */
export function unboundNames(func, bindings, names) {
    const unbound = names.filter(name => !bindings || !Object.prototype.hasOwnProperty.call(bindings, name));
    const recorder = bindings?.__lvVarRecorder, meta = func[Symbol.for('lively-object-meta')];
    if (!unbound.length || !recorder || typeof meta?.moduleSource !== 'string') return unbound;
    const {start, end, moduleSource} = meta, {names: declared, localScopes} = moduleDeclarations(recorder, moduleSource);
    const enclosed = !localScopes || localScopes.some(([from, to]) => from <= start && end <= to && (from < start || end < to));
    if (enclosed || runtimeFunctionSource(func) !== moduleSource.slice(start, end)) return unbound;
    return unbound.filter(name => declared.has(name));
}

// The nodes with variables of their own: functions and methods, blocks, loops, catch clauses, switches and with
// statements. A class body binds the name of its class, which the recording of its methods supplies (see
// debugClassChanges of lively.modules).
const localScopeType = /Function|Method|Block|^For|^Catch|^Switch|^With/;

/** The source ranges of the nodes of `ast` with variables of their own (see localScopeType) that no other such node contains. */
function outermostLocalScopes(ast) {
    const ranges = [];
    for (const nodes = [ast]; nodes.length;) {
        for (const value of Object.values(nodes.pop())) {
            for (const child of Array.isArray(value) ? value : [value]) {
                if (typeof child?.type !== 'string') continue;
                if (localScopeType.test(child.type)) ranges.push([child.start, child.end]);
                else nodes.push(child);
            }
        }
    }
    return ranges;
}

const declarationsOfRecorders = new WeakMap();
/**
 * The top-level declarations of `source`, a source of the module whose recorder is `recorder`: the identifiers of its
 * function declarations, also exported ones, the names of all its top-level variables, also imports, and the source
 * ranges of its outermost nodes with variables of their own (see outermostLocalScopes), null for a source that does
 * not parse. The module parses the source with lively.ast or, for syntax such as JSX or class static blocks, with the
 * parser of its transpiler (see parseForDebugging); the declarations of the two sources read last are kept for each
 * recorder.
 */
function moduleDeclarations(recorder, source) {
    if (typeof source !== 'string') return {functionIds: [], names: new Set(), localScopes: null};
    let sources = declarationsOfRecorders.get(recorder);
    if (!sources) declarationsOfRecorders.set(recorder, sources = new Map());
    let declarations = sources.get(source);
    if (!declarations) {
        const module = recorderModule(recorder);
        let program;
        try { program = module?.parseForDebugging ? module.parseForDebugging(source) : parse(source); } catch (error) { /* unparsed source */ }
        const statements = ((program?.program || program)?.body || []).map(node => node.type.startsWith('Export') ? node.declaration : node).filter(Boolean);
        const ids = statements.flatMap(node => node.type === 'ImportDeclaration' ? node.specifiers.map(specifier => specifier.local)
            : node.type === 'VariableDeclaration' ? query.helpers.declIds(node.declarations.map(declarator => declarator.id)) : node.id ? [node.id] : []);
        declarations = {functionIds: statements.flatMap(node => node.type === 'FunctionDeclaration' && node.id ? [node.id] : []), names: new Set(ids.map(id => id.name)),
            localScopes: program ? outermostLocalScopes(program) : null};
        sources.set(source, declarations);
        if (sources.size > 2) sources.delete(sources.keys().next().value);
    }
    return declarations;
}

/** Whether the function at the lively-object-meta `meta` is the top-level function declaration `name` of its module source. */
function declaresFunction(recorder, meta, name) {
    return moduleDeclarations(recorder, meta?.moduleSource).functionIds.some(id => id.name === name && meta.start <= id.start && id.end <= meta.end);
}

/**
 * The name of the function expression `ast` of `func` when `func` is a top-level function declaration of the module
 * whose recorder `bindings` hold (see recordDebugClosure): in the module, that name is a variable of the module, which
 * holds what callers of the function hold. A function that its module writes as a function expression keeps its own
 * name, which names the function.
 */
function moduleOwnName(func, ast, bindings) {
    const name = ast.type === 'FunctionExpression' && ast.id?.name, recorder = bindings.__lvVarRecorder;
    if (name && recorder && !func[Symbol.for('lively-local-closure')] && Object.prototype.hasOwnProperty.call(recorder, name) &&
        declaresFunction(recorder, func[Symbol.for('lively-object-meta')], name)) return name;
}

export function asRewrittenClosure(func, varMapping, astRegistry) {
    const bindings = func[Symbol.for('lively-debug-bindings')];
    let ownName;
    if (bindings) {
        const ast = runtimeAst(func);
        addRecorderBindings(bindings, ast);
        ownName = moduleOwnName(func, ast, bindings);
        if (ownName && !Object.prototype.hasOwnProperty.call(bindings, ownName)) defineRecorderBindings(bindings, bindings.__lvVarRecorder, [ownName]);
        const supplied = varMapping || {};
        varMapping = Object.defineProperties({}, Object.getOwnPropertyDescriptors(bindings));
        Object.defineProperties(varMapping, Object.getOwnPropertyDescriptors(supplied));
        const cellKey = Symbol.for('lively-debug-binding-cells');
        const overrides = name => Object.prototype.hasOwnProperty.call(supplied, name) &&
            Object.getOwnPropertyDescriptor(supplied, name).get !== Object.getOwnPropertyDescriptor(bindings, name).get;
        if (Object.keys(bindings[cellKey]).some(overrides)) {
            const descriptors = Object.getOwnPropertyDescriptors(varMapping);
            descriptors[cellKey] = {value: Object.fromEntries(Object.entries(bindings[cellKey]).filter(([name]) => !overrides(name))), configurable: true};
            varMapping = Object.defineProperties({}, descriptors);
        }
    }
    var closure = new RewrittenClosure(func, varMapping);
    closure.moduleOwnName = ownName;
    closure.rewrite(astRegistry);
    return closure;
}

export function stackCaptureMode(func, varMapping, astRegistry) {
    var closure = asRewrittenClosure(func, varMapping, astRegistry),
        rewrittenFunc = closure.getRewrittenFunc();
    if (!rewrittenFunc) throw new Error('Cannot rewrite ' + func);
    return rewrittenFunc;
}

export function stackCaptureSource(func, varMapping, astRegistry) {
    return asRewrittenClosure(func, astRegistry).getRewrittenSource();
}

// fixme: remove the need to monkey path the lang object 
//lang.obj.extend(lang.fun, FunctionExtensions);
// Object.getOwnPropertyNames(FunctionExtensions).forEach(function(prop) {
//     Function.prototype[prop] = FunctionExtensions[prop];
// });

export class RewrittenClosure extends Closure {

  constructor(func, varMapping, source) {
      super(func, varMapping, source);
      this.ast = null;
  }

  setFuncSource(src) {
      try { return super.setFuncSource(src); } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return this.source = String(src);
      }
  }

  /** The rewritten function; `nativeBoundary` false keeps it without the boundary of native callers. */
  getRewrittenFunc(nativeBoundary = true) {
      const original = this.getFunc();
      originalFunctions.set(this.originalAst, original);
      frameFunctions.set(this.frameState, {ast: this.originalAst, func: original});
      var func = this.recreateFuncFromSource(this.getRewrittenSource());
      if (this.originalAst.type === 'ArrowFunctionExpression') {
          const factory = this.recreateFuncFromSource('function() { return (' + this.getRewrittenSource() + '); }');
          const receiver = Object.prototype.hasOwnProperty.call(original, '_lexicalThis') ? original._lexicalThis : this.varMapping.this;
          const args = original._lexicalArguments || this.varMapping.arguments;
          func = factory.apply(receiver, args || []);
          defineLexicalCaptures(func, lexicalCaptures(this.originalAst), receiver, args);
      }
      const prototype = original.prototype;
      if (prototype && func.prototype) func.prototype = prototype;
      return __createClosure('[runtime]', this.originalAst.registryId, this.frameState, func, undefined, nativeBoundary);
  }

  getRewrittenSource() {
      return this.ast && escodegen.generate(this.ast);
  }

  /**
   * The function of `funcSource` with the variables of the var mapping, as Closure creates it, compiled in the global
   * scope (see evaluateInGlobalScope): the names that the function neither declares nor receives are globals, as in
   * the module of the original function, rather than variables of lively.lang, which compiles the functions of other
   * closures.
   */
  recreateFuncFromSource(funcSource) {
      const bindings = {};
      for (const name of Object.keys(this.varMapping)) if (name !== 'this') bindings[name] = this.varMapping[name];
      if (this.firstParameter(funcSource) === '$super')
          funcSource = '(function superWrapperForClosure() { return (' + funcSource + ').apply(this, [$super.bind(this)].concat(Array.from(arguments))); })';
      let func;
      try { func = evaluateInGlobalScope(funcSource, bindings); } catch (error) {
          const message = 'Cannot create function ' + error + ' src: ' + funcSource;
          console.error(message);
          throw new Error(message);
      }
      this.addFuncProperties(func);
      this.originalFunc = func;
      return func;
  }

  getOriginalFunc() {
      return this.addClosureInformation(this.getFunc());
  }

  rewrite(astRegistry) {
      astRegistry ||= getCurrentASTRegistry();
      const source = this.originalFunc ? runtimeFunctionSource(this.originalFunc) : this.getFuncSource();
      const key = JSON.stringify([source, Object.keys(this.varMapping).sort(), this.moduleOwnName]);
      let cache = compiledSources.get(astRegistry);
      if (!cache) compiledSources.set(astRegistry, cache = new Map());
      let code = cache.get(key)?.deref();
      this.frameState = [{}, this.varMapping, Global];
      this.varMapping = Object.defineProperties({__livelyClosureFrameState: this.frameState}, Object.getOwnPropertyDescriptors(this.varMapping));
      if (!code) {
          const parsed = this.originalFunc ? runtimeAst(this.originalFunc) : parseFunction(source, {locations: true, addSource: true});
          const ast = removeToplevelRecorderRefs(structuredClone(parsed));
          // The own name of a top-level function is a variable of its module (see moduleOwnName), which the function
          // reads like the other module variables; the function keeps the name as its inferred name.
          if (this.moduleOwnName) Object.assign(ast, {id: null, inferredName: this.moduleOwnName});
          // Preserve Acorn's Node.__serialize__ protocol on cached syntax copies.
          withMozillaAstDo(ast, null, (next, node) => { Object.setPrototypeOf(node, Object.getPrototypeOf(parsed)); next(); });
          const rewritten = rewriteFunction(ast, astRegistry, '[runtime]', '__livelyClosureFrameState', Object.keys(this.frameState[1]));
          code = {original: ast, rewritten};
          // Live generated closures keep their entire compilation (including child AST slots).
          Object.defineProperty(ast, compilationKey, {value: code});
      }
      cacheCode(cache, key, new WeakRef(code));
      this.originalAst = code.original;
      return this.ast = code.rewritten;
  }

};

/**
 * The completion of a computation that ends with an exception that does not stop it (see exceptionStops in
 * interpreter.js): a debugger action answers it once the exception has left the frames of the computation, whose
 * finally blocks ran, and the caller of the computation receives the exception (see deliver in module-debugger.js).
 */
export class ThrowCompletion {
  constructor(error) { this.error = error; }
  get isThrowCompletion() { return true; }
}

/**
 * The completion of a computation whose result is a thenable, such as the promise that a function without `async`
 * returns: a debugger action answers it instead of the thenable, which its caller would take for the pending result of
 * the action, and the caller of the computation receives the thenable as it is (see deliver in module-debugger.js).
 */
export class ReturnCompletion {
  constructor(value) { this.value = value; }
  get isReturnCompletion() { return true; }
}

/** Whether `value` is a thenable, as a promise is. */
function isThenable(value) {
  try { return typeof value?.then === 'function'; } catch (error) { return false; }
}

/** The completion of a computation with the result `value` (see ReturnCompletion). */
function completion(value) { return isThenable(value) ? new ReturnCompletion(value) : value; }

/** A debugger action that cannot be applied to the suspended computation. */
export class DebuggerActionError extends Error {
  constructor(message) {
      super(message);
      // lively.classes lowers super() to a call that does not set the message on this.
      this.message = message;
      this.name = 'DebuggerActionError';
  }
}

/**
 * Wrap an interpreter unwind as a continuation that keeps the suspension callback; an exception that is no Error, which
 * does not stop the computation, continues in the caller of its frame (see throwToCaller).
 */
function continuationFromStepResult(result, previous) {
  const unwind = result?.isUnwindException ? result : result?.unwindException;
  if (!unwind) return result;
  const continuation = Continuation.fromUnwindException(unwind, true);
  continuation.onSuspend = previous?.onSuspend;
  return continuation;
}

/**
 * Supply the pending `await` result or captured closure bindings of a stopped
 * continuation and continue `action` on it. A rejected await stops as an exception that its frame does not catch and
 * that stops the computation (see exceptionStops).
 */
function settleAndContinue(result, action) {
  if (result?.reason === 'bindings') return result.settleBindings().then(action);
  if (result?.reason === 'await') return result.settleAwait().then(stopped =>
      stopped.reason === 'exception' ? stopped : action(stopped));
  return result;
}

/** Complete `frame` with `value` and continue in its caller. */
function returnFromFrame(continuation, frame, value, iteratorResult = false) {
  if (!continuation.frames().includes(frame)) throw new DebuggerActionError('Selected frame is no longer suspended.');
  value = frame.completeReturnValue(value);
  const parent = frame.getParentFrame();
  if (frame.generator && !iteratorResult) {
      frame.generator.state = 'done';
      value = {value, done: true};
  }
  if (!parent) return completion(value);
  parent.supplyCallResult(value);
  if (frame.generator) frame.setParentFrame(null);
  return new Continuation(parent);
}

/**
 * Continue an exception stop in the caller of the frame that threw when a catch clause of that caller,
 * or of one of its callers, receives the exception, or when the exception does not stop the computation (see
 * exceptionStops): the caller throws it at its call. Such an exception of a frame without caller completes the
 * computation (see ThrowCompletion).
 */
function throwToCaller(stopped) {
  const [frame, caller] = stopped?.reason === 'exception' ? stopped.frames() : [];
  if (!frame) return stopped;
  const stops = exceptionStops(stopped.exception, frame, stopped.computation);
  if (!caller) return stops ? stopped : new ThrowCompletion(stopped.exception);
  if (stops && !caller.catchesExceptionAt(caller.getPC())) return stopped;
  if (frame.generator) {
      frame.generator.state = 'done';
      frame.setParentFrame(null);
  }
  if (caller.pendingIterator || caller.pendingDelegate) {
      // An iterator request rejects at its consumer's loop or yield, as when resuming.
      caller.awaitRejection = stopped.exception;
      delete caller.pendingIterator;
      delete caller.pendingDelegate;
  } else caller.pendingThrow = {error: stopped.exception};
  const continuation = new Continuation(caller);
  continuation.onSuspend = stopped.onSuspend;
  return continuation;
}

/**
 * Deliver the completion of the generator `frame` through return() or throw() to its caller, as the
 * generator does: the caller receives the iterator result or throws the exception at its call.
 */
function completeGenerator(continuation, frame, completion) {
  if (completion.isGeneratorReturn) return returnFromFrame(continuation, frame, completion.value);
  frame.generator.state = 'done';
  const caller = frame.getParentFrame();
  frame.setParentFrame(null);
  if (!caller) throw completion.value;
  caller.pendingThrow = {error: completion.value};
  return new Continuation(caller);
}

/** Suspend the generator of `frame` at the yield that stopped it and continue in its caller with the iterator result. */
function yieldToCaller(continuation, frame, stopped) {
  frame.generator.state = 'yield';
  const caller = returnFromFrame(continuation, frame, {value: stopped.error.value, done: false}, true);
  frame.setParentFrame(null);
  return caller;
}

/** Report the exception `error` that a finally block of an abandoned computation throws (see abandonFrames). */
function reportAbandonError(error) { console.error('Lively debugger: a finally block of an abandoned computation threw', error); }

/** The outermost try statement of the function of `frame` whose finally block holds the position of the frame, if any. */
function finalizerAtPC(frame) {
  const pc = frame.getPC(), root = frame.getOriginalAst();
  let found;
  withMozillaAstDo(root.body, null, (next, node) => {
    if (found || node !== root && functionTypes.includes(node.type)) return;
    if (node.type === 'TryStatement' && node.finalizer && node.finalizer.start <= pc.start && pc.end <= node.finalizer.end) found = node;
    else next();
  });
  return found;
}

/** Whether the position of `frame` lies in a try statement with a finally block of its function. */
function hasPendingFinally(frame) {
  const pc = frame.getPC(), root = frame.getOriginalAst();
  let found = false;
  if (pc) withMozillaAstDo(root.body, null, (next, node) => {
    if (found || node !== root && functionTypes.includes(node.type)) return;
    if (node.type === 'TryStatement' && node.finalizer && node.start <= pc.start && pc.end <= node.end) found = true;
    else next();
  });
  return found;
}

/**
 * Run the pending finally blocks of `frames`, the frames of an abandoned computation from the innermost one, as a
 * FrameAbandon from their positions does, in a computation whose exceptions do not stop: an exception that a finally
 * block throws goes to `report`, and a stop in them runs past with one warning. The frames of an exception stop
 * (`failed`) leave the finally block that holds their position, as the exception does; another frame there completes
 * it first. Frames whose position lies in no try statement with a finally block do not run. Answers a promise while a
 * finally block awaits.
 */
function abandonFrames(frames, failed, report = reportAbandonError) {
  const abandon = new FrameAbandon(report), computation = newComputation(true);
  let warned = false;
  const runPast = result => {
    if (typeof result?.then === 'function') return result.then(runPast, report);
    if (result?.isThrowCompletion) return report(result.error);
    if (!result?.isContinuation) return;
    if (result.reason === 'exception') return report(result.exception);
    if (!['await', 'bindings'].includes(result.reason) && !warned) {
      warned = true;
      console.warn('Lively debugger: a finally block of an abandoned computation runs past its stop');
    }
    return runPast(result.resume());
  };
  const abandonFrame = (frame, index) => {
    if (!hasPendingFinally(frame)) return;
    // The frame runs on its own: its callers are abandoned after it.
    frame.setParentFrame(null);
    delete frame.resumeCaller;
    const finalizer = !failed && !frame.pendingAwait && finalizerAtPC(frame);
    if (finalizer) {
      frame.alreadyComputed['__finally_' + finalizer.astIndex] = {hasError: true, error: abandon};
      // The call of a caller to an abandoned callee completes without a value.
      if (index > 0) frame.supplyCallResult(undefined);
    } else frame.pendingThrow = {error: abandon};
    const interpreter = new Interpreter({captureErrors: true});
    let result;
    try { result = withComputation(computation, () => frame.generator ? frame.generator.resume(interpreter) : interpreter.runFromPC(frame)); }
    catch (error) {
      const unwind = error?.isUnwindException ? error : error?.unwindException;
      if (unwind && isControlSignal(unwind.error)) result = Continuation.fromUnwindException(unwind);
      else if (unwind) return report(unwind.release());
      else if (!error?.isGeneratorReturn) return report(error);
    }
    return runPast(result);
  };
  let pending;
  frames.forEach((frame, index) => {
    pending = typeof pending?.then === 'function' ? pending.then(() => abandonFrame(frame, index)) : abandonFrame(frame, index);
  });
  return typeof pending?.then === 'function' ? pending : undefined;
}

/** Step out of the frames above `frame`, then run `frame` to its next statement (or call). */
function step(continuation, action, frame) {
  while (frame && continuation.currentFrame !== frame) {
      if (!continuation.frames().includes(frame)) throw new DebuggerActionError('Selected frame is no longer suspended.');
      const previous = continuation.currentFrame;
      const result = continuation.stepOut();
      if (!result?.isContinuation || result.currentFrame === previous) return result;
      continuation = result;
  }
  const current = continuation.currentFrame, interpreter = new Interpreter({captureErrors: true});
  let result;
  try {
      result = action === 'stepInto'
          ? interpreter.stepToNextCallOrStatement(current)
          : interpreter.stepToNextStatement(current);
  } catch (error) {
      if (current.generator && (error?.isGeneratorReturn || error?.isGeneratorThrow)) return completeGenerator(continuation, current, error);
      throw error;
  }
  const next = continuationFromStepResult(result, continuation);
  if (next?.reason === 'yield' && current.generator) return yieldToCaller(continuation, current, next);
  if (!next?.isContinuation) return returnFromFrame(continuation, current, next);
  // The step continues after a settled await in the computation of the continuation.
  return throwToCaller(settleAndContinue(next, stopped => stopped[action]()));
}

const managedPropertyAccessorSym = Symbol.for('lively-managed-property-accessor');
const managedPropertyOriginalSym = Symbol.for('lively-managed-property-original');

/** Whether `a` and `b` are lively-object-meta records of the same source slice in the same module source. */
function sameSourceMeta(a, b) {
  return !!a && !!b && (a === b || typeof a.moduleSource === 'string' && a.moduleSource === b.moduleSource && a.start === b.start && a.end === b.end);
}

/**
 * The saved method that implements the frame's function on its receiver, or undefined when the receiver has
 * none besides the frame's own function or a function of the same definition (the same lively-object-meta), such as
 * the wrapper that intercepts the method of a debugged module. For a managed-property accessor of lively.classes
 * (`get ()` or `set (v)` in `static get properties ()`), the lookup reads the current accessor of that property on the
 * declaring class's prototype (unwrapping any numeric-constraint wrapper, and ignoring auto-generated default accessors).
 * Otherwise the lookup starts at the holder of the frame's method (see methodHolderOfFrame). The method of a
 * constructor frame is the initializer (`lively-instance-initialize`) of the prototype, under which the class system
 * (lively.classes) installs the constructor method of a class: the `constructor` of the prototype is the class itself.
 * The method of a getter or setter frame, whose AST records `accessorKind` and `accessorKey`, is the getter or setter
 * of that property. A frame without a receiver, or with the global object as receiver, runs a function rather than a
 * method. Rewritten, interpreted and restored functions are code that the debugger runs, not saved source.
 */
function savedMethodForFrame(frame) {
  const original = frame.func.originalFunction || frame.func.asFunction();
  const meta = original?.[Symbol.for('lively-object-meta')];
  const managed = frame.func.managedAccessor?.();
  if (managed) {
      const {owner, key, kind} = managed;
      const descriptor = owner?.prototype && Object.getOwnPropertyDescriptor(owner.prototype, key);
      const installed = descriptor?.[kind];
      const method = installed?.[managedPropertyOriginalSym] || installed;
      if (!method || method._wasGenerated && !method[managedPropertyAccessorSym]) return;
      const unchanged = method === original || sameSourceMeta(meta, method[Symbol.for('lively-object-meta')]);
      return typeof method === 'function' && !unchanged && !isDebuggerCode(method) ? method : undefined;
  }
  const ast = frame.func.getAst?.();
  const kind = ast?.accessorKind || 'value';
  const name = frame.constructorInvocation ? Symbol.for('lively-instance-initialize')
    : ast?.accessorKey !== undefined ? ast.accessorKey : original && (original.methodName || original.displayName || original.name);
  let owner = methodHolderOfFrame(frame);
  while (owner && name) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name);
      if (descriptor) {
          const method = descriptor[kind];
          const unchanged = method === original || sameSourceMeta(meta, method?.[Symbol.for('lively-object-meta')]);
          return typeof method === 'function' && !unchanged && !isDebuggerCode(method) ? method : undefined;
      }
      owner = Object.getPrototypeOf(owner);
  }
}

/**
 * The class that defines the method of `frame`, or undefined: lively.modules binds it as `__lively_class__` in the
 * scope that the method is created in (see debugClassChanges), which a restored frame keeps.
 */
function classOfFrame(frame) {
  const scope = frame.func.outerScope()?.getMapping();
  const declaring = scope && Object.prototype.hasOwnProperty.call(scope, '__lively_class__') && scope.__lively_class__;
  return typeof declaring === 'function' ? declaring : undefined;
}

/**
 * The object at which savedMethodForFrame looks up the method of `frame`: for a method of a class (see classOfFrame),
 * the class (for a static method) or its prototype, otherwise the receiver. The holder is found on the receiver's
 * prototype chain, behind an own property of the receiver and behind the overrides of subclasses, whose calls reach
 * the method through super. For a receiver whose chain holds neither the class nor its prototype, such as an instance
 * whose class has a mixin that a module evaluation created anew, it is the class for a class receiver and the
 * prototype otherwise.
 */
function methodHolderOfFrame(frame) {
  const receiver = frame.thisObj === Global ? undefined : frame.thisObj, declaring = classOfFrame(frame);
  if (!declaring || receiver == null) return receiver;
  for (let owner = receiver; owner; owner = Object.getPrototypeOf(owner)) {
      if (owner === declaring || owner === declaring.prototype) return owner;
  }
  return typeof receiver === 'function' ? declaring : declaring.prototype;
}

/** The module recorder that the scope `scope` or one around it binds, or undefined. */
function recorderOfScope(scope) {
  for (; scope; scope = scope.getParentScope()) {
    const recorder = scope.getMapping().__lvVarRecorder;
    if (recorder) return recorder;
  }
}

/**
 * Whether the module `recorder` holds a newer definition of the function of `frame` than the one it runs, a closure or
 * another function that the recorder does not hold by its name: the module was evaluated again since the function was
 * created, and no function or class that it defined then contains the source of the function as the frame runs it.
 */
function evaluatedAgainWithout(frame, recorder) {
  const {moduleSource, start, end} = frame.func.runtimeObjectMeta || {}, path = frame.func.runtimeModuleMeta?.pathInPackage;
  if (!recorder || typeof moduleSource !== 'string' || !path) return false;
  const source = moduleSource.slice(start, end), definitions = Object.values(recorder).flatMap(value => {
    const meta = typeof value === 'function' && value[Symbol.for('lively-module-meta')]?.pathInPackage === path && value[Symbol.for('lively-object-meta')];
    return typeof meta?.moduleSource === 'string' ? [meta] : [];
  });
  const encloses = meta => meta.moduleSource === moduleSource ? meta.start <= start && end <= meta.end : meta.moduleSource.slice(meta.start, meta.end).includes(source);
  return definitions.some(meta => meta.moduleSource !== moduleSource) && !definitions.some(encloses);
}

/**
 * The saved function that implements the function of `frame`, or undefined when it has not changed: the saved method
 * of its class or receiver (see savedMethodForFrame) or, for a top-level function of a module, the function that the module
 * recorder holds under its name. The debugger finds no saved function for another function, such as a closure: when
 * the module was evaluated again without the function as the frame runs it (see evaluatedAgainWithout), Apply Saved
 * Method and Restart Frame throw a DebuggerActionError instead of continuing in the function as the frame runs it.
 */
function savedFunctionForFrame(frame) {
  const method = savedMethodForFrame(frame);
  if (method) return method;
  const managed = frame.func.managedAccessor?.();
  const original = frame.func.originalFunction || frame.func.asFunction(), name = frame.func.name();
  const meta = Symbol.for('lively-object-meta'), outer = frame.func.outerScope(), recorder = outer?.getMapping().__lvVarRecorder;
  // A top-level function of a module is no local closure, and its scope is that of the module variables.
  if (!managed && !classOfFrame(frame) && recorder && name && original && !original[Symbol.for('lively-local-closure')] && Object.prototype.hasOwnProperty.call(recorder, name)) {
    const current = recorder[name];
    if (current === original || typeof current === 'function' && sameSourceMeta(current[meta], original[meta])) return;
    if (typeof current === 'function' && !isDebuggerCode(current)) return current;
  }
  if (evaluatedAgainWithout(frame, recorderOfScope(outer))) {
    throw new DebuggerActionError(managed
      ? 'The debugger cannot find the saved source of the selected frame, which runs the ' +
        (managed.kind === 'get' ? 'getter' : 'setter') + ' of the managed property ' + managed.key +
        ': restart the frame that reads or assigns the property.'
      : 'The debugger cannot find the saved source of the selected frame, which runs a closure or a function' +
        ' that its module does not hold by its name: restart the frame of the method or the top-level function that created it.');
  }
}

/**
 * The function of the saved method `method` with the syntax `ast` in the scope of the function of `frame`, where the
 * module variables that `ast` uses are bound (see addRecorderBindings), also those that the replaced function did not use.
 */
function savedMethodFunction(frame, ast, method) {
  const scope = frame.func.outerScope();
  for (let outer = scope; outer; outer = outer.getParentScope()) {
      if (outer.getMapping().__lvVarRecorder) { addRecorderBindings(outer.getMapping(), ast); break; }
  }
  return new AcornFunction(ast, scope, method);
}

/** Whether `func` is a rewritten, interpreted or restored function. */
function isDebuggerCode(func) {
  return Object.prototype.hasOwnProperty.call(func, '_cachedAst') || func.isInterpretableFunction === true || 'interpretedFunction' in func;
}

/** Map each node of `root` to its structural path, e.g. `body/body/0`. */
function astPaths(root) {
  const nodes = new Map();
  withMozillaAstDo(root, null, (next, node, state, path) => { nodes.set(path.join('/'), node); next(); });
  return nodes;
}

const functionTypes = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'];

/** The let, const and function declarations that the block or switch `node` of the function `root` binds when it is entered. */
function blockBindings(node, root) {
  const statements = node?.type === 'SwitchStatement' ? node.cases.flatMap(switchCase => switchCase.consequent)
    : node?.type === 'BlockStatement' && node !== root.body ? node.body : [];
  return JSON.stringify([lexicalDeclarations(statements),
    statements.filter(statement => statement.type === 'FunctionDeclaration').map(statement => escodegen.generate(statement))]);
}

/**
 * A suspended computation: the interpreter frame stack captured by an unwind.
 * The debugger actions return a Continuation that is still suspended, the
 * completion value (for a frame without caller this is the frame's result),
 * a ThrowCompletion or a ReturnCompletion, or a Promise of these. `frame`
 * defaults to the current frame.
 */
export class Continuation {

  get __dont_serialize__() { return ['error', 'onSuspend']; }

  __additionally_serialize__(snapshot, ref, pool, addFn) {
      if (this.currentFrame.pendingAwait) addFn('reason', 'await');
      else addFn('error', this.error);
  }

  /** A restored continuation is suspended: the debugger that restores it holds it. */
  __after_deserialize__() { this.suspend(); }

  get isContinuation() { return true }

  /** `computation` is the captured computation that the continuation continues (see newComputation). */
  constructor(frame, computation = currentComputation()) {
      this.currentFrame = frame; // the frame in which the the unwind was triggered
      this.computation = computation;
  }

  copy() {
      return new this.constructor(this.currentFrame.copy(), this.computation);
  }

  /** Mark the computation suspended in a debugger that holds the continuation, and return the continuation. */
  suspend() {
      suspendComputation(this.computation ||= newComputation());
      return this;
  }

  /** Settle the computation of the continuation, as when its debugger closes and abandons it: no debugger holds it. */
  settle() { suspendComputation(this.computation, false); }

  /**
   * Abandon the computation, as closing its debugger does: the pending finally blocks of its frames run, innermost
   * first, without stopping, and `report` receives the exceptions that they throw (see abandonFrames); then the
   * computation settles. Answers a promise while a finally block awaits.
   */
  abandon(report) {
      const abandoned = abandonFrames(this.frames(), this.reason === 'exception', report);
      if (!abandoned) return this.settle();
      return abandoned.then(() => this.settle());
  }

  frames() {
      var frame = this.currentFrame, result = [];
      do { result.push(frame); } while (frame = frame.getParentFrame());
      return result;
  }

  /**
   * Continue the computation. Without `wait`, a computation that stops at a pending await or at a call that waits for
   * the desktop scope reader answers the continuation stopped there instead of the promise of its completion.
   */
  resume({wait = true} = {}) {
      if (this.reason === 'bindings' || this.reason === 'await')
          return wait ? settleAndContinue(this, continuation => continuation.resume()) : this;
      // FIXME: outer context usually does not have original AST
      // attaching the program node would possibly be right (otherwise the pc's context is missing)
      if (!this.currentFrame.getOriginalAst())
          throw new Error('Cannot resume because frame has no AST!');
      if (!this.currentFrame.getPC())
          throw new Error('Cannot resume because frame has no pc!');

      var interpreter = new Interpreter({captureErrors: true}), frames = this.frames(), computation = this.computation;

      // Go through all frames on the stack, beginning with the top most, and resume each of them.
      // A resumed frame is disconnected from its caller, which its try statements still consult.
      frames.forEach((frame, i) => { frame.resumeCaller = frames[i + 1]; });
      try {
        var result = frames.reduce(function(result, frame) {
          if (result.error) {
              // A frame continues with an exception that a catch clause of it or of a caller receives, or that does
              // not stop the computation: its finally blocks run (see exceptionStops).
              const unwind = result.error, iteratorRequest = frame.pendingIterator || frame.pendingDelegate;
              if (isControlSignal(unwind.error) || !iteratorRequest && !frame.catchesExceptionAt(frame.getPC()) &&
                  exceptionStops(unwind.error, unwind.top, computation)) {
                  unwind.shiftFrame(frame);
                  return result;
              }
              if (unwind.top?.generator) unwind.top.generator.state = 'done';
              if (iteratorRequest) {
                  // A resumed iterator request rejects at its consumer's loop/yield.
                  frame.awaitRejection = unwind.release();
                  delete frame.pendingIterator;
                  delete frame.pendingDelegate;
              } else {
                  // The caller throws the exception at its call.
                  __closeIteratorsAfterCatch(unwind);
                  frame.pendingThrow = {error: unwind.release()};
              }
          }

          // disconnect frames to ensure correct reconnection later
          frame.parentFrame = null;

          if (result.hasOwnProperty('val'))
              frame.supplyCallResult(result.val);

          try {
              return { val: frame.generator ? frame.generator.resume(interpreter) : interpreter.runFromPC(frame, result.val) };
          } catch (ex) {
              if (ex?.unwindException) ex = ex.unwindException;
              if (!ex?.isUnwindException)
                  throw ex;
              return { error: ex };
          }
        }, {});
      } finally { frames.forEach(frame => { delete frame.resumeCaller; }); }

      if (result.error) {
          const unwind = result.error.recreateFrames();
          if (!isControlSignal(unwind.error) && !exceptionStops(unwind.error, unwind.top, computation)) {
              __closeIteratorsAfterCatch(unwind);
              return new ThrowCompletion(unwind.release());
          }
          const continuation = Continuation.fromUnwindException(unwind);
          continuation.onSuspend = this.onSuspend;
          return wait ? settleAndContinue(continuation, continuation => continuation.resume()) : continuation;
      }
      else
          return completion(result.val);
  }

  stepOver({frame} = {}) { return step(this, 'stepOver', frame || this.currentFrame); }

  stepInto({frame} = {}) { return step(this, 'stepInto', frame || this.currentFrame); }

  /** Run `frame` to completion and stop in its caller with the call result supplied. */
  stepOut({frame} = {}) {
      if (frame && frame !== this.currentFrame) {
          const stopped = this.stepOver({frame});
          return stopped?.isContinuation ? stopped.stepOut() : stopped;
      }
      const current = this.currentFrame, parent = current.getParentFrame();
      let result;
      try {
          const interpreter = new Interpreter({captureErrors: true});
          result = current.generator ? current.generator.resume(interpreter) : interpreter.runFromPC(current);
      } catch (error) {
          result = continuationFromStepResult(error, this);
          if (!result?.isContinuation) {
              // The generator completed through throw(): its caller receives the exception.
              if (!current.generator || !parent) throw error;
              parent.pendingThrow = {error};
              return new Continuation(parent);
          }
      }
      result = continuationFromStepResult(result, this);
      if (result?.reason === 'await') return settleAndContinue(result, stopped => stopped.stepOut());
      if (result?.isContinuation || !parent) return throwToCaller(completion(result));
      if (parent.getPC()?.astIndex !== undefined) parent.supplyCallResult(result);
      return new Continuation(parent);
  }

  /**
   * Run the current frame until it reaches a statement on source `line` of its function. A generator
   * frame that yields first stops in its caller, like a step.
   */
  runToLine(line, {frame} = {}) {
      if (frame && frame !== this.currentFrame) throw new DebuggerActionError('Select the active frame to run to a source line.');
      frame = this.currentFrame;
      const interpreter = new Interpreter({captureErrors: true});
      const targets = new Set(), root = frame.getOriginalAst();
      withMozillaAstDo(root, null, (next, node) => {
          if (node !== root && functionTypes.includes(node.type)) return;
          if (node.loc && node.loc.start.line === line && interpreter.statements.includes(node.type)) targets.add(node);
          next();
      });
      if (!targets.size) throw new DebuggerActionError('No executable statement on this line.');
      interpreter.shouldHaltAtNextStatement = node => targets.has(node);
      try { return returnFromFrame(this, frame, interpreter.runFromPC(frame)); }
      catch (error) {
          if (frame.generator && (error?.isGeneratorReturn || error?.isGeneratorThrow)) return completeGenerator(this, frame, error);
          const result = continuationFromStepResult(error, this);
          if (!result?.isContinuation) throw error;
          if (result.reason === 'yield' && frame.generator) return yieldToCaller(this, frame, result);
          return throwToCaller(settleAndContinue(result, stopped => stopped.runToLine(line)));
      }
  }

  /**
   * Return `value` from `frame` at its position, as a `return` there does: the finally blocks around the position run,
   * and one that ends with its own return, break, continue or exception replaces the return. The frames above `frame`
   * are abandoned first (see abandonFrames). The caller of `frame` stops with the value supplied.
   */
  returnFrom(value, {frame} = {}) {
      frame = frame || this.currentFrame;
      const frames = this.frames(), index = frames.indexOf(frame);
      if (index < 0) throw new DebuggerActionError('Selected frame is no longer suspended.');
      const returning = () => {
          frame.pendingThrow = {error: new GeneratorReturn(value)};
          const continuation = new Continuation(frame, this.computation);
          continuation.onSuspend = this.onSuspend;
          return continuation.stepOut();
      };
      const abandoned = index > 0 && abandonFrames(frames.slice(0, index), this.reason === 'exception');
      return abandoned ? abandoned.then(returning) : returning();
  }

  /** Restart `frame` at its first statement, using the saved function of the frame if it changed (see savedFunctionForFrame). */
  restartFrame({frame} = {}) {
      frame = frame || this.currentFrame;
      const current = savedFunctionForFrame(frame);
      if (current) frame.func = savedMethodFunction(frame, asRewrittenClosure(current).originalAst, current);
      frame.reset();
      return continuationFromStepResult(new Interpreter({captureErrors: true}).stepToNextStatement(frame));
  }

  /**
   * Continue `frame` in its saved function (see savedFunctionForFrame) at the corresponding pc.
   * The code executed so far, the arguments and every computed expression must be unchanged.
   */
  applySavedMethod({frame} = {}) {
      frame = frame || this.currentFrame;
      if (!this.frames().includes(frame)) throw new DebuggerActionError('Selected frame is no longer suspended.');
      const current = savedFunctionForFrame(frame);
      if (!current) return this;
      const oldAst = frame.getOriginalAst(), newAst = asRewrittenClosure(current).originalAst;
      const oldNodes = astPaths(oldAst), newNodes = astPaths(newAst);
      const pathOf = target => [...oldNodes].find(([, node]) => node === target)[0];
      const pc = newNodes.get(pathOf(frame.getPC()));
      const statement = frame.pcStatement || frame.getPC();
      const newStatement = newNodes.get(pathOf(statement));
      const prefixUnchanged = [...oldNodes].every(([path, node]) => {
          if (node.start < oldAst.body.start || node.end > statement.start) return true;
          const replacement = newNodes.get(path);
          return replacement && node.type === replacement.type && escodegen.generate(node) === escodegen.generate(replacement);
      });
      // The blocks around the pc bound their let, const and function declarations when they were entered.
      const pcPath = pathOf(frame.getPC()).split('/');
      const bindingsUnchanged = pcPath.every((_, length) => {
          const path = pcPath.slice(0, length).join('/');
          return blockBindings(oldNodes.get(path), oldAst) === blockBindings(newNodes.get(path), newAst);
      });
      if (!pc || !newStatement || !prefixUnchanged ||
          oldAst.params.map(p => escodegen.generate(p)).join() !== newAst.params.map(p => escodegen.generate(p)).join()) {
          throw new DebuggerActionError('Executed code or arguments changed. Restart Frame to apply this edit.');
      }
      if (!bindingsUnchanged) throw new DebuggerActionError('The let, const or function declarations of a block around the' +
          ' current statement changed; the block declared them when it was entered. Restart Frame to apply this edit.');
      const computed = {}, indices = new Map();
      for (const [path, oldNode] of oldNodes) {
          const newNode = newNodes.get(path);
          if (!newNode) continue;
          indices.set(oldNode.astIndex, newNode.astIndex);
          if (!frame.isAlreadyComputed(oldNode)) continue;
          if (oldNode.type !== newNode.type || escodegen.generate(oldNode) !== escodegen.generate(newNode)) {
              throw new DebuggerActionError('A computed expression changed. Restart Frame to apply this edit.');
          }
          computed[newNode.astIndex] = frame.alreadyComputed[oldNode.astIndex];
      }
      const remapKey = key => key.replace(/^(__forOf_|__forInKeys_|__delegate_|__yieldValue_|__finally_|__setterResult_|__copy_|__assignObject_|__assignKey_)(\d+)$/, (key, prefix, index) =>
          indices.has(Number(index)) ? prefix + indices.get(Number(index)) : key);
      for (const [key, value] of Object.entries(frame.alreadyComputed)) {
          if (!/^\d+$/.test(key)) computed[remapKey(key)] = value;
      }
      if (frame.pendingAwait) {
          frame.pendingAwait.astIndex = indices.get(frame.pendingAwait.astIndex);
          for (const key of ['iteratorKey', 'delegateKey', 'valueKey']) {
              if (frame.pendingAwait[key]) frame.pendingAwait[key] = remapKey(frame.pendingAwait[key]);
          }
      }
      for (const pending of [frame.pendingIterator, frame.pendingDelegate]) {
          if (pending) pending.key = remapKey(pending.key);
      }
      let functionScope = frame.getFunctionScope();
      // The parameters of a function whose parameters create closures have a scope around the scope of its body.
      if (functionScope.isBodyScope) functionScope = functionScope.getParentScope();
      frame.func = savedMethodFunction(frame, newAst, current);
      functionScope.setParentScope(frame.func.lexicalScope);
      frame.alreadyComputed = computed;
      frame.setPC(pc);
      for (let scope = frame.getScope(); scope; scope = scope.getParentScope()) {
          if (scope.lexicalNodeIndex !== undefined && indices.has(scope.lexicalNodeIndex)) scope.lexicalNodeIndex = indices.get(scope.lexicalNodeIndex);
      }
      return this;
  }

  async settleAwait() {
      const frame = this.currentFrame;
      if (!this.error?.promise) throw new Error('The saved await needs a result. Supply it in the debugger before proceeding.');
      if (this.onSuspend) this.onSuspend(this);
      try {
          const value = await this.error.promise;
          this.supplyAwaitResult(value);
      } catch (error) {
          const exception = error;
          this.reason = 'exception';
          this.error = this.exception = frame.exception = frame.awaitRejection = exception;
          delete frame.pendingAwait;
          if (frame.canCatchAt(frame.getPC()) || !exceptionStops(exception, frame, this.computation)) {
              this.reason = 'debugger';
              this.exception = frame.exception = undefined;
          }
      }
      return this;
  }

  supplyAwaitResult(value) {
      const frame = this.currentFrame;
      if (!frame.pendingAwait) throw new Error('No pending await in this frame');
      const pending = frame.pendingAwait;
      if (pending.iteratorKey) frame.alreadyComputed[pending.iteratorKey].acceptResult(pending.operation, value);
      else if (pending.valueKey) frame.alreadyComputed[pending.valueKey] = value;
      else if (pending.delegateKey) {
          const iterator = frame.alreadyComputed[pending.delegateKey];
          iterator.hasResult = true;
          iterator.result = value;
      } else frame.alreadyComputed[pending.astIndex] = value;
      delete frame.pendingAwait;
      this.reason = 'debugger';
      this.error = undefined;
      return this;
  }

  async settleBindings() {
      const prepared = await prepareCapturedFunction(this.error.func, this.error.names);
      const pending = this.currentFrame.pendingCall;
      if (pending.fn === this.error.func) pending.fn = prepared;
      else pending.recv = prepared; // Function.prototype.call/apply
      this.reason = 'debugger';
      this.error = undefined;
      return this;
  }

  /** The continuation of the unwind `e`, which throws an exception that is no Error unless `anyException` is set. */
  static fromUnwindException(e, anyException = false) {
      if (!e.isUnwindException) console.error("No unwind exception?");
      e.recreateFrames();
      var frame = Interpreter.stripInterpreterFrames(e.top),
          continuation = new this(frame, e.computation || currentComputation() || newComputation());
      continuation.error = e.error;
      e.release();
      const control = isControlSignal(e.error);
      if (!control && !anyException && !(e.error instanceof Error)) throw e.error;
      continuation.reason = control ? e.error.reason || 'debugger' : 'exception';
      continuation.exception = control ? undefined : e.error;
      frame.exception = continuation.exception;
      return continuation;
  }

}

// A saved continuation leaves out the values that a snapshot cannot hold or restore (see lively-serialize-leniently).
Object.defineProperty(Continuation.prototype, Symbol.for('lively-serialize-leniently'), {value: true});

/** `result` of an action of a continuation of `computation`; a completion settles the computation. */
function settleOnCompletion(computation, result) {
  if (result instanceof Promise) return result.then(value => settleOnCompletion(computation, value));
  if (!result?.isContinuation) suspendComputation(computation, false);
  return result;
}

// The actions of a continuation run in its computation, which settles when an action completes it. An evaluation
// over the Continuation class of a revived module (see arrayHelpers) keeps its actions.
const computationActions = debuggerState.computationActions ||= new WeakSet();
for (const action of ['resume', 'stepOver', 'stepInto', 'stepOut', 'runToLine', 'returnFrom', 'restartFrame', 'applySavedMethod']) {
  const perform = Continuation.prototype[action];
  if (computationActions.has(perform)) continue;
  Continuation.prototype[action] = function (...args) {
      const {computation} = this;
      return settleOnCompletion(computation, withComputation(computation, () => perform.apply(this, args)));
  };
  computationActions.add(Continuation.prototype[action]);
}
