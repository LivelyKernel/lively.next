// Cases whose debugged outcome differs from the native one, keyed '<suites>/<scenarios> <actions>': comma-separated
// suite and scenario names, where `*` in a suite name matches any text; actions are action names, `stops` (every action
// that drives a stop) or `*`. Each reason names the README limit or the open review finding that describes the
// difference. A listed case that matches native fails the test, so that its entry is removed.
const readme = (section, text) => `README ${section}: ${text}`;
const NATIVE_ITERATION = readme('Native callers', 'a generator that the debugger interprets runs past its stops when a spread, Array.from, a destructuring or a natively running for…of requests its values');
const CANNOT_WAIT = readme('Native callers', 'conversions to primitives and parameter default values cannot wait for the debugger; what they call runs past its stops');
const NATIVE_CALLER = readme('Native callers', 'a callback of a built-in without debug replacement or of uninstrumented code opens a debugger of its own, and the caller continues with a promise');
const ASYNC = readme('Native callers', 'an async function owns its suspension: its stops open a debugger of their own, and its caller continues');
const REFLECT_CONSTRUCT = readme('Native callers', 'with Reflect.construct, a stop in the constructor gives the promise of the instance');
const UNSUPPORTED = readme('Interception', 'a function with syntax the debugger does not run (class syntax, direct eval, arguments aliasing a parameter) runs natively and warns, and run() refuses it; ' +
  'the class it creates gives native code the promise of a stopping constructor (round7-1806-ui.md Low 4)');
const OBJECT_SUPER = readme('Interception', 'an object method with super runs natively without a warning');
const PARAMETER_CLOSURES = readme('Retained runtime closures; Limits / Saving', 'a closure in a parameter list that uses the parameters gets no cells, so Step Into it needs the desktop scope reader; ' +
  'in a restored frame it reads a var of the body named like its parameter');
const MICROTASKS = readme('Limits / Stepping and resuming', 'stepping and resuming add microtasks, so promise chains interleave differently');
const NEW_TARGET = readme('Limits / Strict and sloppy code', 'arrow functions in resumed or restored frames read new.target as undefined');
const REFLECTION = readme('Limits / Reflection', 'a closure of debugged code returns its source as written, the same closure of a module without interception its compiled source');
const PLAIN_CALL_THIS = readme('Limits / Module code', 'a plainly called top-level function receives globalThis as this, compiled module code passes the recorder');
const NATIVE_ITERATOR_SAVE = readme('Limits / Saving', 'saving an active native iterator fails');
const LOCAL_CLASS_SAVE = readme('Limits / Saving', 'an instance of a class defined in a function restores as a plain Object');
const ACCESSOR_SAVE = readme('Limits / Saving', 'accessor properties restore as data properties');
const NO_MODULE_REFERENCE = readme('Limits / Classes without a module reference', 'a debugger with a frame in a method of a class defined in a function cannot be saved');
const CLASS_EXPRESSION = 'round7-1806-loader.md Low 2: a class expression counts as a class without module reference, so a debugger stopped in its method cannot be saved';
const SUPER_OPTIONAL = 'round7-1806-loader.md Low 1: super.m?.() of a debugged class method throws where m is missing';
const COMPOUND_EXPORT = 'round7-1806-engine.md (compound-assignment export bug of main): compiled module code exports the right-hand side of x += …, debugged code the new value';
const UNHELD_FUNCTIONS = readme('Limits / Saving', 'functions that no module holds restore undefined with a warning');
const PATTERN_CLOSE = readme('Limits / Stepping and resuming', 'Step Into an array-pattern assignment whose setter throws repeats the iterator\'s return() every step');
const COMPOUND_STEP = readme('Limits / Stepping and resuming', 'Step Into a call in x += f() reads x after the call');
const RUN_CALLBACKS = readme('Limits / Stepping and resuming', 'under run(), callbacks that native code calls later (Promise.then, setTimeout) skip their stops without a warning');
const SYMBOL_KEYS = readme('Limits / Saving', 'save and restore drop the symbol-keyed properties of plain objects in frames');
const BIGINT_SAVE = readme('Limits / Saving', 'a stopped function containing a BigInt literal cannot be resumed after a save');
const ACCESSOR_READS = readme('Limits / Saving', 'saving a debugger reads the accessors of plain objects its frames hold: a getter with a stop opens a debugger ' +
  'during the save, and the saved value is left out');
const CAUGHT_OUTSIDE = readme('Interception', 'with the module toggle, an exception that leaves a computation to code outside debugged code, such as a ' +
  'closure that the module created before the toggle or a natively running async function after its first await, opens the debugger also where ' +
  'that code catches it');

export const known = {
  'flow/stopInGenerator,stopInDelegatedGenerator stops': NATIVE_ITERATION,
  'flow*/spreadOfStoppingGenerator stops': NATIVE_ITERATION,
  'flow/asyncCallOrder stepOver stepInto runToLine roundtrip': MICROTASKS,
  'flow@run/asyncCallOrder stepOver stepInto roundtrip': MICROTASKS,
  'flow@interpreted/asyncCallOrder roundtrip': MICROTASKS,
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
  'natives*/implicitConversions stops': CANNOT_WAIT,
  'natives*/generatorArrayFrom stops': NATIVE_ITERATION,
  'natives/generatorInForOfOfNativeFunction stops': NATIVE_ITERATION,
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
  'classes@toggled/caughtAfterAwaitInNativeLoop noStop': CAUGHT_OUTSIDE
};
