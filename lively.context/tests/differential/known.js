// Cases whose debugged outcome differs from the native one, keyed '<suites>/<scenarios> <actions>': comma-separated
// suite and scenario names, where `*` in a suite name matches any text; actions are action names, `stops` (every action
// that drives a debugger window at a stop) or `*`. Each reason names the README section that describes the difference,
// or describes it itself. A listed case that matches native fails the test, so that its entry is removed, and so does a
// case listed for a reason of `runsPast` whose result or effects differ from the native ones, and a case listed for a
// reason of `windowPerStop` that opens other than one debugger window per stop of the native run.
const readme = (section, text) => `README ${section}: ${text}`;
const NATIVE_ITERATION = readme('Limits / Stops that cannot wait', 'a generator that the debugger interprets runs past its stops when a spread, Array.from, a destructuring or a natively running for…of requests its values');
const CANNOT_WAIT = readme('Limits / Stops that cannot wait', 'conversions to primitives and parameter default values cannot wait for the debugger; what they call runs past its stops');
const OPEN_STOP = readme('Native callers', 'a native caller\'s call of a function that starts while the debugger window of a stop in that ' +
  'function is opening or open, with any receiver, and reaches that stop runs past it with a status message');
/** The reasons of cases that run past stops that the native run reaches, with the native result and effects. */
export const runsPast = [NATIVE_ITERATION, CANNOT_WAIT, OPEN_STOP];
const NESTED_NATIVE_CALLERS = readme('Native callers', 'a native caller\'s call that started before the debugger window of a stop in its ' +
  'function opened, such as a hook that its own assignment calls again or a recursion through native code, opens a window of its own at ' +
  'that stop; the native callers continue with promises, so the effects after the stops come later');
/** The reasons of cases that open a debugger window for each stop that the native run reaches. */
export const windowPerStop = [NESTED_NATIVE_CALLERS];
const NATIVE_CALLER = readme('Native callers', 'a callback of a built-in without debug replacement or of uninstrumented code opens a debugger of its own, and the caller continues with a promise');
const ASYNC = readme('Native callers', 'an async function owns its suspension: its stops open a debugger of their own, and its caller continues');
const REFLECT_CONSTRUCT = readme('Native callers', 'with Reflect.construct, a stop in the constructor gives the promise of the instance');
const UNSUPPORTED = readme('Interception', 'a function with syntax the debugger does not run (class syntax, direct eval, arguments aliasing a parameter) runs natively and warns, and run() refuses it; ' +
  'the class it creates gives a new in native code the promise of a stopping constructor (Native callers)');
const OBJECT_SUPER = 'an object method with super runs natively without a warning';
const PARAMETER_CLOSURES = readme('Appendix / Closures without cells', 'a closure in a parameter list that uses the parameters gets no cells, so Step Into it needs the desktop scope reader') +
  '; in a restored frame, it reads a var of the body named like its parameter';
const MICROTASKS = readme('Limits / Stepping and resuming', 'stepping and resuming add microtasks, so promise chains interleave differently');
const NEW_TARGET = 'arrow functions in resumed or restored frames read new.target as undefined';
const REFLECTION = 'toString of a closure of debugged code returns its source as written, from which lively.bindings recreates converters; the same closure of a module ' +
  'without interception returns its compiled source';
const PLAIN_CALL_THIS = 'a plainly called top-level function receives globalThis as this in debugged code, while compiled module code passes the recorder';
const NATIVE_ITERATOR_SAVE = readme('Limits / Saved computations', 'a save leaves out an active native iterator other than the iteration of ' +
  'an array, a string, a typed array, a Map or a Set with a warning, so a loop over it fails after a restore');
const LOCAL_CLASS_SAVE = 'an instance of a class defined in a function restores as a plain Object';
const ACCESSOR_SAVE = readme('Appendix / Saving', 'accessor properties restore as data properties');
const NO_MODULE_REFERENCE = readme('Limits / Classes', 'a debugger with a frame in a method of a class defined in a function cannot be saved');
const CLASS_EXPRESSION = readme('Limits / Classes', 'an anonymous class expression counts as a class without module reference, so a debugger stopped in its method cannot be saved');
const SUPER_OPTIONAL = 'where m is missing, super.m?.() and super.m() of a debugged class method throw TypeError: Cannot read properties of ' +
  'undefined (reading \'call\'), while natively the first gives undefined and the second throws … is not a function';
const COMPOUND_EXPORT = 'compiled module code exports the right-hand side of x += … to importers, debugged code the new value';
const UNHELD_FUNCTIONS = readme('Limits / Saved values', 'functions that no module holds restore undefined with a warning');
const PATTERN_CLOSE = 'Step Into an array-pattern assignment whose setter throws repeats the iterator\'s return() every step';
const COMPOUND_STEP = 'after Step Into a call in x += f(), the assignment reads x again and sees what the call assigned';
const RUN_CALLBACKS = 'the callbacks of a run() computation that native code calls later (Promise.then, setTimeout) run past their stops without a warning';
const SYMBOL_KEYS = 'save and restore drop symbol-keyed properties, also those of the plain objects in frames';
const BIGINT_SAVE = 'a stopped function containing a BigInt literal cannot resume after a save and restore';
const ACCESSOR_READS = readme('Native callers', 'saving a debugger reads the own accessors of the objects that its frames hold as a native caller: a ' +
  'getter with a stop opens a debugger during the save, and the saved value is left out; while that debugger is open, a later save runs past the ' +
  'stop and saves the value');
const SUPER_ACCESSOR = readme('Appendix / Native callers', 'the class system calls the getters and setters that debugged code reaches through super: a stop in them ' +
  'gives the expression the promise of its result');
const READ_BEFORE_CALL = 'an expression that reads a variable before a call, as in [n, f(), n], n + f(), a template literal or call arguments, reads it again after ' +
  'a stop in that call, also the stop of Step Into, and sees what the call assigned';
const NATIVE_CALLBACK_CLOSURES = readme('Limits / Saved values', 'the closures that callbacks of native callers create, such as of Array.from, ' +
  'flatMap, replace or Map#forEach, restore as null in arrays, without a warning');
const SORT_COMPARATOR = 'the sort that debugged code calls compares other pairs of elements than the engine\'s sort, so a comparator with side effects sees other calls';
const COPIES = readme('Limits / Saved values', 'a restored frame holds copies of the objects that it held, while its module, its classes and the native ' +
  'caller of a stop keep the originals');
const ARRAY_COPIES = readme('Limits / Saved values', 'arrays are saved by value, so each reference restores as a copy of its own');
const CAUGHT_OUTSIDE = readme('Interception', 'with the module toggle, an exception that leaves a computation to code outside debugged code, such as a ' +
  'closure that the module created before the toggle or a natively running async function after its first await, opens the debugger also where ' +
  'that code catches it');
const RUN_EXCEPTION_STOP = readme('Limits / Exceptions and finally blocks', 'an Error that no catch clause receives stops a run() computation ' +
  'before the finally blocks around it run; the caller of run() receives the exception stop');
const EXCEPTION_STOP = readme('Interception; Limits / Exceptions and finally blocks', 'with interception enabled explicitly, an Error that leaves the ' +
  'computation to a caller outside debugged code stops before the finally blocks around it run, and closing the debugger resolves the call to undefined');
const FINALLY_REPLACES = readme('Limits / Exceptions and finally blocks', 'a finally block that can end with return, break or continue ' +
  'runs before the exception stops, as it can replace it: Proceed at the exception stop runs the try block again');
const PROMISES = readme('Limits / Saved values', 'Promises restore as undefined');
const DESKTOP_READER = readme('Desktop scope reader', 'Step Into a class method of a module without interception that uses module variables, ' +
  'such as Closure of lively.lang or Group of lively.bindings, needs the reader and fails with Missing closure bindings');
const RESTORED_CONNECTIONS = readme('Limits / Saved values', 'a restored frame holds copies of the objects that it held') + '; loading the copies ' +
  'of objects that a lively.bindings connection of a signal joins fires the connection once with undefined, and loading the copy of the source of ' +
  'a connection from a property with a setter runs that setter with the value of the property';
const OWN_NAME_IDENTITY = 'inside a named function expression of an intercepted module, its own name is the function that the debugger ' +
  'compiles, not the function that the module holds';
const STEP_ITERATORS = 'a step that passes an exception to a caller or out of the computation leaves open the for…of iterators that the exception leaves: ' +
  'a generator\'s finally block and an iterator\'s return() do not run, Proceed runs them';
const LABELLED_CONTINUE = 'in a function that the debugger interprets, a continue without label inside a labelled loop ends the function with ' +
  'undefined, also without a stop; continue with the label of the loop continues it';
const RETRY = readme('Interception', 'at an exception stop, Retry evaluates the throwing expression again') + '; the next() of a generator that threw ' +
  'answers that it is done';
const READER_BINDINGS = readme('Desktop scope reader', 'a call of a closure with a debugger statement whose variables only the reader supplies ' +
  'fails without the reader with Missing closure bindings') + '; a native iteration of a generator that the debugger interprets, such as a spread, ' +
  'cannot wait for the reader, also in the desktop app, so the request of a value fails with Missing closure bindings and ends the generator';
const UNWOUND_ACCESSOR = readme('Native callers', 'in rewritten code, the getter or setter of debugged code of the first property with its key along ' +
  'the receiver\'s chain, or a getter behind it that debugged code does not assign the key of, that uninstrumented code reads or assigns other ' +
  'than in a callback of sort, filter, forEach, some, every, map, reduce or reduceRight, while that code runs for a read or an assignment of ' +
  'debugged code, stays in the computation: its stop unwinds through the uninstrumented code, whose rest does not run, a catch there receives ' +
  'the stop and the exceptions of the accessor as an [UNWIND] object, and the read of debugged code gives the value of the stopped getter');
const RESTORED_ASSIGNMENT = 'a restored frame evaluates the object of a member assignment again, so an assignment whose right side assigned ' +
  'the variable of its object before the save assigns to the new object';
const TOP_LEVEL_ARROW = 'a top-level arrow function of an intercepted module, which the debugger compiles from its own source, reads an undefined this as globalThis ' +
  'where it runs rewritten';

export const known = {
  'flow/stopInGenerator,stopInDelegatedGenerator stops': NATIVE_ITERATION,
  'flow*/spreadOfStoppingGenerator stops': NATIVE_ITERATION,
  'flow/asyncCallOrder stepOver stepInto runToLine': MICROTASKS,
  'flow@run/asyncCallOrder stepOver stepInto': MICROTASKS,
  'flow*/forOfBreakCloses roundtrip': NATIVE_ITERATOR_SAVE,
  'flow,flow@run/generatorReturnRunsFinally roundtrip': NATIVE_ITERATOR_SAVE,
  'flow*/iteratorCloseOnThrow stepInto': PATTERN_CLOSE,
  'flow*/iteratorCloseOnThrow roundtrip': SYMBOL_KEYS,
  'forms,forms@interpreted/methodSource *': REFLECTION,
  'forms*/defaultCallsStoppingHelper stops': CANNOT_WAIT,
  'forms*/stopInPatternIteration stops': NATIVE_ITERATION,
  'forms,forms@interpreted/sloppyMappedArguments,directEval stops': UNSUPPORTED,
  'forms@run/sloppyMappedArguments,directEval *': UNSUPPORTED,
  'forms,forms@run/newTargetInArrow stops': NEW_TARGET,
  'forms@interpreted/newTargetInArrow roundtrip': NEW_TARGET,
  'forms,forms@run/defaultClosureSharesParameter,defaultClosureUpdatesParameter stepInto': PARAMETER_CLOSURES,
  'forms,forms@run/bodyVarNamedLikeParameter stepInto roundtrip': PARAMETER_CLOSURES,
  'forms*/compoundReadsFirst stepInto': COMPOUND_STEP,
  'forms*/iteratorCloseOnEarlyExit roundtrip': SYMBOL_KEYS,
  'forms*/readBeforeCallInArray,readBeforeCallAfterStop,readBeforeCallInSum,readBeforeCallInArgs,readBeforeCallInTemplate stops': READ_BEFORE_CALL,
  'forms*/numbersAndSpreads roundtrip': BIGINT_SAVE,
  'classes*/superOptionalCall *': SUPER_OPTIONAL,
  'classes*/reflectConstruct stops': REFLECT_CONSTRUCT,
  'classes*/generatorSpreadInMethod stops': NATIVE_ITERATION,
  'classes,classes@interpreted/classInFunction stops': UNSUPPORTED,
  'classes@run/classInFunction *': UNSUPPORTED,
  'classes*/objectMethodWithSuper stops': OBJECT_SUPER,
  'classes*/classExpression roundtrip': CLASS_EXPRESSION,
  'classes*/classesPerCall roundtrip': NO_MODULE_REFERENCE,
  'classes,classes@interpreted,natives,natives@interpreted/timerCallback roundtrip': UNHELD_FUNCTIONS,
  'natives*/implicitConversions,moduleConversions,assignedConversions,definedConversions,computedConversions,conversionsCallingStops,assignedClosureConversions stops': CANNOT_WAIT,
  'natives*/closureConversionsAfterStop proceed roundtrip': CANNOT_WAIT,
  'natives*/generatorArrayFrom stops': NATIVE_ITERATION,
  'natives,natives@toggledDebug/generatorInForOfOfNativeFunction stops': NATIVE_ITERATION,
  'natives*/stopBeforeFirstAwait stops': ASYNC,
  'natives*/uninstrumentedCaller,findWithStop,mapForEachWithStop,jsonReviver,replaceCallback stops': NATIVE_CALLER,
  'natives*/boundPartial,promiseResolverInTimer roundtrip rtStepInto': UNHELD_FUNCTIONS,
  'natives/timerCallback rtStepInto': UNHELD_FUNCTIONS,
  'natives*/functionConstructor roundtrip rtStepInto': LOCAL_CLASS_SAVE,
  'natives@run/literalAccessors roundtrip': ACCESSOR_SAVE,
  'natives,natives@interpreted/literalAccessors,definedAccessor roundtrip rtStepInto': ACCESSOR_READS,
  'natives@run/promiseCallback,timerCallback stops': RUN_CALLBACKS,
  'modules,modules@interpreted/exportUpdates *': COMPOUND_EXPORT,
  'modules,modules@interpreted/plainCallReceiver *': PLAIN_CALL_THIS,
  'modules*/importedFunction,builtinFunction,callbackParameter,boundParameter roundtrip rtStepInto': UNHELD_FUNCTIONS,
  'modules/ownNameOfExpression rtStepInto': UNHELD_FUNCTIONS,
  'closures*/closureFromSortedComparator *': SORT_COMPARATOR,
  'closures*/classInstanceAcrossStop stops': UNSUPPORTED,
  'closures@run/classInstanceAcrossStop *': UNSUPPORTED,
  'closures/stopInCallbackInLoopInTry stops': NATIVE_CALLER,
  'closures*/closureBeforeStopUsedAfter stepInto': READ_BEFORE_CALL,
  'closures*/closuresFromArrayFrom,closuresFromFlatMap,closuresFromReplace,closureFromMapForEach roundtrip rtStepOver rtTwice roundtripSave': NATIVE_CALLBACK_CLOSURES,
  'closures*/closureFromPromiseExecutor roundtrip rtStepOver rtTwice roundtripSave': UNHELD_FUNCTIONS,
  'closures,closures@run/generatorHeldAcrossStop roundtrip rtStepOver rtTwice roundtripSave': NATIVE_ITERATOR_SAVE,
  'closures*/objectWithMethodsAcrossStop roundtrip rtStepOver rtTwice roundtripSave': ACCESSOR_SAVE,
  'closures*/arrayIdentityAcrossStop roundtrip rtStepOver rtTwice roundtripSave': ARRAY_COPIES,
  'morphs,morphs@interpreted/treeWalkStops,callbackInLoopInTry,setterViaAssign stops': NATIVE_CALLER,
  'morphs/registryLoop,registryKeysLoop stops': NATIVE_CALLER,
  'morphs*/setterThroughSuper stops': SUPER_ACCESSOR,
  'morphs*/buttonClick,handlerStopsViaSignal roundtrip rtStepInto roundtripSave': NATIVE_CALLBACK_CLOSURES,
  'morphs*/listSelectSwitch,generatorConsumer roundtrip rtStepInto roundtripSave': NATIVE_ITERATOR_SAVE,
  'morphs*/timerMethod roundtrip rtStepInto roundtripSave': UNHELD_FUNCTIONS,
  'morphs*/privateCounter roundtrip rtStepInto roundtripSave': COPIES,
  'morphs@toggled/errorInHandlerCaught noStop': CAUGHT_OUTSIDE,
  'classes@toggled/caughtAfterAwaitInNativeLoop noStop': CAUGHT_OUTSIDE,
  'binds,binds@toggled/boundArrow noStop': TOP_LEVEL_ARROW,
  'varfuncs,varfuncs@toggled/thisOfTopLevelArrow noStop': TOP_LEVEL_ARROW,
  'binds/boundStopping,boundStoppingAfterStop,boundStoppingInMap roundtrip rtStepInto': UNHELD_FUNCTIONS,
  'tryfin@run/uncaughtThroughFinally,uncaughtThroughFinallyInCallee,uncaughtThroughNestedFinally,uncaughtThroughFinallyOfCaller,uncaughtAfterCatchRethrow,stopInCalleeThenThrowsThroughFinallyUncaught *': RUN_EXCEPTION_STOP,
  'tryfin@run/asyncRejectUncaughtFinally *': RUN_EXCEPTION_STOP,
  'tryfin@toggledDebug/uncaughtThroughFinally,uncaughtThroughFinallyInCallee,uncaughtThroughNestedFinally,uncaughtThroughFinallyOfCaller,uncaughtAfterCatchRethrow,conditionalReturnInFinallyNotTakenUncaught,innerBlockBreakInFinallyUncaught,throwFromFinallyUncaught,finallyReturnInLoopWithThrowingCall,asyncRejectUncaughtFinally,stopInCalleeThenThrowsThroughFinallyUncaught,doWhileFinallyContinue proceed stepOver stepInto': EXCEPTION_STOP,
  'tryfin2@run/stopInFinallyOfThrowUncaught *': RUN_EXCEPTION_STOP,
  'tryfin2@toggledDebug/stopInFinallyOfThrowUncaught proceed stepOver stepInto roundtrip': EXCEPTION_STOP,
  'tryfin@toggledDebug/conditionalReturnInFinallyNotTakenUncaught,innerBlockBreakInFinallyUncaught retryClose': FINALLY_REPLACES,
  'tryfin3@run/uncaughtInScenario noStop': RUN_EXCEPTION_STOP,
  'tryfin3@toggled/uncaughtThroughFinallies,uncaughtOwnThrow,uncaughtAfterStop noStop': EXCEPTION_STOP,
  'tryfin3@toggledDebug/uncaughtAfterStop proceed stepOver': EXCEPTION_STOP,
  'tryfin,tryfin@toggledDebug/generatorStopInFinally stops': NATIVE_ITERATION,
  'asyncs@toggled/lockReleasedAfterFailure noStop': CAUGHT_OUTSIDE,
  'asyncstops,asyncstops@interpreted,asyncstops@toggledDebug/stopInCallerWhileCalleeRejects roundtrip': PROMISES,
  'ownname,ownname@toggled/namedFunctionExpression noStop': OWN_NAME_IDENTITY,
  'tryfin4/staleRecordFromThrowingFinallyThenStop roundtrip': ARRAY_COPIES,
  'tryfin4,tryfin4@interpreted/stopInFinallyOfConstructor stops': UNSUPPORTED,
  'tryfin4/stopInFinallyWithPendingReturnOfAsyncBeforeAwait roundtrip': UNHELD_FUNCTIONS,
  'tryfin4/generatorWithFinallyAndReturnUnderIndexedLoop roundtrip': NATIVE_ITERATOR_SAVE,
  'tryfin5/stopThenThrowInForOfClosesNativeGenerator,stopThenThrowInForOfOfInterpretedGenerator stepOver stepInto': STEP_ITERATORS,
  'tryfin5/stopThenThrowInCalleeForOf stepInto': STEP_ITERATORS,
  'tryfin5/stopThenGetterThrowsCaught roundtrip': ACCESSOR_SAVE,
  'tryfin5/stopThenBoundThrows roundtrip': UNHELD_FUNCTIONS,
  'realbind/connectMethod,disconnectInHandler,onceConnection,handlerThrowsCaught,handlerThrowsCaughtNoLoop,langCallbacks stepInto': DESKTOP_READER,
  'realbind/connectMethod,disconnectInHandler,onceConnection,handlerThrowsCaught roundtrip': RESTORED_CONNECTIONS,
  'realbind@interpreted/connectMethod,onceConnection,handlerThrowsCaught roundtrip': RESTORED_CONNECTIONS,
  'realbind*/langDeferred roundtrip': PROMISES,
  'realbind*/connectArrowInMethod stops': UNSUPPORTED,
  'patterns*/restPattern,spreadObject roundtrip rtStepOver': ACCESSOR_READS,
  'getters*/spreadAfterStop roundtrip rtStepOver': ACCESSOR_SAVE,
  'getters@toggled/forOfDestructureAfterAwait noStop': CAUGHT_OUTSIDE,
  'rejections@toggled/saveAll,saveAllStopInC,saveAllStopInA,saveAllBusy,saveGroups noStop': CAUGHT_OUTSIDE,
  'innerloops*/walk,walkIndexed stops': NATIVE_CALLER,
  'loops,loops@interpreted/labelledContinue noStop': LABELLED_CONTINUE,
  'loops@interpreted/labelledIndexedContinue,labelledWhileContinue noStop': LABELLED_CONTINUE,
  'retries@toggledDebug/nextAll retryClose': RETRY,
  'retries@toggledDebug/selfStopThenSum proceed stepOver': EXCEPTION_STOP,
  'collectionloops*/mapIteratorLoop,nativeGeneratorLoop roundtrip rtTwice rtStepOver': NATIVE_ITERATOR_SAVE,
  'readerbindings*/spreadReaderClosure,arrayFromReaderClosure,destructureReaderClosure,nativeLoopReaderClosure,debuggedLoopReaderClosure noStop': READER_BINDINGS,
  'latecalls*/closureCalledThenConverted proceed roundtrip': CANNOT_WAIT,
  'latecalls/asyncClosureAcrossStop,awaitedAsyncClosureAcrossStop,asyncDeclarationAcrossStop stepInto': MICROTASKS,
  'nativehooks*/setterCallsStoppingHook,setterCallsStoppingOwnerHook,setterCallsStoppingHookAfterStop,setterWithoutCatchCallsStoppingHook,setterIteratesWithStoppingHook,getterCallsStoppingMethod stops openFails': NATIVE_CALLER,
  'nativehooks@interpreted/getterReadsStoppingGetter stops': NATIVE_CALLER,
  'nativehooks,nativehooks@toggledDebug/getterReadsStoppingGetter stops openFails': UNWOUND_ACCESSOR,
  'nativehooks@toggled/setterCallsThrowingHook noStop': CAUGHT_OUTSIDE,
  'nativeaccessors,nativeaccessors@toggledDebug/signalToStoppingSetter,listLoopReadsStoppingGetter stops openFails': UNWOUND_ACCESSOR,
  'nativeaccessors/signalToThrowingSetter,hookReadsThrowingGetter noStop': UNWOUND_ACCESSOR,
  'nativeaccessors@interpreted/connectedGetterRead,connectedGetterInTemplate,connectedGetterDestructured,connectedGetterAfterAssignments,connectedManagedGetter,forwardedGetterRead,connectedGetterReadBySetterOfSameKey stops': NATIVE_CALLER,
  'nativeaccessors*/connectionFromStoppingSetter,connectedGetterRead,connectedGetterInTemplate,connectedGetterDestructured,connectedGetterAfterAssignments,connectedManagedGetter,connectedGetterStopsForAssignment,connectedGetterReadBySetterOfSameKey roundtrip': RESTORED_CONNECTIONS,
  'nativeaccessors,nativeaccessors@toggledDebug/forwardedGetterRead roundtrip': ACCESSOR_READS,
  'nativeaccessors@toggled/connectionToThrowingSetter,listMapsThrowingGetter,signalToThrowingSetter,hookReadsThrowingGetter,connectionFromThrowingSetter noStop': CAUGHT_OUTSIDE,
  'nativehooks*/rendererReadsStoppingGetter,nativeCallbackReachesStop proceed roundtrip': OPEN_STOP,
  'nativehooks*/hookAssignsItsPropertyAgain,ownerHookAdjustsSibling,recursionThroughNativeCaller stops': NESTED_NATIVE_CALLERS,
  'nativehooks,nativehooks@toggledDebug/hookAssignsItsPropertyAgain,ownerHookAdjustsSibling openFails': NATIVE_CALLER,
  'assignloops*/indexedLoop,whileLoop,compoundInLoop,objectPerIteration roundtrip rtStepOver': ARRAY_COPIES,
  'assignloops*/fillTwiceNative,sumRowsTwiceNative proceed roundtrip': OPEN_STOP,
  'assignloops*/objectAssignedInValue roundtrip rtStepOver': RESTORED_ASSIGNMENT,
  'repeatedstops/patternInConversion proceed': CANNOT_WAIT
};
