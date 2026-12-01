# lively.context [![Build Status](https://travis-ci.org/LivelyKernel/lively.context.svg)](https://travis-ci.org/LivelyKernel/lively.context)

Rewriting JavaScript code to introduce first-class contexts and tools to manipulate those contexts (at runtime)

## The Lively debugger

In the IDE, calling a function of a module that contains a `debugger;` statement, from a button, a
callback or a workspace, stops at the statement and opens a debugger window with the stack, the
scopes, the module source and a workspace, while the world keeps running; the first window of a
session takes about 15 to 25 seconds to open, as the IDE loads the debugger; while a window opens or
is open, later calls of its function run past its stop (Native callers). A thrown Error opens it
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
2. In the debugger workspace (F2), evaluate `this.count`, `amount` and `typeof amount`: `0`, `'1'`
   and `'string'`. The string step is the bug. The workspace sees the frame's scopes and the module
   variables and imports that the frame's function uses.
3. Evaluate `amount = Number(amount)`, **Step Over**, then **Proceed**: the count is `1`.
4. Click **Increment**, change `var amount = this.step;` to `var amount = Number(this.step);`
   in the source pane, save with Ctrl-S (Command-S on macOS) and close the debugger, which
   abandons the suspended call. Click **Increment** again: the same counter runs the saved
   method; Proceed to `2`.
5. Click **Increment** and save `var amount = Number(this.step) * 2;`. **Apply Saved Method**
   refuses because the changed statement already ran; **Restart Frame** reenters the saved
   method on the same receiver at its first statement. Proceed to the `debugger` statement,
   where `amount` is `2`, and Proceed again: the count is `4`.
6. Click **Increment**, add `decrement () { this.count -= 1; this.updateCount(); }` to the class and
   save. Evaluate `this.decrement()` in the workspace: the count is `3`. Proceed: `5`.
7. Click **Increment**, evaluate `this.pause = false` and Proceed: later increments do not stop.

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

Saving the world while the debugger is open saves the frames, program counters, computed results,
receiver, shared closure cells, workspace variables and unsaved source drafts. Reopened, also from
another origin of the desktop server, Proceed continues the saved computation without repeating
completed statements. The constructor created `account.charge` and `account.readRate` in a
computation that completed before the debugger opened, so a restored world has neither unless the
module retains runtime closures; the saved `charge` frame proceeds.

## Interception

- In the IDE, `System.debuggerInterception` is `true` unless set before studio initialization; a
  module loaded or saved with an actual `debugger;` statement is then intercepted, and exceptions
  propagate as usual. Non-ES modules, mocha test modules and modules whose id starts with `esm:` or
  contains `/node_modules/` are not intercepted automatically.
- The System Browser's module menu entry **Toggle module debugger interception**, or `await
  module(id).setDebuggingEnabled(true)` (`module` from `lively.modules`), enables interception
  explicitly, also without a `debugger;` statement. Without rerunning the module, it wraps the
  classes (including inline `get`/`set` accessors of `static get properties ()`, unwrapping
  `enforceNumericConstraints`) and functions of its class and function declarations and its default
  export, and the arrow functions and function expressions that only the declaration of a top-level
  variable assigns. Until the module is reloaded, its other functions, such as object-literal
  methods and managed-property accessors built dynamically or capturing locals of `properties ()`,
  run natively, and a function that a workspace doit assigned runs as assigned; one warning names
  them.
- Turned off, the module's functions run natively again; closures created while it was on skip their
  stops, or run past them with a one-time warning within a captured computation, and pass on their
  exceptions unchanged. Turned on again, they intercept again, except closures created while it was
  off. The module's variables hold the wrappers until a reload: `removeEventListener` with a
  variable leaves a listener that it held before the toggle.
- Intercepted functions, methods and instances from before a reload or an unload, and the closures
  that they create, follow the module's last setting, also after later reloads and unloads; until
  the module has one, they keep the interception of their own evaluation, such as stops at
  `debugger;` statements that the current source lacks. `module(id).reload()` passes the setting of
  the current code on to the new code, while a package reload, which a lively.project save with a
  git remote runs, and an import after an unload start it without one, as a first load does. The
  System Browser's toggle sets the opposite of the current code's state: where the earlier code
  intercepts and the new code does not, its first use reports `enabled` and a second turns both off.
- While interception is enabled explicitly, the debugger also stops at exceptions. An Error that
  leaves a captured computation to code outside debugged code opens the debugger, also where that
  code catches it. Such code is, for example, an event handler, a timer, a workspace doit, a `then`
  callback (whose promise chain or `await` sees no rejection), a closure that the module created
  before the toggle or a natively running async function after its first `await`; it receives the
  promise of the debugger's result, which closing the window resolves to `undefined` without running
  a `catch` around an `await` of it. An exception passes without a debugger through a natively
  running module function to a native caller that debugged code called or ran, such as a built-in or
  a property setter, and to debugged code that calls the function directly, also an async one.
- At an exception stop, Proceed, Retry and Step Over evaluate the throwing expression again, also in
  a later iteration of a loop: an undeclared name, a member read, a call, a destructuring, a spread,
  `in`, `instanceof` or a `throw` statement. Its operands run again with the calls in them
  (`pick(items).label.toUpperCase()` calls `pick` again), while what ran before it keeps its
  results. So a `throw` statement stops again, a failed call succeeds once Edit Method has added the
  missing method, and a workspace repair reaches the receiver of a failed method call. An import or
  function that Save Module adds reaches the frame through Apply Saved Method or Restart Frame, not
  Retry. Return supplies a value instead; closing the debugger gives the caller `undefined`.
- An intercepted module runs its functions rewritten. Generators and functions with a `for…of` loop
  run natively unless they have a `debugger;` statement of their own or, nested in another function,
  `debugger` or `with` anywhere in them; the debugger interprets those and a native one that Step
  Into enters. The own exceptions of a natively running function open no debugger, and it is a
  native caller of what it calls (Native callers): where `price(item)` returns `item * 2` and stops
  for 2 and 3, `for (const item of [1, 2, 3]) total += this.price(item)` gives `'2[object
  Promise]6'`, as the call for 3 runs past the stop whose debugger is open, an indexed `for` loop or
  `reduce` `12`, each with one debugger. A call that runs past 100,000 stops ends with an Error.
- Rewritten code records scopes and expression results: computation-heavy code runs 100 to 1,000
  times slower, and a recursion overflows the stack 15 to 25 times sooner than natively: in Node
  after about 625 rewritten or 263 interpreted calls, in the browser after about 490 to 585 or 243.
  The checks of a call from outside into debugged code, which read the receiver's prototype chain
  for a conversion, add about 20 % to one without arguments, such as a getter read, with one class
  level and 40 to 45 % with ten; a call of code from before a reload takes 10 to 15 % longer than
  one of the current code, a third longer while it runs natively. Inside a computation, telling an
  accessor from a native caller's call reads every property along the chain for a function not on
  it, called with an object receiver and at most four arguments, such as `listener.call(this,
  value)` in a native setter or a lively.classes wrapper of a debugged `set` or `defaultSetter`:
  about 85 µs for 500 properties. Remove `debugger;` statements after debugging; Lively's package
  sources outside tests, examples and docs have none (`debugger-boot-test.mjs` checks this).
- Interception applies to function bodies, not to module top-level statements; references to native
  functions taken before it was enabled stay native. A function with syntax that the debugger does
  not run, such as class syntax, `import()`, `import.meta` or a direct `eval`, runs natively and
  warns once; `run` and `runWithCapturedBindings` throw for it (`The Lively debugger cannot run …
  syntax`), and Step Into calls it natively and steps over a `new` of any class.
- Classes are intercepted where they are defined, per call for a class in a function or a method.
  Class and object methods run from their written source, lowered as lively.classes lowers it, with
  their current line in the source pane; Step Into a `super` call enters the superclass method,
  which a frame that continues in the arguments of a `super(…)` or `super.m(…)` call looks up again,
  also after a restore. Class methods with computed keys and a few others run natively (Appendix).

## Native callers

A native caller, an uninstrumented function or a built-in, is the boundary of a captured
computation, also where an operation of debugged code runs it, such as a property setter of
lively.morphic, which calls `onChange` of the morph and `onSubmorphChange` of its owners, or one
that lively.bindings installs to update the connections from a property, each inside a
`try`/`catch`. A function that a native caller calls and that stops opens a debugger window of its
own, without the frames around the native caller, and returns the promise of the debugger's result,
which closing the window resolves to `undefined`: `find` takes it as a match, `instanceof` as
`true`, `Map#forEach` visits the next entry, the setters go on with the next hook or connection, and
an Inspector whose read of a getter opens the window shows `[object Promise]`. The exceptions of the
function reach the native caller as they are; when it returns a promise, also without being async,
the debugger's promise settles as that one does. From the opening of a stop's window until its
computation ends, native callers' later calls of the function whose call opened it, of any receiver,
closure or generator object, also from that computation after Proceed, run past that stop, at 80 to
175 µs per call, with a status message at most every 5 s per window that names the stopping function
(`get`, `<anonymous>`): the renderer reading a stopping `fill` getter in each frame, a timer, a
tooltip, a click or a workspace doit opens one window, and only its first call receives a promise; a
redraw that a debugger window forces outside the render loop can receive one and leave an unhandled
`TypeError` (`fill.toP3ColorString is not a function`) in the page. Earlier calls, as of a hook that its assignment calls again before its stop, other functions' calls
and each stop of an async function that debugged code calls directly open windows of their own.

What debugged code calls or runs itself stays in the computation, also through `call`, `apply`,
`Reflect.apply`, `Reflect.construct` or a function it bound to a debugged one: the getters, setters
and proxy traps of debugged code that its operations run, also for `const { a } = o`, `o.handler()`
or `{ ...o }`; the constructor of a class that it instantiates (a constructor that stops gives
`Reflect.construct` and a `new` in native code the promise of the instance, on which `part()` throws
for a ViewModel); and the callbacks of the Array methods `sort`, `filter`, `forEach`, `some`,
`every`, `map`, `reduce` and `reduceRight` it calls, which the debugger runs in its own versions:
Step Into such a call enters its first callback, and Step Out of the callback stops in that
version's frame. Other built-ins, the Array methods that other code calls, functions bound by other
code and the class system are native callers (Appendix). An async function owns its suspension: its
stops open a debugger of their own while its caller continues with its promise, which rejects with
its exceptions also after a stop and Proceed or a step, and Step Into steps over its call.

In rewritten code, an uninstrumented accessor that debugged code runs outside the callbacks of these
Array methods keeps in the computation the debugged getters that it reads, unless shadowed during a
member assignment of their key, and the unshadowed debugged setters that it assigns, also through
`signal` of lively.bindings or an uninstrumented `onChange` hook. Their stops unwind through the
uninstrumented code, whose rest does not run, and a `catch` there receives stops and exceptions as
`[UNWIND] …` objects. So a connected property's class getter stops with the reading frame, but its
read for an assignment by lively.bindings and the class setter are native callers' calls.

## API

`run(fn, registry, args, mapping)` (`lib/stackReification.js`) runs a rewritten version of `fn`, or
interprets `fn` when it is a generator or contains a `for…of` loop; a `debugger` statement or an
exception unwinds through `UnwindException`, which `Continuation.fromUnwindException` turns into
interpreter `Frame`s (`lib/interpreter.js`). A `Continuation` has `resume()` and, with an optional
`{frame}`, `stepOver()`, `stepInto()`, `stepOut()`, `runToLine(line)`, `returnFrom(value)`,
`restartFrame()` and `applySavedMethod()`; each returns a suspended `Continuation`, the completion
value, a `ThrowCompletion` whose `error` the computation throws to its caller, a `ReturnCompletion`
whose `value` is the thenable that the computation returns, or a Promise of these. `abandon(report)`
abandons the computation as closing its debugger does; `report` receives the exceptions of its
`finally` blocks. `mapping` supplies closure bindings (`mapping.this` the receiver);
`runWithCapturedBindings` supplies the missing ones itself. `openForContinuation(continuation,
world, {onComplete, onCancel})` (`lively.ide/js/debugger/ui.cp.js`) opens the debugger window.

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
Babel instead of SWC), closure creation time and memory, and snapshots contain the captured values.

## Desktop scope reader

The lively.next desktop app reads the bindings of a native closure without retained cells: `await
livelyDesktop.debugger.captureFunctionBindings(fn, names)` reads the function's `[[Scopes]]` and
returns an object of the page realm, whose objects keep their identity and whose primitives are
copies. `runWithCapturedBindings` and Step Into use it for missing bindings.
`LIVELY_APP_FUNCTION_SCOPES=0` disables the reader. It uses NW.js's in-process `chrome.debugger`
API, opens no network debugging endpoint and exists only on the app's own pages.

Intercepted modules need no reader for their top-level functions and the methods of their top-level
classes, nor does Step Into a top-level function of a module without interception, which runs its
written source with the module's variables and the globals. Interpreted code that calls a native
closure with a `debugger;` statement whose variables only the reader supplies, such as a closure of
a module without interception or of code that `new Function` compiled, waits for the reader: its
native caller receives a promise. Without the reader the call fails (`Missing closure bindings: …`),
and such a getter or setter fails also with it (`Cannot read properties of undefined`).

A fast-loaded world (the default) runs Lively's packages from freezer bundles (`fastLoad=false`
loads the modules); the debugger reads a bundled module's source from its file and runs it with its
imports and the bundle's recorder. The class methods and closures of modules without interception
run from their compiled source without a current line, read-only in a bundle; Step Into one that
uses module variables, such as `remove`, `copy` or `bringToFront` of a Morph, needs the reader and
fails without it with `Missing closure bindings: …`, naming the variables, also compiler helpers
of the bundle (`_object_spread$v`), or their module.

## Limits

- **Saved values.** A saved frame refers to the classes, the top-level and imported functions that
  their modules hold and the prototypes of such classes through their module binding. Other
  functions restore as undefined: built-ins (`const max = Math.max`), bound functions, Promise
  resolvers, functions native code created, the own name of a function that `run` received or of a
  named function expression, and closures of computations that no debugger holds, also those that
  callbacks of native callers create (`Array.from`, `flatMap`, …). The save warns for each that the
  frame's receiver, arguments or scopes hold; in objects they restore as undefined, in arrays as
  `null`, without a warning. Events, DOM nodes, Promises, URLs, BigInts, WeakMaps, WeakSets and
  objects whose snapshot throws restore as undefined, with a warning that names their path. A
  restored frame holds copies of the objects it held, an array a copy for each reference, while its
  module, static class fields and the native caller of the stop keep the originals: a recursion
  collecting into an array it passes down (`collect(child, out)`) returns after a restore only what
  it collected before the save.
- **Saved ids.** Objects other than morphs keep their `id` and `_rev` and stay apart from objects
  and morphs with equal ids. An object that the world holds too restores as one object with the
  world's; world loading sets its `id` to `null`, as of every object with an `id` in a world
  snapshot (a record `{ id: 'r1', … }` that a morph's property holds), unless the save meets it in
  the frame first. World loading gives a morph a new id, so a frame variable that holds a morph's id
  (`const id = item.id`) differs from `item.id` after a restore.
- **Saved computations.** A world saved while an `await` is pending restores it as a checkpoint
  without its operation: Proceed asks for the awaited result; a frame saved after Step Out of a call
  that returned a Promise makes the call again after a restore. Array, string, typed array, Map and
  Set iteration can be saved mid-loop. A save leaves out another active native iterator (a generator
  object, `map.entries()`) with a warning, so a loop over it throws after a restore (`The restored
  for…of loop cannot continue …`), and a `yield*` that delegates to it starts the delegation again.
- **Classes.** A closure in a scope of a method of a class that its module recorder does not hold by
  its name, such as a class in a function, a mixin, an anonymous class expression (`export const E =
  class {…}`, named `__lively_class__` in the warning) or one from before a reload, is left out of
  snapshots with a warning. Saving a debugger with a frame in a method of such a class, or a
  retained runtime closure of such a class that uses `super`, throws `Cannot save super callback`.
- **Editing.** Apply Saved Method and Restart Frame take the saved method (in a getter or setter
  frame, or in the `get ()` or `set (v)` of a managed property of `lively.classes`, the saved
  getter or setter, unwrapping `enforceNumericConstraints` when set) of the class that defines the
  frame's method or managed-property accessor, also in a frame that an override reached through
  `super` or an inherited managed property on a subclass, for another method or a closure the
  receiver's function of that name (`const remove = () => …` in a Morph method restarts
  `Morph#remove`; Apply Saved Method refuses), or, for a top-level
  function, the one its module recorder holds by name; the status line tells whether the frame
  continues or restarts in the saved source. Apply Saved Method continues only if the executed code,
  the arguments, the expressions it has computed and the `let`, `const` and function declarations of
  the blocks around the current statement are unchanged; otherwise it names the change and asks for
  Restart Frame, which repeats the effects of what runs again. Both fail for a closure whose module
  was evaluated again without the frame's source; a closure in a method of a top-level object
  literal continues in the old closure while the module has no top-level function declarations or
  classes, and fails after any saved edit otherwise. The source pane marks no current line, and Run
  to Cursor refuses, while it shows a draft, a saved edit before Apply Saved Method or Restart
  Frame, or a reloaded module's changed file.
- **Workspaces.** The first doit of a JavaScript workspace imports the workspace module and so runs
  the whole workspace text (#1841): that run stops at a `debugger;` of the text, which intercepts
  the module, and in the functions that the text calls, whose stops the doit runs past. A
  `debugger;` of a doit stops only in the function declarations and class methods that it defines,
  and a doit that calls one prints the pending promise of its result; in the function expressions,
  object methods and arrow functions that it defines and at its top level it does not stop.
- **Stepping and resuming.** Resuming adds microtasks, so the interleaving with unrelated promise
  chains can differ from native execution; the effects of each chain keep their order. Closures that
  an interpreted (resumed or stepped) frame creates stay interpreted, also generators and functions
  with a `for…of` loop; an async function runs interpreted after its first `await`. The debugger
  does not step into native code, nor into a generator object that a native generator function
  created before stepping; Step Into the call that creates it. While an action runs, such as a
  Proceed that waits for an `await`, the debugger ignores other actions; closed meanwhile, it still
  delivers the completion, or `undefined` after a new stop or a failure.
- **Exceptions and finally blocks.** An exception that opens the debugger (see Interception; any
  Error of a `run` computation) and that no `catch` handles stops before the `finally` blocks around
  it run, unless one of them can end with `return`, `break` or `continue`, which replaces the
  exception. Closing the debugger runs the pending `finally` blocks of every frame, innermost first,
  without stopping: a stop in them runs past with a warning, and their exceptions go to the world's
  error log. After Proceed or a step, an exception that opens no debugger runs the `finally` blocks
  as natively and leaves the computation; the debugger logs it like an uncaught error of an event
  handler (`Step Over: the computation threw …`), also where the caller catches it, rejects the
  promise of its result with it and closes; a restored debugger, which has no caller, logs it too.
- **Stops that cannot wait.** What these native callers call runs past its stops, natively or with a
  one-time warning: conversions to primitives for operators, template literals and property keys
  (the `valueOf`, `toString` or `Symbol.toPrimitive` method, also an assigned one or one with a
  computed key), parameter default values and computed parameter keys, and the iteration of a spread
  or an array pattern (also nested, in a catch parameter or an assignment), with the iterator
  methods and what the body of a native generator calls. So does a synchronous generator that the
  debugger interprets, up to its next `yield`, for other requests of its values than debugged
  `next()` calls and interpreted `for…of` loops: a spread, `Array.from`, a destructuring or a
  natively running `for…of` loop. Debugged code that calls a conversion method directly stops in it,
  while other code, such as a workspace or IDE code, runs it past its stops, also by another name
  without arguments (`Box.prototype.toString = Box.prototype.describe`). The debugger window shows
  values as strings, so a `toString` with side effects runs several times per stop.

## Appendix: edge cases

`tests/differential/known.js` lists the known differences between native and debugged runs with the
cases that show them, the rarest only there. In brief, with rare cases that it does not test:

- **Compiled source and methods.** A function whose module source lively.ast does not parse (JSX), a
  class method that only the transpiler parses and an object method that lively.ast does not read
  run from their compiled source, a function natively when that holds compiled class syntax,
  `import()`, `import.meta` or a module binding read by a computed key; a module with a `debugger;`
  statement that Babel cannot compile for debugging compiles with SWC without interception. Both
  warn, and so do the methods of a class whose source neither parses, which run natively. After a
  function or class whose body holds such syntax, also a `static {}` block or `#x in o`, the toggle
  leaves later top-level arrow functions and function expressions native without a warning, and the
  later renamed and anonymous default exports of an intercepted module do not stop. Class methods
  with computed keys (`[Symbol.iterator]() {}`), and methods whose property cannot be redefined (a
  frozen prototype) or with syntax that the debugger does not run, other than `super` and private
  names in class methods, run natively and warn; an object method with `super` runs natively without
  a warning, and before a restore Apply Saved Method and Restart Frame fail with a syntax error in
  what it reaches through `super`. A function installed in place of a class method runs as is. A
  function that the debugger compiles from its own source (the function that `run` receives, one
  created outside debugged code that Step Into enters and the functions nested in it, a closure of a
  natively running function of an intercepted module) is strict only with its own `'use strict'`.
- **Native callers.** Where no debugger window can open, the module debugger warns, and the
  computation runs on as without it, also past an exception stop, settling the promise; without the
  module debugger, which the IDE installs when the studio starts and lively.modules when it
  intercepts a module, a stop under a native caller runs past with a one-time warning. A window
  removed without closing keeps its stop running past and its promise pending until the page
  reloads. Functions that rewritten code binds through `Function.prototype.bind.call`, and
  `Function.prototype.call.call`, are native callers, except in resumed and stepped frames.
  Interpreted frames run uninstrumented getters and setters as native callers, and in resumed and
  stepped frames the proxy traps of debugged code are native callers' calls: a trap that stops gives
  the operation the promise of its result, so a `has` trap makes `in` give `true`. For connected
  getters, a destructuring target (`[t.temp] = …`) is no member assignment, and an assignment whose
  setter throws lasts for the rest of its call. The class system runs field initializers natively
  before the constructor and calls the accessors that debugged code reaches through `super`, which
  Step Into steps over: a stop in what an initializer calls or in a `super` getter or setter gives
  the initializer or the `super` read the promise of its result, and a `super` assignment completes
  before the rest of the setter runs. A conversion that reads a stopping getter (`get toString ()`)
  gives a wrong value. Callers that cannot wait for a stop (Limits) do not wait for the reader
  either, also in the desktop app: a parameter default of an interpreted function throws a
  TypeError. A conversion fails with `Cannot convert object to primitive value` in rewritten code
  where its interpreted method waits for the reader, and at a stop in its method where that is a
  bound function or comes from a proxy's `get` trap, or in a trap of its proxy (Reflection).
- **Closures without cells.** A function literal that uses a declaration of a `switch` case, the
  name of a class expression, or a variable of the loop head or parameter list it is in gets no
  cells: its closures that native code creates run natively without stopping and are not saved, and
  a class whose methods use such a variable runs natively and warns.
- **Reflection.** Rewritten async functions have no `AsyncFunction` tag; interpreted generators are
  debugger objects (`[object Object]`, another prototype), and an interpreted async one gives an
  interpreted caller of `next()`, `throw()` or `return()` the result itself, not a promise; debugged
  functions carry helper properties (enumerable `isInterpretableFunction` and `ast`, non-enumerable
  `_cachedAst`, …), and a parameter named like the frame state of its rewritten function (`__0`, …)
  holds that state. Restored closures have `length` 0, and arrow functions construct with `new` in
  interpreted frames and, with a `prototype`, after a restore. Proxy `get` and `set` traps do not
  run for accessors of debugged code, and property reads and assignments of interpreted frames also
  run `getOwnPropertyDescriptor` and `getPrototypeOf` traps, and so can conversions of a proxy and
  calls on it of debugged functions that debugged code does not make itself, without arguments or in
  a computation, where its `ownKeys` trap can run too. Error stacks can start at lively.context
  helpers (`__lvCall`, …) and name `eval at evaluateInGlobalScope` for rewritten frames, and the
  stack of an error that the top-level code of any module throws holds frames of lively.modules
  (`evaluateOwnSource`). Destructuring errors can name internal values (`__lvPatternValue(...)`),
  and interpreted frames throw shorter messages that name values (`Cannot destructure undefined`, `1
  is not a function`) and convert an object key of a member assignment once, before its value.
  Debugged object-literal methods with computed keys have the name `''` and debugger labels such as
  `undefined`, and the scope list of a class method frame shows its class as `__lively_class__`,
  that of the frame of a debugger Array method its helpers (`arrayCallback`, …).
- **Modules.** Compiled module code keeps variables named like some globals out of the recorder
  (`escape`, `atob`, `fetch`, `self`, `closed`, `performance`, …, in the browser also `URL`,
  `TextEncoder`, `Request`, `Response`): Step Into a function of a module without interception that
  uses one reads the global. A module compiled for debugging records them, except `System`, which
  debugged code reads as the module system, and `undefined`, whose functions run natively and warn;
  after the toggle, functions that use one run natively and warn until the module is reloaded.
  Compiled for debugging, `const P = (component(…))` holds a component descriptor and a `const G =
  component(…)` in a getter or setter of a top-level object literal does not; SWC does the reverse.
  The toggle counts a function that the module's evaluation assigns after a top-level `await` while
  a workspace doit runs in the module as the doit's, which runs natively and which the warning names
  (a doit whose `onEndEval` throws never ends for the toggle), and one that `module(id).define` adds
  during the top-level `await` as the module's own, which runs its declaration's source. After a
  save whose evaluation throws before it assigns a top-level arrow function or function expression,
  the toggle runs the function's new source in place of the earlier function that the variable still
  holds. Debugged code throws a ReferenceError for a module variable that only a top-level `for (var
  …)` head declares. Functions, methods and instances from before a reload of their module, and the
  closures and classes that they create, run with the variables of its earlier evaluation, also
  debugged, and their restored frames with those of its current one; an exported variable that they
  assign changes only in the earlier one, while natively the new module's export takes the value as
  well. Intercepted code from before a `renameTo`, as of a component or package rename, follows the
  toggle of `module(oldId)`, which throws `ENOENT` for `true` without the old file. A Save Module
  whose evaluation throws writes the file all the same, so the next save of another edit asks
  whether to overwrite changes made outside the debugger.
- **Stepping.** Return runs the pending `finally` blocks of the frames above its frame as closing
  the debugger does, logging their exceptions to the console, and those of its own frame as a
  `return` at its position does, stopping again before an exception of one leaves the frame. An
  interpreted `for…of` loop whose head pattern throws (`const { name }` for a `null` element) leaves
  its iterator open; a rejected `await` in its head pattern, or an exception there after a stop,
  ends the loop without an error (`for (const { name, data = await load(name) } of items)`), and one
  over an object whose debugged `[Symbol.iterator]()` method stops runs no iterations after the
  stop. In rewritten code, a stop in what a parameter pattern reads, such as a getter or the body of
  a native generator that an array pattern iterates, ends the pattern: after resuming, the
  function's body does not run and its caller receives the value of the stopped call; a stopping
  getter that an object spread reads in a literal with accessors of its own runs twice; after a stop
  under a nested pattern with a computed key (`const { [k]: { s } } = o`), resuming reads the outer
  property again, Step Into at every step. A stopping getter of the value of an assignment pattern
  with member targets (`({ w: s.width } = src)`) stops again at every resume, a restore of it throws
  a ReferenceError, and a native caller's further call runs it until the 100,000-stop limit ends it.
  Resuming after an `await` or a stop in a default value of an array pattern iterates the pattern's
  value again, so with a one-shot iterator such as a generator the elements from that default on
  receive later values or `undefined`
  (`const [a, b = await f(), c] = gen()`). Resuming after a stop in a catch parameter pattern, at a
  default or getter (`catch ({ b = d() })`) or at its exception (`catch ({ message })` of a
  `throw undefined`), throws a ReferenceError. In rewritten code, the exception of an operation that
  Interception does not list, such as BigInt arithmetic with a number or a read of a `let` binding
  before its declaration, stops at the expression that completed last before it (or the first
  statement); in a loop Retry evaluates that expression again, otherwise it continues after it, as
  does the computation where no window can open: the operation runs twice. An exception in a
  function that the debugger interprets stops in its rewritten caller, without its frame; Retry
  calls it again. Restart Frame fails on the frame of a debugger Array method (`SyntaxError` for
  `function forEach() { [native code] }`). A constructor that calls `super(…)` starts at its header,
  where Run to Cursor runs it to its end.
- **Saving.** Not saved: timers, sockets, OS handles, symbol-keyed properties, properties whose
  getter throws and the frozen or sealed state of objects. Accessor properties restore as data
  properties, template objects as copies like arrays, undefined array elements as `null`, and
  instances of module classes gain an own `_state` property, which rest, spread and `Object.keys`
  see. Dates, regular expressions (with `lastIndex`), Number, String and Boolean objects,
  ArrayBuffers, DataViews and typed arrays are saved by value in every snapshot, without their own
  properties; references to one instance share it, while views of one ArrayBuffer restore with
  buffers of their own; instances of subclasses of Map and Set do not restore. A restored loop over
  a Map or Set continues after the last entry it visited that the collection still holds, so one
  that deleted and re-added that entry skips the rest. A frame saves only the computed values of the
  statements that contain its position; a stop deep in a recursion saves completely, but data nested
  more than 100 properties from the snapshot root refuses the save (`Stopping serializer`), and a
  saved `System.get('@lively-env')` bloats the snapshot. In a restored rewritten frame, a closure
  that a parameter default creates indirectly (`g = wrap(() => a)`) is `undefined`. A restored stop
  in an async generator that `for await` consumes yields its last value again. Proceed from a
  restored stop in a non-class function called with `new` stops again and gives no instance.

## Tests

With a running server (`./start-server.sh`), `node --dns-result-order ipv4first scripts/test.js
lively.context` runs the core suites in a browser world and `scripts/test.js lively.ide` the
lively.ide suites, among them the UI suites `lively.ide/tests/js/debugger-*-test.js`; the module
loader suites are `lively.modules/tests/debugger-*`. In Node, `npm test` in `lively.context` runs
the core suites, `node lively.app/scripts/test-function-scopes.mjs` the desktop scope reader, and
`tests/differential-test.js` compares native and debugged runs of `tests/differential/`.
