# lively.context [![Build Status](https://travis-ci.org/LivelyKernel/lively.context.svg)](https://travis-ci.org/LivelyKernel/lively.context)

Rewriting JavaScript code to introduce first-class contexts and tools to manipulate those contexts (at runtime)

## The Lively debugger

`run(fn, registry, args, mapping)` (`lib/stackReification.js`) executes a rewritten
version of `fn` natively, or interprets `fn` when it is a generator or contains a `for…of`
loop. The rewritten code records scopes, the current AST node and computed expression
results; a `debugger` statement or an exception unwinds through
`UnwindException`, and `Continuation.fromUnwindException` turns the recorded state into
interpreter `Frame`s. A `Continuation` continues in the AST interpreter (`lib/interpreter.js`):
`resume()` takes no arguments; `stepOver()`, `stepInto()`, `stepOut()`, `runToLine(line)`,
`returnFrom(value)`, `restartFrame()` and `applySavedMethod()` take an optional `{frame}`. Each
returns a suspended `Continuation`, the completion value, or a Promise of either. `mapping`
supplies closure bindings (`mapping.this` the receiver); `runWithCapturedBindings` supplies the
missing ones itself. The debugger window (`lively.ide/js/debugger/ui.cp.js`,
`openForContinuation(continuation, world, {onComplete, onCancel})`) shows the stack, the scopes,
the original module source and a workspace, while the world keeps running.

### Interception

- In the IDE, `System.debuggerInterception` is `true` unless it is set before studio
  initialization. A module loaded or saved with an actual `debugger;` statement is then
  intercepted: calling its functions normally, from buttons or callbacks, stops at the
  statement and opens the debugger. Exceptions propagate as usual. Non-ES modules, mocha test
  modules and modules whose id starts with `esm:` or contains `/node_modules/` are not
  intercepted automatically: their `debugger;` statements do not stop.
- The System Browser's module menu entry **Toggle module debugger interception**, or
  `await module('my-project/file.js').setDebuggingEnabled(true)` (`module` from
  `lively.modules`), enables interception explicitly, also for a module without a `debugger;`
  statement. It wraps the current definitions without rerunning the module, except a class whose
  methods use variables of a block or a function around it, which runs natively and warns until
  the module is reloaded; the debugger reaches the module's variables and also opens on uncaught
  exceptions while the module is on the captured stack. When interception is turned off, the
  module's functions run natively again; closures created while it was on skip their stops, or
  run past them with a one-time warning while a captured computation runs, and their exceptions
  reach their callers unchanged.
- An intercepted module runs its functions rewritten, not only those with a `debugger;`
  statement. Generators and functions with a `for…of` loop run natively: a module function
  unless it contains a `debugger;` statement of its own, a nested one unless a `debugger` or
  `with` statement appears anywhere in it. The debugger interprets the others, and a call of a
  native one that Step Into enters. A nested native one reads and assigns the variables of the
  frames around it. A function that runs natively is a native caller of the functions it calls
  (see Native callers); an exception that its own code throws does not open the debugger.
  Closures in parameter default values share the parameters with the body and the debugger, but
  do not see the var, function, let and const declarations of the body; a var of the body named
  like a parameter is a variable of the body that starts with the parameter's value. A saved
  frame restores these closures with the var and parameter bindings they share.
- The rewritten code records its scopes and expression results, which costs time in
  proportion to the work a function does: a computation-heavy function runs two to three orders
  of magnitude slower than natively. Remove `debugger;` statements after debugging; Lively's
  package sources outside tests, examples and docs have none
  (`lively.modules/tests/debugger-boot-test.mjs` checks this).
- Interception applies to function bodies, not to module top-level statements. References to
  native functions taken before interception was enabled stay native. A function that
  contains syntax the debugger does not run runs natively and warns once: class syntax (also
  fields and private names), `super`, `import()`, `import.meta`, a direct `eval`, or, in a
  function with simple parameters and no `'use strict'` directive of its own, a use of the
  elements of `arguments` together with an assignment to a parameter or an element of
  `arguments`. A function whose module source lively.ast does not parse, such as JSX, is
  compiled from its compiled source; it runs natively and warns too when that contains the
  compiler's output for such syntax (a lowered class, `import()` or `import.meta`, or a module
  binding that the recorder reads by a computed key). `run` and `runWithCapturedBindings` throw
  `The Lively debugger cannot run … syntax` for such a function, and Step Into calls it
  natively. Babel compiles intercepted modules; a module with a `debugger;` statement that Babel
  cannot compile for debugging is compiled by SWC, runs without interception and warns.
- Class declarations and expressions are intercepted where they are defined, a class in a
  function, an arrow function or a method on each call, with the variables of that call. The
  debugger runs a class or object method from its source as written, lowered as lively.classes
  lowers it (`super`, private names and the result of a constructor that calls `super(…)`): the
  source pane shows the method's current line and opens the closures it creates in its module,
  and Step Into steps over the helpers of the lowered code, so a `super` call enters the
  superclass method in one step. A method of a class that only the module's transpiler parses,
  such as one with JSX, and an object method that lively.ast does not read run from their
  compiled source. A method with syntax that the debugger does not run, other than `super` and
  private names in a class method, runs natively and warns, and so do the methods of a class
  whose source neither lively.ast nor the transpiler parses, class methods with computed keys,
  such as `[Symbol.iterator]() {}`, and methods whose property cannot be redefined, such as
  those of a frozen prototype. An object method with `super` runs natively without a warning; a
  function that other code installs in place of a class method runs as it is.

### Native callers

A native caller, an uninstrumented function or a built-in, is the boundary of a captured
computation. Calls that debugged code makes through `call`, `apply`, `Reflect.apply`,
`Reflect.construct` or a function that it bound with `.bind` to a debugged function, the getters
and setters of debugged code, the constructor of a class whose instance debugged code creates
with `new`, and the callbacks of the Array methods `sort`, `filter`, `forEach`, `some`, `every`,
`map`, `reduce` and `reduceRight`, which have rewritten versions while a captured computation
runs and interpreted versions in resumed and stepped frames, stay in the computation; Step Into
such an Array call enters its first callback, and Step Out of the callback stops in the frame of
the method. A class constructor that stops gives `Reflect.construct` and a `new` in native code
the promise of the instance. The class system runs the field initializers natively before the
constructor and calls the getters and setters that debugged code reaches through `super`, which
Step Into steps over: a stop in what a field initializer calls, or in a `super` getter, gives
the initializer or the expression the promise of its result. Other built-ins and functions bound
by other code are native callers, and so are functions that rewritten code binds through
`Function.prototype.bind.call`; a resumed or stepped frame that binds them that way keeps their
calls in the computation. An async function
owns its suspension: debugged code that calls it receives its promise and continues at the
function's first `await`, as natively, and the function's stops are stops below a native caller:
they open a debugger of their own, and Step Into steps over its call.

The IDE installs the module debugger when the studio starts, lively.modules when it intercepts a
module. A function that a native caller calls and that completes keeps its synchronous result.
One that stops opens a debugger window and returns a promise of the result the debugger
eventually completes with, and the native caller continues with that promise: `find` takes it as
a match, `Map#forEach` visits the next entry. Without the module debugger, the stop runs past
with a one-time warning, and a callback of a `run` computation that native code calls later, as
`Promise.then` and `setTimeout` do, runs past its stops without one. Closing the debugger
abandons the computation and resolves that promise to `undefined`. While an action runs the
computation, e.g. a Proceed waiting for an `await`, the debugger ignores other actions; closed
meanwhile, it still delivers a completion, and a new stop or a failure resolves the promise to
`undefined`.

Some native callers cannot wait for the debugger: conversions to primitive values for
operators and template literals (`valueOf`, `toString` and `Symbol.toPrimitive` that debugged
code does not call directly), the calls of parameter default values and computed parameter
keys, which run before the frame of their function exists, and the iteration of a spread in an
array literal or in the arguments of a call or `new`, or of an array pattern of a declaration,
an assignment or a catch parameter (also nested, in an object pattern or with a default value),
which calls iterator methods and what the body of a native generator calls. What they call does
not stop but runs past its stops, natively or with a one-time warning. A synchronous generator
that the debugger interprets runs past its stops to its next `yield` when code other than a call
of debugged code or an interpreted `for…of` loop requests its next value: a spread,
`Array.from`, a destructuring or a `for…of` loop that runs natively.

### Retained runtime closures

Intercepted modules record their function literals with their original source locations and
with live cells of the variables around them that they read or assign; module variables stay in
the module's recorder, and debugged code, rewritten, interpreted or in a restored frame, assigns
them through the module, as compiled module code does: importers of an exported variable see the
new value. Debugger assignments update the native binding and every sibling closure, `const` and
declaration timing keep JavaScript semantics, and the source pane shows a closure inside its
factory. A function literal gets no cells when it uses a `let`, `const`, `class` or function
declaration of a `switch` case, the name of a class expression, or, inside a loop head or a
parameter list, a variable that this head or list declares: a closure that native code creates
from it runs natively without stopping, and snapshots leave it out; a class whose methods use
such a variable runs natively and warns.

Closures that debugged code creates, rewritten or interpreted, are saved as interpreted closures
of their frames while a debugger holds the computation that created them, also those it created
before it stopped: from the stop that opens the debugger, or a `run` that returns a stopped
continuation, until an action completes the computation or the debugger closes; a restored
debugger holds its computation again. Otherwise snapshots leave them out, as natively, unless
their module retains runtime closures. Retaining them, and the closures that native code
creates, is opt-in per module: set `module(id).retainRuntimeClosures = true` before loading or
reloading it; the module then also records cells without interception. This costs compilation
time (a module with a function inside a function, a block, a loop or a catch clause compiles
with Babel instead of SWC), closure creation time and memory, and every snapshot contains the
captured values; enable it only for modules whose captured state should be saved.

### Desktop scope reader

The lively.next desktop app reads the bindings of a native closure that has no retained cells:
`await livelyDesktop.debugger.captureFunctionBindings(fn, names)` evaluates CDP `Runtime`
commands on the function's `[[Scopes]]` and returns an object of the page realm.
`runWithCapturedBindings` and Step Into use it for missing bindings. Objects keep their
identity; primitives are copies, so assigning them does not change the native binding. Step Into
a top-level function of a module that lively.modules loaded without interception needs no
reader: the debugger records it with its module and runs its written source with the module's
variables. So does Step Into a top-level function of a module of a freezer bundle, from which a
fast-loaded world (the default; `fastLoad=false` loads the modules instead) runs Lively's own
packages: the debugger reads the written source from the module's file and binds the variables in
the bundle's recorder and the module's imports. The class methods and closures of such modules run
from their compiled source: Step Into one that uses module variables needs the reader, and such a
method shows no current line. A method of a bundled class shows its compiled source, read-only;
the error of a step that lacks module variables names their module.

`LIVELY_APP_FUNCTION_SCOPES=0` disables the reader. For each read the app's background page
attaches NW.js's in-process `chrome.debugger` API to the calling page and detaches afterwards;
reads take turns, every `chrome.debugger` call and inspector command fails after 4 s, and the
manifest's `--silent-debugger-extension-api` hides Chromium's "started debugging this browser"
bar. The app opens no network debugging endpoint; tools that drive it over CDP pass
`--remote-debugging-port` when they launch it. The reader exists only on the app's trusted pages
(the desktop HTTP origin, the landing page and the loading screen) and rejects a call once the
window shows another document. These pages already reach Node through the desktop app, so the
reader is no boundary between them and Node: it reads the scopes of any function they pass, Node
functions included.

### Limits

- **Reflection.** Rewritten async functions are ordinary `Function`s: they have no
  `AsyncFunction` tag or constructor. Generators that the debugger interprets are objects of the
  debugger: their `Object.prototype.toString` is `[object Object]`, their prototype differs from
  the native one, and they are no instances of their function. Interpreted functions carry
  enumerable helper properties, such as `isInterpretableFunction` and `ast`; closures that
  rewritten code creates carry non-enumerable `_cachedAst`, `_cachedScopeObject` and
  `livelyDebuggingEnabled` and the symbol `lively-debug-saves-closure`. The `toString` of such a
  closure returns its source as written in the module (for a method or accessor, from its
  `async`, `*`, `get` or `set` and key on), from which lively.bindings recreates converters; the
  same closure of a module that is not intercepted returns its compiled source, and a restored
  closure the source of its wrapper. The interpreter calls the accessors of debugged code
  itself, so a Proxy's `get` and `set` traps do not run for them, while its descriptor and
  prototype traps do; other accessors run natively, through the traps.
- **Strict and sloppy code.** Rewritten code keeps the `'use strict'` directive of a function as
  written (a directive with escapes, such as `'use\x20strict'`, is none): the function and the
  functions nested in it are strict. The interpreter treats a function as strict with a
  directive of its own or of a function around it that the debugger rewrote with it, which keeps
  its receiver as it is, makes an undeclared assignment throw a ReferenceError and a failing
  write or delete a TypeError, and keeps `arguments` apart from the parameters. A function that
  the debugger compiles from its own source, such as the function that `run` receives, one
  created outside debugged code that Step Into enters, or a closure that a natively running
  function of an intercepted module creates, is strict only with a directive of its own, and so
  are the functions nested in one that Step Into enters. Rewritten and interpreted code bind the
  block function declarations of sloppy functions as variables of that function too (Annex B),
  but not one named like the simple parameter of a catch clause around it. Arrow functions in
  resumed or restored frames read `new.target` as `undefined`.
- **Module code.** A top-level function that debugged code of its module calls plainly, as
  `f()`, receives `globalThis` as `this`; compiled module code passes the module's recorder.
  While lively.modules holds no source of a module, debugged code that assigns a variable named
  like another variable's renamed export (`export { other as name }`) also updates that export.
- **Stepping and resuming.** Resuming adds microtasks, so the interleaving with unrelated
  promise chains can differ from native execution; the effects of each chain keep their order.
  Closures that an interpreted (resumed or stepped) frame creates stay interpreted, also
  generators and functions with a `for…of` loop. In such frames, the debugger stops at an
  exception that no `catch` handles even where a `finally` block around it returns. The debugger
  does not step into native code, nor into a generator object that a native generator function
  created before stepping; Step Into the call that creates it. Step Into a call in `x += f()`
  reads the variable `x` after the call, not before as natively and for a member target; Step
  Into an array-pattern assignment to a throwing setter, as in `[o.p] = items`, enters the
  setter at every step and calls the iterator's `return()` each time. In rewritten code, the
  array pattern of a parameter iterates its argument as part of the computation: a stop in what
  that iteration calls, such as in the body of a native generator, ends that generator; after
  resuming, the body of the function does not run and its caller receives the value of the
  stopped call. Resuming after a stop in a default value of a destructured catch parameter, as
  in `catch ({a, b = d()})`, throws a ReferenceError.
- **Saved values.** A saved frame refers to the classes and the top-level and imported functions
  that their modules hold, and to the prototypes of such classes, through their module binding.
  Other functions, such as built-ins (`const max = Math.max`), bound functions, Promise
  resolvers, closures of computations that no debugger holds, functions that native code created
  and the own name of a function that `run` received, restore as undefined; the save warns once
  for each, naming the variable, receiver or argument that holds it ("Lively debugger: the
  variable max of a saved frame holds the function max, which is not saved …"). Values that a
  snapshot cannot hold or restore, such as events, DOM nodes, Promises, URLs, BigInts and
  objects whose snapshot throws (a Proxy with throwing traps), restore as undefined too, with
  one warning per reason that names their path ("[lively.serializer2] … is not saved (an
  instance of PointerEvent) …"). Timers, sockets and OS handles are not saved, nor are
  properties whose getter throws and symbol-keyed properties. Accessor properties restore as
  data properties: the save reads them, and when a getter stops, a debugger opens during the
  save and the value is left out. Arrays and template objects are saved by value, so each
  reference restores as a copy of its own, and an instance of a class defined in a function
  restores as a plain `Object`. A frame keeps every variable of its scopes but only the computed
  values of the statements that contain its position; a saved environment object, such as
  `System.get('@lively-env')`, makes the snapshot very large. `serialize` throws a TypeError for
  a closure that snapshots leave out as its root.
- **Saved computations.** A world saved while an `await` is pending restores it as a checkpoint
  without its operation: Proceed asks for the awaited result. A frame of a function with a
  BigInt literal cannot be resumed after a restore. In a restored rewritten frame, a closure
  that a parameter default creates other than directly, as in `g = wrap(() => a)`, is
  `undefined`, and the closures of parameter defaults read a var of the body named like their
  parameter. A frame variable named `_rev` is not saved: after a restore, reading it throws a
  ReferenceError. Array and string iteration can be saved mid-loop; saving an active native
  iterator without a serializable cursor fails.
- **Classes.** In a debugged class method, `super.m?.()` throws a TypeError where `m` is
  missing; compiled code returns `undefined`. A closure in a scope of a method of a class that
  its module recorder does not hold by its name, such as a class defined in a function, a mixin
  or an anonymous class expression (`export const E = class {…}`, which the warning names
  `__lively_class__`), is left out of snapshots, and the first one of each class warns. Saving a
  debugger with a frame in a method of such a class, or a retained runtime closure of such a
  class that uses `super`, throws `Cannot save super callback: declaring class … has no stable
  module reference`.
- **Editing.** Apply Saved Method and Restart Frame take the saved method of the frame's
  receiver or, for a top-level function, the function that its module recorder holds under its
  name; the status line tells whether the frame continues or restarts in the saved source. Apply
  Saved Method continues in saved source only if the executed code, the arguments, the
  expressions the frame has already computed and the `let`, `const` and function declarations of
  the blocks around the current statement are unchanged; otherwise it asks for Restart Frame
  ("Executed code or arguments changed.", "A computed expression changed." or "The let, const or
  function declarations of a block around the current statement changed; …", each followed by
  "Restart Frame to apply this edit."). A closure has no saved version: when its module has been
  evaluated again without the source of the closure as the frame runs it, both actions fail
  ("The debugger cannot find the saved source of the selected frame, …"); for a closure in a
  method of a top-level object literal, they continue in the old closure while the module has no
  top-level function declarations or classes, and fail after any saved edit of the module
  otherwise. Restart Frame repeats the effects of the statements it runs again. After Restart
  Frame or Step Into a `super` call, the scope list shows the `let` and `const` bindings of the
  frame as ReferenceErrors until they are initialized. The source pane shows no current-line marker while it holds an unsaved draft.
- **Workspaces.** The first doit of a JavaScript workspace imports the workspace module and so
  runs the whole workspace text (#1841); when that text contains `debugger;`, the module is
  intercepted and this run stops there, before the doit runs its code a second time. Doits stop
  only in such a workspace, at `debugger;` statements in function declarations and class
  methods, and print the pending promise of the call's result; function expressions, object
  methods, arrow functions and the top level of a doit do not stop.

### Tests

With a running server (`./start-server.sh`), `node --dns-result-order ipv4first scripts/test.js
lively.context` runs the core suites in a browser world; the UI suites are
`lively.ide/tests/js/debugger-*-test.js` (`scripts/test.js lively.ide`) and the module loader
suites `lively.modules/tests/debugger-*`. In Node, `npm test` in `lively.context` runs the core
suites, and `node lively.app/scripts/test-function-scopes.mjs` the desktop scope reader.
`tests/differential-test.js` compares native and debugged runs of the scenarios in
`tests/differential/`; `tests/differential/known.js` lists the documented differences.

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

Closing a debugger abandons its computation; completed effects remain.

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
