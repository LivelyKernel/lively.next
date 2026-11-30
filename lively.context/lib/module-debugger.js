import { stackCaptureMode, interceptionRunsNatively, enableDebugSupport, disableDebugSupport, debugSupportEnabled, Continuation, setNativeBoundaryRuntime, callAtNativeBoundary, resumePast } from './stackReification.js';
import { getCurrentASTRegistry } from './rewriter.js';
import { withDebugModule, markInstrumented, nativeCaller, withNativeCaller, nativeCallerCannotWait, nativeFrameClosure, callOf, continueCall, writtenToString, adoptConstructor, withComputation, newComputation, computationNumber, lastComputationNumber, withoutAssignments } from './exception.js';

const constructorKey = Symbol.for('lively-debug-constructor'), superclassKey = Symbol.for('lively-instance-superclass'),
  initializerKey = Symbol.for('lively-instance-initialize');

/**
 * Whether `func` is the constructor method of the class that runs as native caller. The class system (lively.classes)
 * constructs an instance with the constructor function of its class, which initializes the instance's fields and then
 * calls the class's constructor method, the initializer of the class's prototype. When instrumented code constructs
 * the instance, that constructor function is the native caller.
 */
function initializesNativeCaller(func) {
  const caller = nativeCaller();
  return !!func[constructorKey] && !!caller && Object.prototype.hasOwnProperty.call(caller, superclassKey) &&
    caller.prototype?.[initializerKey] === func;
}

// A native caller is the boundary of a captured computation: outside a computation, or inside one
// when the caller is an uninstrumented function that instrumented code called or that an operation
// of instrumented code runs, such as a setter (see callOf). If it suspends, return a promise so
// awaiters receive the eventual result, not a continuation.
export function installModuleDebugger (System, { open } = {}) {
  const env = System.get('@lively-env');
  if (env.moduleDebugger) {
    if (open) env.moduleDebugger.open = open;
    return env.moduleDebugger;
  }
  let preparing = false;
  // The stops whose debugger windows are open or opening, until their computations settle (see deliver): the node of
  // each stop, its debugger statement or the expression that threw, the node of the function whose call started its
  // computation, the number of the computation created last when its window opened (see newComputation), whether the
  // window shows, and when a computation last ran past the stop with a message (see runPastOpenStop).
  const openStops = [];
  const stopOf = continuation => {
    const frames = continuation.frames();
    return {node: continuation.currentFrame.getPC(), entry: frames[frames.length - 1].func.node, since: lastComputationNumber()};
  };
  // The open stop that the stopped `continuation` runs past: one with its node and function whose window opened
  // before the computation of the continuation started (see deliver).
  const openStopFor = continuation => {
    const {node, entry} = stopOf(continuation), created = computationNumber(continuation.computation);
    return openStops.find(stop => stop.node === node && stop.entry === entry && created > stop.since);
  };
  // The stopped `continuation` runs past the open stop `stop`; a message tells it, at most once in five seconds per stop.
  const runPastOpenStop = (stop, continuation) => {
    const now = Date.now();
    if (now - stop.noticed < 5000) return;
    stop.noticed = now;
    runtime.notify(`Lively debugger: ${continuation.currentFrame.func.name() || '<anonymous>'} runs past its stop: the ` +
      `debugger window of that stop is ${stop.shown ? 'open' : 'opening'}`);
  };
  // The computation of the stopped `continuation` continues as without the debugger.
  const continueWithoutStopping = continuation => {
    // The exceptions of a computation that passes them on do not stop it (see exceptionStops).
    continuation.computation.passOn = true;
    // The exception of an exception stop leaves the frame that threw it from its pc, the pending node around the
    // throw, as without the debugger, rather than its expression running again; a rejection that the frame resumes
    // with throws at its await already. A frame whose pc completed before an operation without a pending node threw
    // (see createAndShiftFrame) resumes after the pc, where the operation throws again.
    const frame = continuation.currentFrame, pc = frame.getPC();
    if (continuation.reason === 'exception' && !Object.prototype.hasOwnProperty.call(frame, 'pendingThrow') &&
        !Object.prototype.hasOwnProperty.call(frame, 'awaitRejection') && !(pc && frame.isAlreadyComputed(pc)))
      frame.pendingThrow = {error: continuation.exception};
  };
  const runtime = env.moduleDebugger = System['__lively.modules__moduleDebugger'] = {
    open: open || (async (continuation, callbacks) => {
      const debuggerModule = 'lively.ide/js/debugger/ui.cp.js';
      const { openForContinuation } = await System.import(debuggerModule);
      return openForContinuation(continuation, System.global.$world, callbacks);
    }),
    /** Show `message` as a status message of the world, or without a world in the console. */
    notify (message) {
      const world = System.global.$world;
      try {
        if (typeof world?.setStatusMessage === 'function') { world.setStatusMessage(message); return; }
      } catch (error) { /* A world that cannot show the message leaves it to the console. */ }
      console.warn(message);
    },
    /**
     * The result of a captured computation for its caller: a completion as it is, or the promise of the result of the
     * debugger that a stop opens. A debugger statement stops automatically. An exception opens the debugger only for a
     * computation that runs through an explicitly enabled module and that a caller outside debugged code started;
     * for a caller in debugged code (`passOn`), the exception reaches the caller as it is (see capture). So does an
     * exception that ends the computation after a debugger action (see ThrowCompletion): the promise rejects with it.
     * A thenable that the computation returns (see ReturnCompletion) settles the promise as it settles.
     * When the debugger cannot open, the computation continues as without the debugger: it runs past its stops, and
     * its exceptions, also the one it stopped at, reach the caller after the finally blocks around them ran.
     * While the debugger window of a stop is open or opening, a call of the function whose call started its
     * computation that starts a computation after the window opened and reaches the same stop runs past it as without
     * the debugger, with a message (see notify), unless debugged code makes the call directly (`direct`), as it calls
     * an async function: the caller that calls the function again, such as a renderer, a timer or a loop of native
     * code, receives the result of the call rather than another debugger. A call whose computation started before,
     * such as a hook that calls itself again through a property setter before its own stop, stops there.
     */
    deliver (result, passOn = false, direct = false) {
      for (let open, count = 0; ;) {
        if (result?.isThrowCompletion) throw result.error;
        if (result?.isReturnCompletion) return result.value;
        if (!result?.isContinuation) return result;
        if (result.reason === 'exception' && (passOn || !(result.exception instanceof Error) || !result.frames().some(frame => frame.getScope().debugModule()?.explicitDebugging))) throw result.exception;
        if (direct || !(open = openStopFor(result))) break;
        runPastOpenStop(open, result);
        if (result.reason === 'exception') continueWithoutStopping(result);
        result = resumePast(result, count++);
        if (typeof result?.then === 'function') return result.then(next => runtime.deliver(next, passOn));
      }
      const stop = stopOf(result);
      openStops.push(stop);
      let complete, fail;
      const promise = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
      // The debugger holds the computation until it completes or the debugger abandons it.
      const release = () => {
        if (openStops.includes(stop)) openStops.splice(openStops.indexOf(stop), 1);
        result.settle();
      };
      const settle = value => {
        release();
        if (value?.isThrowCompletion) fail(value.error); else complete(value?.isReturnCompletion ? value.value : value);
      };
      const runPast = completion => {
        for (let count = 0; typeof completion?.then !== 'function' && completion?.isContinuation;) completion = resumePast(completion, count++);
        return typeof completion?.then === 'function' ? completion.then(runPast) : completion;
      };
      const runOn = error => {
        console.warn('Lively debugger: the debugger cannot open, so the computation runs on without stopping:', error);
        continueWithoutStopping(result);
        new Promise(resolve => resolve(runPast(result))).then(settle, error => { release(); fail(error); });
      };
      new Promise(resolve => resolve(runtime.open(result.suspend(), { onComplete: settle, onCancel: () => settle(undefined) })))
        .then(() => { stop.shown = true; }, runOn);
      return promise;
    },
    /** The result for the caller of a computation that unwound with `error` (see deliver). */
    capture (error, passOn = false, direct = false) {
      const unwind = error && (error.isUnwindException ? error : error.unwindException);
      if (!unwind) throw error;
      const continuation = Continuation.fromUnwindException(unwind);
      return ['await', 'bindings'].includes(continuation.reason)
        ? continuation.resume().then(result => runtime.deliver(result, passOn, direct)) : runtime.deliver(continuation, passOn, direct);
    },
    wrapFunction (func, module) {
      if (func[Symbol.for('lively-debug-interception')]) return func;
      let rewritten, registry, native = false;
      const prepare = () => {
        const currentRegistry = getCurrentASTRegistry();
        if (native || rewritten && registry === currentRegistry) return rewritten;
        preparing = true;
        try {
          // The compiler is a native caller: it runs the native Array methods also inside a computation.
          if (func.isInterpretableFunction || func.livelyDebuggingEnabled) rewritten = func;
          // A native closure that rewritten code created needs no compilation.
          else if (nativeFrameClosure(func) || withNativeCaller(prepare, () => interceptionRunsNatively(func))) { native = true; rewritten = func; }
          else rewritten = withNativeCaller(prepare, () => stackCaptureMode(func, null, currentRegistry));
          registry = currentRegistry;
          return rewritten;
        }
        catch (error) {
          native = true;
          rewritten = func;
          console.warn(`Could not enable Lively debugger for ${func.name || '<anonymous>'} in ${module.id}; running natively`, error);
          return rewritten;
        }
        finally { preparing = false; }
      };
      const isAsync = compiled => {
        const ast = compiled._cachedAst || (compiled.isInterpretableFunction && compiled.ast());
        return !!ast?.async && !ast.generator;
      };
      // The original function runs uninstrumented: it is the native caller of the functions it calls.
      const runNatively = (receiver, args, newTarget) => withNativeCaller(func, () =>
        newTarget ? Reflect.construct(func, args, newTarget) : Reflect.apply(func, receiver, args));
      // Without the debugger, an original function runs natively; a closure that instrumented code created runs
      // past its stops, and its exceptions reach the caller as they are.
      const runWithoutDebugger = (receiver, args, newTarget, async) => func.livelyDebuggingEnabled || func.isInterpretableFunction
        ? callAtNativeBoundary(() => withDebugModule(module, () => newTarget ? Reflect.construct(func, args, newTarget)
          : Reflect.apply(func, receiver, args)), async, true)
        : runNatively(receiver, args, newTarget);
      const call = (receiver, args, newTarget) => {
        if (preparing || !module.debuggingEnabled) return runWithoutDebugger(receiver, args, newTarget, isAsync(func));
        // A call by native iteration or parameter initialization and a conversion cannot wait for the debugger: a function
        // that instrumented code created runs a conversion past its stops here, the compiled function of another one as
        // the call that it continues (see callOf).
        const {direct, conversion, continued, native: fromNativeCaller} = callOf(proxy, receiver, args);
        if (conversion && (func.livelyDebuggingEnabled || func.isInterpretableFunction) || nativeCallerCannotWait())
          return runWithoutDebugger(receiver, args, newTarget, false);
        // The exceptions of a computation that the call starts reach a caller in debugged code as they are: a native
        // caller that debugged code called, such as a natively running function, a built-in or a setter that it
        // assigns (see callOf), and debugged code that calls the function directly, as an async function (see
        // deliver). The call of the compiled function of another module function continues that call (see continueCall).
        const classified = {...continued || {direct, passOn: !!nativeCaller() || direct || fromNativeCaller}, conversion, native: fromNativeCaller};
        const {passOn, direct: directCall} = classified;
        const compiled = prepare();
        if (native) return runNatively(receiver, args, newTarget);
        const invoke = () => withDebugModule(module, () => continueCall(compiled, classified, () => {
          try {
            const result = newTarget ? Reflect.construct(compiled, args, newTarget) : Reflect.apply(compiled, receiver, args);
            if (result?.isManagedGenerator) result.debuggerRuntime = runtime;
            return result;
          } catch (error) {
            const unwind = error && (error.isUnwindException ? error : error.unwindException);
            if (newTarget && unwind) {
              const info = unwind.frameInfo.find(info => getCurrentASTRegistry()[info[4]]?.[info[5]] === compiled._cachedAst);
              if (info) info.newTarget = newTarget;
            }
            throw error;
          }
        }));
        const async = isAsync(compiled);
        // A call from instrumented code continues the captured computation.
        if (debugSupportEnabled() && !async && !nativeCaller() && !fromNativeCaller) return withoutAssignments(invoke);
        // The compiled function continues the call inside the computation that the call starts below.
        classified.native = false;
        // So does the call of a class's constructor method by the constructor function that instrumented code
        // constructs (see initializesNativeCaller), with debug support, which frames that the debugger interprets
        // run without.
        if (initializesNativeCaller(proxy)) return withNativeCaller(null, () => {
          enableDebugSupport();
          try { return invoke(); } finally { disableDebugSupport(); }
        });
        return withComputation(newComputation(passOn), () => withNativeCaller(null, () => {
          // An async call owns its suspension. Never unwind its synchronous caller.
          if (async) return new Promise((resolve, reject) => {
            enableDebugSupport();
            try { resolve(invoke()); }
            catch (error) {
              try { resolve(runtime.capture(error, passOn, directCall)); } catch (error) { reject(error); }
            } finally { disableDebugSupport(); }
          });
          enableDebugSupport();
          try { return invoke(); }
          catch (error) { return runtime.capture(error, passOn, directCall); }
          finally { disableDebugSupport(); }
        }));
      };
      const proxy = adoptConstructor(func, markInstrumented(new Proxy(func, {
        get (target, key, receiver) {
          if (key === Symbol.for('lively-debug-interception')) return true;
          if (key === 'toString') return writtenToString(target);
          if (key === Symbol.for('lively-debug-async')) return !preparing && module.debuggingEnabled && isAsync(prepare());
          if (['livelyDebuggingEnabled', '_cachedAst', '_cachedScopeObject'].includes(key) && !preparing && module.debuggingEnabled) return prepare()[key];
          return Reflect.get(target, key, receiver);
        },
        apply (target, receiver, args) {
          return call(receiver, args);
        },
        construct (target, args, newTarget) { return call(undefined, args, newTarget); }
      })));
      return proxy;
    }
  };
  // Instrumented functions without module that native code calls deliver their stops here, too.
  setNativeBoundaryRuntime(runtime);
  return runtime;
}
