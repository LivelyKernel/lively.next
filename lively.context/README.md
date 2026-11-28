# lively.context [![Build Status](https://travis-ci.org/LivelyKernel/lively.context.svg)](https://travis-ci.org/LivelyKernel/lively.context)

Rewriting JavaScript code to introduce first-class contexts and tools to manipulate those contexts (at runtime)

## The Lively debugger

In the IDE, calling a function of a module that contains a `debugger;` statement, from a button, a
callback or a workspace, stops at the statement and opens a debugger window with the stack, the
scopes, the module source and a workspace, while the world keeps running. A thrown Error opens it
only in a module whose interception is enabled explicitly (Interception) and in a computation of
`run` (API). **Proceed**, the steps, **Run to Cursor**, **Return**, **Restart Frame** and **Apply
Saved Method** continue the computation; closing the window abandons it: the pending `finally`
blocks of its frames run, and completed effects remain. Saving the world saves its open debuggers.

## Tutorial: evolve a running counter

Open a JavaScript workspace and evaluate:

```js
const { openLiveCounter } = await System.import('lively.ide/js/debugger/examples/live-counter.js');
openLiveCounter();
```

1. Click **Increment**. The computation stops at `if (this.pause) debugger;` and the debugger
   opens; other windows stay interactive.
2. In the debugger workspace (F2), evaluate `this.count`, `amount` and `typeof amount`: `0`,
   `'1'` and `'string'`. The string step is the bug.
3. Evaluate `amount = Number(amount)`, **Step Over**, then **Proceed**: the count is `1`.
4. Click **Increment**, change `var amount = this.step;` to `var amount = Number(this.step);`
   in the source pane, save with Ctrl-S (Command-S on macOS) and close the debugger, which
   abandons the suspended call. Click **Increment** again: the same counter runs the saved
   method; Proceed to `2`.
5. Click **Increment** and save `var amount = Number(this.step) * 2;`. **Apply Saved Method**
   refuses because the changed statement already ran; **Restart Frame** reenters the saved
   method on the same receiver at its first statement. Proceed to the `debugger` statement,
   where `amount` is `2`, and Proceed again: the count is `4`.
6. Click **Increment**, add `decrement () { this.count -= 1; this.updateCount(); }` to the class
   in the source pane and save. Evaluate `this.decrement()` in the workspace: the count is `3`.
   Proceed: `5`.
7. Click **Increment**, evaluate `this.pause = false` and Proceed: further increments run
   without stopping.

**Lessons** runs further scenarios on the same counter:

| Lesson | Action | Result |
| --- | --- | --- |
| `scopeLesson` | Evaluate `amount = 4`, `read()`, `self.call({}) === this`, `receiver = {}` | `read()` is `4` and the outer `amount` stays `1`; the arrow keeps its receiver; assigning the constant throws a TypeError. |
| `scopeLesson` | Evaluate `let scratch = amount * 2`, then `scratch += 1` | Workspace declarations persist across evaluations. |
| `loopLesson` | Inspect `i` and `reads[0]()`, Proceed | `1` and `0`; the result is `[0, 1, 2]`. |
| `nestedLesson` | Step Over, Step Into `double`, inspect `value`, Step Out | The caller receives the result of the single call. |
| `nestedLesson` | Step Into `double`, **Return** `7` | The caller continues with `7`. |
| `missingMethodLesson` | Inspect `exception`; **Edit Method** adds `convertStep(value) { return Number(value); }`; **Retry** | The failed call runs again; `this.lessonVisits` stays `1`. |
| `awaitLesson` | Move a window during the timer; repair `amount`; Proceed | The frame stops after the await; the repair reaches the count, and the status message shows the lesson result once the computation completes. |
| `exceptionLesson` | Set `this.rejectLesson = true`, Proceed into the catch | The catch binding is visible; `finally` runs once on completion. |
| any | Select a line, **Run to Cursor** | The earlier statements run; the selected one has not. |
| any | Save an edit after the current statement, **Apply Saved Method** | The edit runs with the existing locals; an edit before it requires Restart Frame. |

## Tutorial: repair a runtime closure

```js
const { openRuntimeClosure } = await System.import('lively.ide/js/debugger/examples/runtime-closure.js');
await openRuntimeClosure();
```

The factory `makeRuntimeCharge` has returned before the debugger stops in `checkout`. Step Over
to the `charge` call and Step Into it: the source pane shows `charge` inside the factory of the
complete module. Proceed to its `debugger` statement and evaluate `rate`, `amount` and
`ledger.visits`: `'2'`, `'23'` and `1`. Evaluate `rate = 2` and `amount = rate + quantity`,
select the caller frame and evaluate `this.account.readRate()`: `2`, because the closure shares
the native binding. Proceed: the result is `6`, the ledger total `5`.

Saving the world while the debugger is open saves the frames, program counters, computed
results, receiver, shared closure cells, workspace variables and unsaved source drafts.
Reopened, also from another origin of the desktop server, Proceed continues the saved
computation without repeating completed statements. The constructor created `account.charge` and
`account.readRate` in a computation that completed before the debugger opened, so a restored
world has neither unless the module retains runtime closures; the restored `charge` frame, which
the save keeps, proceeds.

## API

`run(fn, registry, args, mapping)` (`lib/stackReification.js`) runs a rewritten version of `fn`, or
interprets `fn` when it is a generator or contains a `for…of` loop; a `debugger` statement or an
exception unwinds through `UnwindException`, which `Continuation.fromUnwindException` turns into
interpreter `Frame`s (`lib/interpreter.js`). A `Continuation` has `resume()` and, with an optional
`{frame}`, `stepOver()`, `stepInto()`, `stepOut()`, `runToLine(line)`, `returnFrom(value)`,
`restartFrame()` and `applySavedMethod()`; each returns a suspended `Continuation`, the completion
value, a `ThrowCompletion` whose `error` the computation throws to its caller, or a Promise of
these. `abandon(report)` abandons the computation as closing its debugger does; `report` receives
the exceptions of its `finally` blocks. `mapping` supplies closure bindings (`mapping.this` the
receiver); `runWithCapturedBindings` supplies the missing ones itself.
`openForContinuation(continuation, world, {onComplete, onCancel})`
(`lively.ide/js/debugger/ui.cp.js`) opens the debugger window.

## Interception

- In the IDE, `System.debuggerInterception` is `true` unless set before studio initialization; a
  module loaded or saved with an actual `debugger;` statement is then intercepted, and exceptions
  propagate as usual. Non-ES modules, mocha test modules and modules whose id starts with `esm:` or
  contains `/node_modules/` are not intercepted automatically. The stack names the frame of an
  anonymous default export function (`export default function () {…}`) `default`.
- The System Browser's module menu entry **Toggle module debugger interception**, or `await
  module(id).setDebuggingEnabled(true)` (`module` from `lively.modules`), enables interception
  explicitly, also without a `debugger;` statement. It wraps the current definitions without
  rerunning the module: the classes and functions that the module's evaluation created for its class
  and function declarations, for its default export and for its top-level variables declared with an
  arrow function or a function expression that only their declaration assigns. Until the module is
  reloaded, its other functions run natively, and so does a class whose methods use variables of a
  block or a function around it; warnings name such classes and the other functions of top-level
  declarations except aliases (`const b = a`), such as the methods of an object literal
  (`export const api = { load () {…} }`), a variable that the module assigns elsewhere, and a
  function that a workspace doit assigned to a top-level variable or in place of a function
  declaration, which runs as assigned. Turned off, the module's functions run natively again;
  closures created while it was on skip their stops, or run past them with a one-time warning within
  a captured computation, and their exceptions reach their callers unchanged. While it is on, the
  debugger reaches the module's variables and stops at exceptions:
  - An Error that leaves a captured computation to code outside debugged code, such as an event
    handler, a timer, a workspace doit, a `then` callback (whose promise chain or `await` sees no
    rejection) or a closure that the module created before the toggle, opens the debugger, also
    where that code catches it; that code receives the promise of the debugger's result.
  - An exception passes as natively, without a debugger, through a natively running function of the
    module, to a native caller that debugged code called, such as a built-in, and to debugged code
    that calls the function directly, also an async function, whose promise rejects.
  - A natively running async function counts as outside debugged code after its first `await`: in a
    method with a `for…of` loop, `try { out.push(await this.load(x)); } catch …` opens the debugger
    where `load` throws, and closing it pushes `undefined`.
- At an exception stop, Proceed, Retry and Step Over evaluate the throwing expression again: a
  `throw` statement stops again, a failed call succeeds once Edit Method has added the missing
  method. Return supplies a value instead; closing the debugger gives the caller `undefined`.
- An intercepted module runs its functions rewritten. Generators and functions with a `for…of` loop
  run natively unless a module function has a `debugger;` statement of its own or a nested one has
  `debugger` or `with` anywhere in it; the debugger interprets those and a native one that Step Into
  enters. The own exceptions of a natively running function open no debugger, and it is a native
  caller of what it calls (Native callers): where `price(item)` returns `item * 2` and stops for 2
  and 3, `for (const item of [1, 2, 3]) total += this.price(item)` gives `'2[object Promise][object
  Promise]'` with two debuggers, an indexed `for` loop or `reduce` gives `12` with one.
- Rewritten code records scopes and expression results: computation-heavy code runs two to three
  orders of magnitude slower; while interception applies, a `fastLoad=false` world downloads a
  module that mentions the word `debugger` at every load. Remove `debugger;` statements after
  debugging; Lively's package sources outside tests, examples and docs have none
  (`debugger-boot-test.mjs` checks this).
- Interception applies to function bodies, not to module top-level statements; references to native
  functions taken before it was enabled stay native. A function with class syntax, `super`,
  `import()`, `import.meta`, a direct `eval`, or, with simple parameters and no `'use strict'` of
  its own, uses of `arguments` elements together with assignments to parameters or to such elements
  runs natively and warns once; `run` and `runWithCapturedBindings` throw for it (`The Lively
  debugger cannot run … syntax`), and Step Into calls it natively.
- Classes are intercepted where they are defined, per call for a class in a function or a method.
  Class and object methods run from their written source, lowered as lively.classes lowers it, with
  their current line in the source pane; Step Into a `super` call enters the superclass method.
  Methods with computed keys (`[Symbol.iterator]() {}`), methods whose property cannot be redefined
  (a frozen prototype) and methods with syntax that the debugger does not run, other than `super`
  and private names in class methods, run natively and warn; an object method with `super` runs
  natively without a warning.

## Native callers

A native caller, an uninstrumented function or a built-in, is the boundary of a captured
computation. These calls stay in the computation:

- calls that debugged code makes through `call`, `apply`, `Reflect.apply`, `Reflect.construct` or a
  function that it bound with `.bind` to a debugged function;
- the getters and setters of debugged code, also the getters that destructuring, an object spread
  or a method call reads (`const { a } = o`, `{ ...o }`, `o.handler()`), and the constructor of a
  class that debugged code instantiates with `new` (a constructor that stops gives
  `Reflect.construct` and a `new` in native code the promise of the instance);
- the callbacks of the Array methods `sort`, `filter`, `forEach`, `some`, `every`, `map`, `reduce`
  and `reduceRight`, which have rewritten and interpreted versions in captured computations: Step
  Into such a call enters its first callback, and Step Out of the callback stops in the frame of the
  method. The `sort` of debugged code compares other pairs of elements than the engine's `sort`: a
  comparator with side effects sees other calls.

Other built-ins and functions bound by other code are native callers, and so are functions that
rewritten code binds through `Function.prototype.bind.call`, except in resumed and stepped frames.
The class system runs field initializers natively before the constructor and calls the accessors
that debugged code reaches through `super`, which Step Into steps over: a stop in what a field
initializer calls, or in a `super` getter or setter, gives the initializer or the `super` read the
promise of its result, and a `super` assignment completes before the rest of the setter runs. An
async function owns its suspension: its stops open a debugger of their own while its caller
continues with its promise, its exceptions reach debugged code that calls it as a rejection, also
after a stop and Proceed or a step, and Step Into steps over its call.

The IDE installs the module debugger when the studio starts, lively.modules when it intercepts a
module. A function that a native caller calls and that stops opens a debugger window and returns the
promise of the debugger's result; the native caller continues with it (`find` takes it as a match,
`Map#forEach` visits the next entry), and closing the debugger, which abandons the computation,
resolves it to `undefined`. If the window cannot open, the module debugger logs a warning with the
error, the computation runs on as without the debugger, also past an exception stop, and the promise
receives its result or exception. Without the module debugger, such a stop runs past with a one-time
warning, and a callback of a `run` computation that native code calls later (`then`, `setTimeout`)
runs past its stops without one. While an action runs, such as a Proceed that waits for an `await`,
the debugger ignores other actions; closed meanwhile, it still delivers the completion, or
`undefined` after a new stop or a failure.

## Retained runtime closures

Intercepted modules record their function literals with their source locations and live cells of the
variables around them that they read or assign; module variables stay in the module's recorder.
Debugger assignments update the native binding and every sibling closure, and the source pane shows
a closure inside its factory. Some literals get no cells (see the appendix).

While a debugger holds a computation, from the stop that opens it (or a `run` that returns a stopped
continuation) until an action completes the computation or the debugger closes, snapshots and copies
(`copy()`) save the closures that the computation created, also before the stop, as interpreted
closures; a restored debugger holds its computation again. Otherwise snapshots leave them out, as
natively, unless their module retains runtime closures: `module(id).retainRuntimeClosures = true`,
set before loading or reloading the module, saves them and the closures that native code of the
module creates, also without interception. It costs compilation time (more modules compile with
Babel instead of SWC), closure creation time and memory, and every snapshot contains the captured
values.

## Desktop scope reader

The lively.next desktop app reads the bindings of a native closure without retained cells: `await
livelyDesktop.debugger.captureFunctionBindings(fn, names)` evaluates CDP `Runtime` commands on the
function's `[[Scopes]]` and returns an object of the page realm, whose objects keep their identity
and whose primitives are copies: assigning them does not change the native binding.
`runWithCapturedBindings` and Step Into use it for missing bindings. Step Into a top-level function
of a module without interception needs no reader: the debugger runs its written source with the
module's variables. A fast-loaded world (the default) runs Lively's packages from freezer bundles
(`fastLoad=false` loads the modules); for a module of a bundle, the debugger reads the source from
the module's file and runs it with the bundle's recorder and the module's imports. The class methods
and closures of modules without interception run from their compiled source and show no current
line, read-only in a bundle; Step Into one that uses module variables, such as `remove`, `copy` or
`bringToFront` of a Morph, needs the reader and fails without it with `Missing closure bindings: …`,
which names the variables or their module.

`LIVELY_APP_FUNCTION_SCOPES=0` disables the reader. It attaches NW.js's in-process `chrome.debugger`
API for each read, one read at a time, each command failing after 4 s, and opens no network
debugging endpoint. It exists only on the app's trusted pages (the desktop HTTP origin, the landing
page and the loading screen), which reach Node through the app anyway, reads the scopes of any
function they pass and rejects a call once the window shows another document.

## Limits

- **Saved values.** A saved frame refers to the classes, the top-level and imported functions that
  their modules hold and the prototypes of such classes through their module binding. Other
  functions restore as undefined: built-ins (`const max = Math.max`), bound functions, Promise
  resolvers, functions that native code created, the own name of a function that `run` received or
  of a named function expression, and closures of computations that no debugger holds, also those
  that callbacks of native callers create (`Array.from`, `flatMap`, `replace`, `Map#forEach`). The
  save warns for each that a variable, the receiver or an argument holds; in objects they restore as
  undefined, in arrays as `null`, without a warning. Events, DOM nodes, Promises, URLs, BigInts,
  WeakMaps, WeakSets and objects whose snapshot throws restore as undefined, with a warning that
  names their path. A restored frame holds copies of the objects it held, an array a copy for each
  reference, while its module, static class fields and the native caller of the stop keep the
  originals; loading copies that a lively.bindings connection of a `signal` joins fires the
  connection once with `undefined`. A stop deep in a recursion saves completely, but data nested
  more than 100 properties from the snapshot root refuses the save (`Stopping serializer`).
- **Saved computations.** A world saved while an `await` is pending restores it as a checkpoint
  without its operation: Proceed asks for the awaited result; a frame saved after Step Out of a call
  that returned a Promise makes the call again after a restore. Array and string iteration can be
  saved mid-loop; a save leaves out an active native iterator (a generator object, a Map iterator,
  `entries()`) with a warning, so a loop over it throws after a restore.
- **Classes.** A closure in a scope of a method of a class that its module recorder does not hold by
  its name, such as a class defined in a function, a mixin or an anonymous class expression (`export
  const E = class {…}`, named `__lively_class__` in the warning), is left out of snapshots with a
  warning. Saving a debugger with a frame in a method of such a class, or a retained runtime closure
  of such a class that uses `super`, throws `Cannot save super callback`.
- **Editing.** Apply Saved Method and Restart Frame take the saved method of the frame's receiver
  or, for a top-level function, the function that its module recorder holds under its name; the
  status line tells whether the frame continues or restarts in the saved source. Apply Saved Method
  continues only if the executed code, the arguments, the expressions that the frame has computed
  and the `let`, `const` and function declarations of the blocks around the current statement are
  unchanged, and otherwise names the change and asks for Restart Frame, which repeats the effects of
  the statements it runs again. Both fail for a closure whose module was evaluated again without the
  source that the frame runs; a closure in a method of a top-level object literal continues in the
  old closure while the module has no top-level function declarations or classes, and fails after
  any saved edit otherwise. After Restart Frame or Step Into a `super` call, the scope list shows
  uninitialized `let` and `const` bindings as ReferenceErrors. The source pane shows no current-line
  marker while it holds an unsaved draft.
- **Workspaces.** The first doit of a JavaScript workspace imports the workspace module and so runs
  the whole workspace text (#1841); when that text contains `debugger;`, the module is intercepted
  and this run stops there, before the doit runs its code a second time. A `debugger;` statement of
  the workspace text stops only in function declarations and class methods, and the doit that calls
  one prints the pending promise of the call's result; in function expressions, object methods,
  arrow functions and the top level of a doit it does not stop.
- **Stepping and resuming.** Resuming adds microtasks, so the interleaving with unrelated promise
  chains can differ from native execution; the effects of each chain keep their order. Closures that
  an interpreted (resumed or stepped) frame creates stay interpreted, also generators and functions
  with a `for…of` loop; an async function runs interpreted after its first `await`. An exception
  that opens the debugger (see Interception; any Error of a `run` computation) and that no `catch`
  handles stops before the `finally` blocks around it run, unless one of them can end with `return`,
  `break` or `continue`, which replaces the exception. Return runs the `finally` blocks between the
  position of its frame and the frame's end, as a `return` there does, and stops again before an
  exception that one throws leaves the frame; closing the debugger, and Return for the frames above
  its frame, runs the pending `finally` blocks of every frame, innermost first, without stopping: a
  stop in them runs past with a warning, and an exception that one throws goes to the world's error
  log, on Return to the console. Other exceptions run the `finally` blocks as natively and leave the
  computation, also after Proceed or a step: the debugger logs the exception as the world logs an
  uncaught error of an event handler (`Step Over: the computation threw TypeError: …`, with the
  interpreter's stack for an Error created in an interpreted frame), also where the caller catches
  it, closes, and rejects the promise of its result with it; a restored debugger, which has no
  caller, logs it as well. A step that passes an exception to a caller or out of the computation
  leaves open the `for…of` iterators that the exception leaves (a generator's `finally` block and an
  iterator's `return()` do not run); Proceed closes them. An expression that reads a variable before
  a call, as in `[n, f(), n]`, `n + f()`, a template literal, call arguments or `x += f()`, reads it
  again after a stop in that call, also the stop of Step Into, and sees what the call assigned. The
  debugger does not step into native code, nor into a generator object that a native generator
  function created before stepping; Step Into the call that creates it.
- **Stops that cannot wait.** What these native callers call runs past its stops, natively or with a
  one-time warning: conversions to primitives for operators and template literals (`valueOf`,
  `toString` and `Symbol.toPrimitive` that debugged code does not call directly), parameter default
  values and computed parameter keys, and the iteration of a spread or an array pattern (also
  nested, in a catch parameter or an assignment), with the iterator methods and what the body of a
  native generator calls. A synchronous generator that the debugger interprets runs past its stops
  to its next `yield` when other code than a `next()` call of debugged code or an interpreted
  `for…of` loop requests its next value: a spread, `Array.from`, a destructuring or a natively
  running `for…of` loop.

## Appendix: edge cases

`tests/differential/known.js` lists the known differences between native and debugged runs with the
test cases that show them. In brief, with rare cases that it does not test:

- **Compiled source and methods.** A function whose module source lively.ast does not parse (JSX), a
  class method that only the transpiler parses and an object method that lively.ast does not read
  run from their compiled source, a function natively when that holds compiled class syntax,
  `import()`, `import.meta` or a module binding read by a computed key; a module with a `debugger;`
  statement that Babel cannot compile for debugging compiles with SWC without interception. Both
  warn, and so do the methods of a class whose source neither parses, which run natively. A function
  installed in place of a class method runs as it is. A debugged `super.m?.()` throws where `m` is
  missing.
- **Closures without cells.** A function literal that uses a declaration of a `switch` case, the
  name of a class expression, or a variable of the loop head or parameter list it is in gets no
  cells: its closures that native code creates run natively without stopping and are not saved, and
  a class whose methods use such a variable runs natively and warns.
- **Reflection.** Rewritten async functions have no `AsyncFunction` tag; interpreted generators are
  debugger objects (`[object Object]`, another prototype); debugged functions carry helper
  properties (enumerable `isInterpretableFunction` and `ast`, non-enumerable `_cachedAst`, …), and a
  parameter named like the frame state of its rewritten function (`__0`, `__1`, …) holds that state.
  The rewriter's helpers are globals (`__lvGlobal`, `__lvCatching`, …) that the global scope lists.
  A closure of debugged code returns its written source from `toString`, from which lively.bindings
  recreates converters; in a module without interception it returns its compiled source. Proxy `get`
  and `set` traps do not run for accessors of debugged code. In a named function expression at the
  top level of an intercepted module, the own name is the debugger's compiled copy, not the function
  that the module holds: in `const g = function inner () {…}`, `inner === g` is false.
- **`this`, `new.target` and strictness.** A plainly called top-level function (`f()`) receives
  `globalThis` as `this` in debugged code, the recorder in compiled code; a top-level arrow function
  of an intercepted module reads `this` as `globalThis` where it runs rewritten. Arrow functions in
  resumed or restored frames read `new.target` as `undefined`. A function that the debugger compiles
  from its own source (the function that `run` receives, one created outside debugged code that Step
  Into enters and the functions nested in it, a closure of a natively running function of an
  intercepted module) is strict only with its own `'use strict'`.
- **Modules.** While lively.modules holds no source of a module, debugged code that assigns a
  variable named like another variable's renamed export (`export { other as name }`) also updates
  that export. Compiled module code keeps variables named like some globals out of the recorder
  (`escape`, `atob`, `fetch`, `self`, `closed`, `performance`, …, in the browser also `URL`,
  `TextEncoder`, `Request`, `Response`): Step Into a function of a module without interception that
  uses one reads the global. A module compiled for debugging records them, except `System`, which
  debugged code reads as the module system, and `undefined`, whose functions run natively and warn;
  after the toggle, functions that use one run natively and warn, naming an SWC-compiled class
  method `value`, until the module is reloaded. Debugged code updates the importers of an exported
  variable that `++`, `--`, `+=`, a destructuring or a `for…of` target changes; compiled module code
  leaves them at the old value, for `x += y` at `y`. The module toggle treats a function that the
  module's evaluation stores after a top-level `await` while a workspace doit in the module runs as
  the doit's: it runs natively, and the warning names it.
- **Stepping.** A stopping setter of debugged code that a destructuring target assigns
  (`[o.p] = items`, in an intercepted module also `({ a: o.p } = src)`) runs and stops again at each
  Proceed or step; Step Into `[o.p] = items` with a throwing setter enters it at every step and
  calls the iterator's `return()` each time. In rewritten code, a stop in what a parameter pattern
  reads, such as a getter or the body of a native generator that an array pattern iterates, ends the
  pattern: after resuming, the function's body does not run and its caller receives the value of the
  stopped call; a stopping getter that an object spread reads in a literal with accessors of its own
  runs twice; after a stop under a nested pattern with a computed key (`const { [k]: { s } } = o`),
  resuming reads the outer property again, Step Into at every step. Resuming after a stop in a catch
  parameter default or getter (`catch ({ b = d() })`) throws a ReferenceError.
- **Saving.** Not saved: timers, sockets, OS handles, symbol-keyed properties, properties whose
  getter throws, the frozen or sealed state of objects and frame variables named `_rev` (reading one
  throws a ReferenceError after a restore). Accessor properties restore as data properties (a getter
  that stops, or with interception enabled explicitly one that throws, opens a debugger during the
  save, and its value is left out); template objects restore as copies like arrays, undefined array
  elements as `null`, instances of classes defined in functions as plain `Object`s. Dates, regular
  expressions (with `lastIndex`), Number, String and Boolean objects, ArrayBuffers, DataViews and
  typed arrays are saved by value in every snapshot, without their own properties; references to one
  instance share it, while views of one ArrayBuffer restore with buffers of their own. A frame saves
  only the computed values of the statements that contain its position; a saved
  `System.get('@lively-env')` makes the snapshot very large. A frame of a function with a BigInt
  literal cannot resume after a restore; in a restored rewritten frame, a closure that a parameter
  default creates indirectly (`g = wrap(() => a)`) is `undefined`, and parameter-default closures
  read a var of the body named like their parameter. A restored stop in an async generator that
  `for await` consumes yields its last value again. Proceed from a restored stop in a function
  constructor called with `new` (`function P () { …; debugger; }`) stops again and gives no
  instance of `P`; class constructors restore correctly.

## Tests

With a running server (`./start-server.sh`), `node --dns-result-order ipv4first scripts/test.js
lively.context` runs the core suites in a browser world, `scripts/test.js lively.ide` the lively.ide
suites, among them the UI suites `lively.ide/tests/js/debugger-*-test.js`; the module loader suites
are `lively.modules/tests/debugger-*`. In Node, `npm test` in `lively.context` runs the core suites,
`node lively.app/scripts/test-function-scopes.mjs` the desktop scope reader, and
`tests/differential-test.js` compares native and debugged runs of `tests/differential/`.
