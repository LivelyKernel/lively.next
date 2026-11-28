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
value, a `ThrowCompletion` whose `error` the computation throws to its caller, a `ReturnCompletion`
whose `value` is the promise or other thenable that the computation returns, or a Promise of
these. `abandon(report)` abandons the computation as closing its debugger does; `report` receives
the exceptions of its `finally` blocks. `mapping` supplies closure bindings (`mapping.this` the
receiver); `runWithCapturedBindings` supplies the missing ones itself.
`openForContinuation(continuation, world, {onComplete, onCancel})`
(`lively.ide/js/debugger/ui.cp.js`) opens the debugger window.

## Interception

- In the IDE, `System.debuggerInterception` is `true` unless set before studio initialization; a
  module loaded or saved with an actual `debugger;` statement is then intercepted, and exceptions
  propagate as usual. Non-ES modules, mocha test modules and modules whose id starts with `esm:` or
  contains `/node_modules/` are not intercepted automatically.
- The System Browser's module menu entry **Toggle module debugger interception**, or `await
  module(id).setDebuggingEnabled(true)` (`module` from `lively.modules`), enables interception
  explicitly, also without a `debugger;` statement. Without rerunning the module, it wraps the
  classes and functions that the module's evaluation created for its class and function declarations
  and its default export, and the arrow functions and function expressions that only the declaration
  of a top-level variable assigns. Until the module is reloaded, its other functions run natively,
  such as object-literal methods, and a function that a workspace doit assigned runs as assigned;
  one warning names them. Until then its variables hold the wrappers, also after the toggle is off:
  `removeEventListener` with a variable does not remove a listener that it held before the toggle.
  Turned off, the module's functions run natively again; closures created while it was on skip their
  stops, or run past them with a one-time warning within a captured computation, and their
  exceptions reach their callers unchanged.
- While interception is enabled explicitly, the debugger reaches the module's variables and stops at
  exceptions. An Error that leaves a captured computation to code outside debugged code, such as an
  event handler, a timer, a workspace doit, a `then` callback (whose promise chain or `await` sees
  no rejection), a closure that the module created before the toggle or a natively running async
  function after its first `await`, opens the debugger, also where that code catches it; that code
  receives the promise of the debugger's result. So an async function with a `for…of` loop and
  without a `debugger;` statement of its own stops at each failing call that it awaits after its
  first `await`, and closing the debugger gives that `await` `undefined`: a `catch` around it does
  not run. An exception passes as natively, without a debugger, through a natively running function
  of the module, to a native caller that debugged code called, such as a built-in, and to debugged
  code that calls the function directly, also an async function.
- At an exception stop, Proceed, Retry and Step Over evaluate the throwing expression again, also in
  a later iteration of a loop: an undeclared name, a member read, a call, a destructuring, a spread,
  `in`, `instanceof` or a `throw` statement. What ran before it keeps its results, and its effects
  do not repeat. So a `throw` statement stops again, a failed call succeeds once Edit Method has
  added the missing method, a method call that failed at its method reads its receiver again, as a
  workspace evaluation may have repaired it, and the `next()` of a generator that threw answers that
  it is done. Return supplies a value instead; closing the debugger gives the caller `undefined`.
- An intercepted module runs its functions rewritten. Generators and functions with a `for…of` loop
  run natively unless they have a `debugger;` statement of their own or, nested in another function,
  `debugger` or `with` anywhere in them; the debugger interprets those and a native one that Step
  Into enters. The own exceptions of a natively running function open no debugger, and it is a
  native caller of what it calls (Native callers): where `price(item)` returns `item * 2` and stops
  for 2 and 3, `for (const item of [1, 2, 3]) total += this.price(item)` gives `'2[object
  Promise][object Promise]'` with two debuggers, an indexed `for` loop or `reduce` `12` with one.
- Rewritten code records scopes and expression results: computation-heavy code runs two to three
  orders of magnitude slower, and in Node a recursion overflows the stack after about 625 rewritten
  or 263 interpreted calls, 15 to 20 times sooner than natively. Remove `debugger;` statements after
  debugging; Lively's package sources outside tests, examples and docs have none
  (`debugger-boot-test.mjs` checks this).
- Interception applies to function bodies, not to module top-level statements; references to native
  functions taken before it was enabled stay native. A function with syntax that the debugger does
  not run, such as class syntax, `super`, `import()`, `import.meta` or a direct `eval`, runs
  natively and warns once; `run` and `runWithCapturedBindings` throw for it (`The Lively debugger
  cannot run … syntax`), and Step Into calls it natively.
- Classes are intercepted where they are defined, per call for a class in a function or a method.
  Class and object methods run from their written source, lowered as lively.classes lowers it, with
  their current line in the source pane; Step Into a `super` call enters the superclass method.
  Methods with computed keys and a few others run natively (Appendix).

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
  method.

Other built-ins, functions bound by other code and the class system are native callers (Appendix).
An async function owns its suspension: its stops open a debugger of their own while its caller
continues with its promise, which rejects with its exceptions also after a stop and Proceed or a
step, and Step Into steps over its call.

A function that a native caller calls and that stops opens a debugger window and returns the promise
of the debugger's result; the native caller continues with it (`find` takes it as a match,
`Map#forEach` visits the next entry), and closing the debugger, which abandons the computation,
resolves it to `undefined`. When the function returns a promise, also without being async, the
promise of the debugger's result settles as that one does. If the window cannot open, the module
debugger logs a warning with the error, the computation runs on as without the debugger, also past
an exception stop, and the promise receives its result or exception. While an action runs, such as a
Proceed that waits for an `await`, the debugger ignores other actions; closed meanwhile, it still
delivers the completion, or `undefined` after a new stop or a failure.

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
livelyDesktop.debugger.captureFunctionBindings(fn, names)` reads the function's `[[Scopes]]` and
returns an object of the page realm, whose objects keep their identity and whose primitives are
copies: assigning them does not change the native binding. `runWithCapturedBindings` and Step Into
use it for missing bindings.

The top-level functions and the methods of top-level classes of intercepted modules need no reader:
a name that one of them uses and that its module does not declare is a global, which the debugger
looks up when the code reads it, as natively. Step Into a top-level function of a module without
interception needs no reader either: the debugger runs its written source with the module's
variables and the globals. Interpreted code that calls a native closure with a `debugger;` statement
whose variables only the reader supplies, such as a closure of a module without interception or of
code that `new Function` compiled, waits for the reader: its native caller receives a promise.
Without the reader the call fails (`Missing closure bindings: …`), and such a getter or setter fails
also with it (`Cannot read properties of undefined`). The callers that cannot wait for a stop (Stops
that cannot wait) do not wait for the reader either, also where it is available: the request of a
synchronous generator that the debugger interprets fails with `Missing closure bindings: …` and ends
the generator, a conversion of rewritten code receives a promise (`${obj}` throws `Cannot convert
object to primitive value`), and a parameter default of an interpreted function throws a TypeError.

A fast-loaded world (the default) runs Lively's packages from freezer bundles (`fastLoad=false`
loads the modules); the debugger reads the source of a bundled module from its file and runs it with
the bundle's recorder and the module's imports. The class methods and closures of modules without
interception run from their compiled source without a current line, read-only in a bundle; Step Into
one that uses module variables, such as `remove`, `copy` or `bringToFront` of a Morph, needs the
reader and fails without it with `Missing closure bindings: …`, naming the variables or their
module.

`LIVELY_APP_FUNCTION_SCOPES=0` disables the reader. It uses NW.js's in-process `chrome.debugger`
API, opens no network debugging endpoint and exists only on the app's own pages.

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
  originals: a recursion that collects into an array that it passes down (`collect(child, out)`)
  returns after a restore only what it collected before the save.
- **Saved ids.** Objects other than morphs keep their `id` and `_rev` and stay apart from objects
  and morphs with equal ids. An object that the world holds too restores as one object with the
  world's; world loading sets its `id` to `null`, as in every world snapshot, unless the save meets
  it in the frame first. World loading gives a morph a new id, so a frame variable that holds a
  morph's id (`const id = item.id`) differs from `item.id` after a restore.
- **Saved computations.** A world saved while an `await` is pending restores it as a checkpoint
  without its operation: Proceed asks for the awaited result; a frame saved after Step Out of a call
  that returned a Promise makes the call again after a restore. Array, string, typed array, Map and
  Set iteration can be saved mid-loop: a loop over a Map or a Set continues after the last entry
  that it visited and that the collection still holds, so one that deleted and added that entry
  again skips the entries that it has not visited. A save leaves out another active native iterator
  (a generator object, an iterator such as `map.entries()`) with a warning, so a loop over it throws
  after a restore (`The restored for…of loop cannot continue …`), and a `yield*` that delegates to
  it starts the delegation again.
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
  frame's source; a closure in a method of a top-level object literal continues in the old closure
  while the module has no top-level function declarations or classes, and fails after any saved edit
  otherwise. After Restart Frame or Step Into a `super` call, the scope list shows uninitialized
  `let` and `const` bindings as ReferenceErrors; the source pane shows no current-line marker while
  it holds an unsaved draft. A Save Module whose evaluation throws writes the file all the same, so
  the next save of another edit asks whether to overwrite changes made outside the debugger.
- **Workspaces.** The first doit of a JavaScript workspace imports the workspace module and so runs
  the whole workspace text (#1841); when that text contains `debugger;`, the module is intercepted
  and this run stops there, before the doit runs its code a second time. A `debugger;` statement of
  a doit stops only in the function declarations and class methods that the doit defines, and the
  doit that calls one prints the pending promise of the call's result; in the function expressions,
  object methods and arrow functions that a doit defines and at its top level it does not stop.
- **Stepping and resuming.** Resuming adds microtasks, so the interleaving with unrelated promise
  chains can differ from native execution; the effects of each chain keep their order. Closures that
  an interpreted (resumed or stepped) frame creates stay interpreted, also generators and functions
  with a `for…of` loop; an async function runs interpreted after its first `await`. An expression
  that reads a variable before a call, as in `[n, f(), n]`, `n + f()`, a template literal, call
  arguments or `x += f()`, reads it again after a stop in that call, also the stop of Step Into, and
  sees what the call assigned. The debugger does not step into native code, nor into a generator
  object that a native generator function created before stepping; Step Into the call that creates
  it.
- **Exceptions and finally blocks.** An exception that opens the debugger (see Interception; any
  Error of a `run` computation) and that no `catch` handles stops before the `finally` blocks around
  it run, unless one of them can end with `return`, `break` or `continue`, which replaces the
  exception. Closing the debugger runs the pending `finally` blocks of every frame, innermost first,
  without stopping: a stop in them runs past with a warning, and an exception that one throws goes
  to the world's error log. Return does so for the frames above its frame and logs such exceptions
  to the console. It runs the `finally` blocks of its own frame as a `return` at its position does
  and stops again before an exception that one throws leaves the frame. After Proceed or a step, an
  exception that opens no debugger runs the `finally` blocks as natively and leaves the computation.
  The debugger then logs it as the world logs an uncaught error of an event handler (`Step Over: the
  computation threw TypeError: …`), also where the caller catches it, rejects the promise of its
  result with it and closes. A restored debugger, which has no caller, logs it as well.
- **Stops that cannot wait.** What these native callers call runs past its stops, natively or with a
  one-time warning: conversions to primitives for operators and template literals (`valueOf`,
  `toString` and `Symbol.toPrimitive` that debugged code does not call directly), parameter default
  values and computed parameter keys, and the iteration of a spread or an array pattern (also
  nested, in a catch parameter or an assignment), with the iterator methods and what the body of a
  native generator calls. A synchronous generator that the debugger interprets runs past its stops
  to its next `yield` when other code than a `next()` call of debugged code or an interpreted
  `for…of` loop requests its next value: a spread, `Array.from`, a destructuring or a natively
  running `for…of` loop. None of them waits for the desktop scope reader (Desktop scope reader).

## Appendix: edge cases

`tests/differential/known.js` lists the known differences between native and debugged runs with the
test cases that show them, the rarest of them only there. In brief, with rare cases that it does not
test:

- **Compiled source and methods.** A function whose module source lively.ast does not parse (JSX), a
  class method that only the transpiler parses and an object method that lively.ast does not read
  run from their compiled source, a function natively when that holds compiled class syntax,
  `import()`, `import.meta` or a module binding read by a computed key; a module with a `debugger;`
  statement that Babel cannot compile for debugging compiles with SWC without interception. Both
  warn, and so do the methods of a class whose source neither parses, which run natively. After a
  function or class whose body holds such syntax, also a `static {}` block or `#x in o`, the toggle
  leaves later top-level arrow functions and function expressions native without a warning, and the
  later renamed and anonymous default exports of an intercepted module do not stop. Methods with
  computed keys (`[Symbol.iterator]() {}`), whose property cannot be redefined (a frozen prototype)
  or with syntax that the debugger does not run, other than `super` and private names in class
  methods, run natively and warn; an object method with `super` runs natively without a warning. A
  function installed in place of a class method runs as it is.
- **Native callers.** Without the module debugger, which the IDE installs when the studio starts and
  lively.modules when it intercepts a module, a stop under a native caller runs past with a one-time
  warning; the callbacks of a `run` computation that native code calls later (`then`, `setTimeout`)
  run past their stops without one. Functions that rewritten code binds through
  `Function.prototype.bind.call` are native callers, except in resumed and stepped frames. The class
  system runs field initializers natively before the constructor and calls the accessors that
  debugged code reaches through `super`, which Step Into steps over: a stop in what an initializer
  calls or in a `super` getter or setter gives the initializer or the `super` read the promise of
  its result, and a `super` assignment completes before the rest of the setter runs.
- **Closures without cells.** A function literal that uses a declaration of a `switch` case, the
  name of a class expression, or a variable of the loop head or parameter list it is in gets no
  cells: its closures that native code creates run natively without stopping and are not saved, and
  a class whose methods use such a variable runs natively and warns.
- **Reflection.** Rewritten async functions have no `AsyncFunction` tag; interpreted generators are
  debugger objects (`[object Object]`, another prototype); debugged functions carry helper
  properties (enumerable `isInterpretableFunction` and `ast`, non-enumerable `_cachedAst`, …), and a
  parameter named like the frame state of its rewritten function (`__0`, `__1`, …) holds that state.
  A closure of debugged code returns its written source from `toString`, from which lively.bindings
  recreates converters; in a module without interception it returns its compiled source. Proxy `get`
  and `set` traps do not run for accessors of debugged code, and property reads and assignments of
  interpreted frames also run `getOwnPropertyDescriptor` and `getPrototypeOf` traps. Error stacks
  name `eval at evaluateInGlobalScope` for rewritten frames, and the stack of an error that the
  top-level code of any module throws holds frames of lively.modules (`evaluateOwnSource`); an
  interpreted call of a non-function names the value (`1 is not a function`).
- **`this`, `new.target` and strictness.** A plainly called top-level function (`f()`) receives
  `globalThis` as `this` in debugged code, the recorder in compiled code; a top-level arrow function
  of an intercepted module reads `this` as `globalThis` where it runs rewritten. Arrow functions in
  resumed or restored frames read `new.target` as `undefined`. A function that the debugger compiles
  from its own source (the function that `run` receives, one created outside debugged code that Step
  Into enters and the functions nested in it, a closure of a natively running function of an
  intercepted module) is strict only with its own `'use strict'`.
- **Modules.** Compiled module code keeps variables named like some globals out of the recorder
  (`escape`, `atob`, `fetch`, `self`, `closed`, `performance`, …, in the browser also `URL`,
  `TextEncoder`, `Request`, `Response`): Step Into a function of a module without interception that
  uses one reads the global. A module compiled for debugging records them, except `System`, which
  debugged code reads as the module system, and `undefined`, whose functions run natively and warn;
  after the toggle, functions that use one run natively and warn until the module is reloaded. If
  the module's evaluation assigns a function after a top-level `await` while a workspace doit runs
  in the module, the toggle counts the function as the doit's (a doit whose `onEndEval` throws never
  ends for the toggle): it runs natively, and the warning names it. A function that other code
  defines in the module (`module(id).define`) during its top-level `await` counts as the module's
  own, and the toggle runs its declaration's source. After a save whose evaluation throws before it
  assigns a top-level arrow function or function expression, the toggle runs the function's new
  source in place of the earlier function that the variable still holds. While interception applies,
  a `fastLoad=false` world downloads a module whose source or id mentions the word `debugger` at
  every load.
- **Stepping.** A stopping setter of debugged code that a destructuring target assigns (`[o.p] =
  items`, in an intercepted module also `({ a: o.p } = src)`) runs and stops again at each Proceed
  or step. A step that passes an exception to a caller or out of the computation leaves open the
  `for…of` iterators that the exception leaves (a generator's `finally` block and an iterator's
  `return()` do not run); Proceed closes them. An interpreted `for…of` loop whose head pattern
  throws (`const { name }` for a `null` element) leaves its iterator open as well; a rejected
  `await` in its head pattern, or an exception there after a stop, ends the loop without an error
  (`for (const { name, data = await load(name) } of items)`). In rewritten code, a stop in what a
  parameter pattern reads, such as a getter or the body of a native generator that an array pattern
  iterates, ends the pattern: after resuming, the function's body does not run and its caller
  receives the value of the stopped call; a stopping getter that an object spread reads in a literal
  with accessors of its own runs twice; after a stop under a nested pattern with a computed key
  (`const { [k]: { s } } = o`), resuming reads the outer property again, Step Into at every step.
  Resuming after an `await` or a stop in a default value of an array pattern iterates the pattern's
  value again, so with a one-shot iterator such as a generator the elements from that default on
  receive later values or `undefined` (`const [a, b = await f(), c] = gen()`). Resuming after a stop
  in a catch parameter default or getter (`catch ({ b = d() })`) throws a ReferenceError. In
  rewritten code, an exception of another operation, such as arithmetic on a BigInt and a number or
  a read of a `let` binding before its declaration, stops at the expression that completed last
  before it, or at the function's first statement: outside of a loop Retry continues after that
  expression, in a loop it evaluates that expression again. In a
  function that the debugger interprets, a `continue` without label inside a labelled loop ends the
  function with `undefined`, also without a stop; `continue` with the loop's label continues it.
- **Saving.** Not saved: timers, sockets, OS handles, symbol-keyed properties, properties whose
  getter throws and the frozen or sealed state of objects. Accessor properties restore as data
  properties (a getter that stops, or with interception enabled explicitly one that throws, opens a
  debugger during the save, and its value is left out); template objects restore as copies like
  arrays, undefined array elements as `null`, instances of classes defined in functions as plain
  `Object`s, and instances of module classes gain an own `_state` property, which rest, spread and
  `Object.keys` see. Dates, regular expressions (with `lastIndex`), Number, String and Boolean
  objects, ArrayBuffers, DataViews and typed arrays are saved by value in every snapshot, without
  their own properties; references to one instance share it, while views of one ArrayBuffer restore
  with buffers of their own. Loading copies that a lively.bindings connection of a `signal` joins
  fires the connection once with `undefined`. A frame saves only the computed values of the
  statements that contain its position; a stop deep in a recursion saves completely, but data nested
  more than 100 properties from the snapshot root refuses the save (`Stopping serializer`), and a
  saved `System.get('@lively-env')` makes the snapshot very large. A frame of a function with a
  BigInt literal cannot resume after a restore; in a restored rewritten frame, a closure that a
  parameter default creates indirectly (`g = wrap(() => a)`) is `undefined`. A restored stop in an
  async generator that `for await` consumes yields its last value again. Proceed from a restored
  stop in a function constructor called with `new` (`function P () { …; debugger; }`) stops again
  and gives no instance of `P`; class constructors restore correctly.

## Tests

With a running server (`./start-server.sh`), `node --dns-result-order ipv4first scripts/test.js
lively.context` runs the core suites in a browser world, `scripts/test.js lively.ide` the lively.ide
suites, among them the UI suites `lively.ide/tests/js/debugger-*-test.js`; the module loader suites
are `lively.modules/tests/debugger-*`. In Node, `npm test` in `lively.context` runs the core suites,
`node lively.app/scripts/test-function-scopes.mjs` the desktop scope reader, and
`tests/differential-test.js` compares native and debugged runs of `tests/differential/`.
