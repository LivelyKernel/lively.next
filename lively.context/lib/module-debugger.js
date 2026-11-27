import { stackCaptureMode, interceptionRunsNatively, enableDebugSupport, disableDebugSupport, debugSupportEnabled, Continuation, setNativeBoundaryRuntime, callAtNativeBoundary } from './stackReification.js';
import { getCurrentASTRegistry } from './rewriter.js';
import { withDebugModule, markInstrumented, nativeCaller, withNativeCaller, nativeCallerCannotWait, nativeFrameClosure, isImplicitConversion, writtenToString, adoptConstructor, withComputation, newComputation } from './exception.js';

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
// when the caller is an uninstrumented function that instrumented code called. If it suspends,
// return a promise so awaiters receive the eventual result, not a continuation.
export function installModuleDebugger (System, { open } = {}) {
  const env = System.get('@lively-env');
  if (env.moduleDebugger) {
    if (open) env.moduleDebugger.open = open;
    return env.moduleDebugger;
  }
  let preparing = false;
  const runtime = env.moduleDebugger = System['__lively.modules__moduleDebugger'] = {
    open: open || (async (continuation, callbacks) => {
      const debuggerModule = 'lively.ide/js/debugger/ui.cp.js';
      const { openForContinuation } = await System.import(debuggerModule);
      return openForContinuation(continuation, System.global.$world, callbacks);
    }),
    deliver (result) {
      if (!result?.isContinuation) return result;
      // A debugger statement enables stops automatically; exception stops need
      // an explicitly enabled module anywhere in the captured computation.
      if (result.reason === 'exception' && (!(result.exception instanceof Error) || !result.frames().some(frame => frame.getScope().debugModule()?._debuggingEnabled))) throw result.exception;
      let complete;
      const promise = new Promise(resolve => { complete = resolve; });
      // The debugger holds the computation until it completes or the debugger abandons it.
      const settle = value => { result.settle(); complete(value); };
      Promise.resolve(runtime.open(result.suspend(), { onComplete: settle, onCancel: () => settle(undefined) }))
        .catch(error => { settle(undefined); console.error('Could not open Lively debugger', error); });
      return promise;
    },
    capture (error) {
      const unwind = error && (error.isUnwindException ? error : error.unwindException);
      if (!unwind) throw error;
      const continuation = Continuation.fromUnwindException(unwind);
      return ['await', 'bindings'].includes(continuation.reason)
        ? continuation.resume().then(result => runtime.deliver(result)) : runtime.deliver(continuation);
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
        // A conversion and a call by native iteration or parameter initialization cannot wait for the debugger.
        if (isImplicitConversion(proxy) || nativeCallerCannotWait()) return runWithoutDebugger(receiver, args, newTarget, false);
        const compiled = prepare();
        if (native) return runNatively(receiver, args, newTarget);
        const invoke = () => withDebugModule(module, () => {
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
        });
        const async = isAsync(compiled);
        // A call from instrumented code continues the captured computation.
        if (debugSupportEnabled() && !async && !nativeCaller()) return invoke();
        // So does the call of a class's constructor method by the constructor function that instrumented code
        // constructs (see initializesNativeCaller), with debug support, which frames that the debugger interprets
        // run without.
        if (initializesNativeCaller(proxy)) return withNativeCaller(null, () => {
          enableDebugSupport();
          try { return invoke(); } finally { disableDebugSupport(); }
        });
        return withComputation(newComputation(), () => withNativeCaller(null, () => {
          // An async call owns its suspension. Never unwind its synchronous caller.
          if (async) return new Promise((resolve, reject) => {
            enableDebugSupport();
            try { resolve(invoke()); }
            catch (error) {
              try { resolve(runtime.capture(error)); } catch (error) { reject(error); }
            } finally { disableDebugSupport(); }
          });
          enableDebugSupport();
          try { return invoke(); }
          catch (error) { return runtime.capture(error); }
          finally { disableDebugSupport(); }
        }));
      };
      const proxy = adoptConstructor(func, markInstrumented(new Proxy(func, {
        get (target, key, receiver) {
          if (key === Symbol.for('lively-debug-interception')) return true;
          if (key === 'toString') return writtenToString(target);
          if (key === Symbol.for('lively-debug-async')) return !preparing && module.debuggingEnabled && isAsync(prepare());
          if (!preparing && module.debuggingEnabled && ['livelyDebuggingEnabled', '_cachedAst', '_cachedScopeObject'].includes(key)) return prepare()[key];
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
