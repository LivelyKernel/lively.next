/* global describe, it, afterEach, $world, System */
import { expect } from 'mocha-es6';
import { pt, Color } from 'lively.graphics';
import { promise, string } from 'lively.lang';
import { serialize, deserialize } from 'lively.serializer2';
import * as modules from 'lively.modules';
import { Morph, part } from 'lively.morphic';
import { signal } from 'lively.bindings';
import { Event } from 'lively.morphic/events/Event.js';
import { serializeMorph, loadMorphFromSnapshot, createMorphSnapshot } from 'lively.morphic/serialization.js';
import { RuntimeSourceDescriptor } from 'lively.classes/source-descriptors.js';
import { run, Continuation } from 'lively.context/lib/stackReification.js';
import { Interpreter } from 'lively.context/lib/interpreter.js';
import { installModuleDebugger } from 'lively.context/lib/module-debugger.js';
import { lineRangeForFrame, moduleUrlForFrame, readFrameSource, sourceNameForFrame, sourcePathForFrame } from '../../js/debugger/source.js';
import { evaluateInDebuggerScopes } from '../../js/debugger/evaluation.js';
import { openForContinuation } from '../../js/debugger/ui.cp.js';
import { LiveCounter, openLiveCounter } from '../../js/debugger/examples/live-counter.js';
import { fn, bounds, lineNode, debuggerFor, closeDebuggers, withModule, signalsOf } from './debugger-helpers.js';

/** Replace `$world[name]` with `answer` while `test` runs; returns the requests. */
async function answering (name, answer, test) {
  const original = $world[name], requests = [];
  $world[name] = async (...args) => { requests.push(args[0]); return answer; };
  try { await test(); } finally { $world[name] = original; }
  return requests;
}

describe('lively debugger', function () {
  this.timeout(20000);
  afterEach(closeDebuggers);

  it('names frames after their function, a symbol or a Lively constructor', () => {
    const name = props => sourceNameForFrame({ func: { originalFunction: Object.assign(function initialize () {}, props), name: () => '' } });
    expect(name({ displayName: Symbol.for('custom') })).equals('Symbol(custom)');
    expect(name({ [Symbol.for('lively-debug-constructor')]: { name: 'Example' } })).equals('Example.constructor');
    expect(sourceNameForFrame({ func: { managedAccessor: () => ({ owner: { name: 'Gauge' }, key: 'level', kind: 'get' }), name: () => 'get' } })).equals('Gauge.get level');
    expect(sourceNameForFrame({ func: { managedAccessor: () => ({ owner: undefined, key: 'level', kind: 'set' }), name: () => 'set' } })).equals('set level');
    expect(sourceNameForFrame({ func: { managedAccessor: () => ({ owner: { name: '__lively_class__' }, key: 'level', kind: 'get' }), name: () => 'get' } })).equals('get level');
    expect(sourceNameForFrame({ func: { managedAccessor: () => ({ owner: { name: '__default_class_0__' }, key: 'level', kind: 'get' }), name: () => 'get' } })).equals('get level');
  });

  it('names the window of a frame without module source as soon as it opens', async () => {
    const view = openForContinuation(run(fn('function sourceless () { debugger; }')), $world);
    try { expect(view.getWindow().title).equals('debugger - (no source url)'); }
    finally { await view.getWindow().close(); }
  });

  it('shows grouped toolbar buttons with their tooltips in a transparent window', async () => {
    const model = await debuggerFor(run(fn('function toolbarLayout () { debugger; }'))), view = model.view;
    view.env.forceUpdate();
    await view.whenRendered();
    view.env.forceUpdate();
    expect(view.fill.a).equals(0);
    expect(view.get('toolbar').fill.a).equals(0);
    expect(view.get('toolbar').submorphs.some(morph => morph.name === 'title')).equals(false);
    const tooltips = {
      proceed: 'Proceed', retry: 'Retry', 'step into': 'Step Into', 'step over': 'Step Over', 'step out': 'Step Out',
      'run to cursor': 'Run to the selected source line', 'restart frame': 'Restart Frame', return: 'Return a value from the selected frame',
      'edit method': 'Edit the selected method on its receiver', 'save module': 'Save module (Ctrl-S / Command-S)',
      'apply method': 'Apply saved changes after the current execution position'
    };
    for (const [name, tooltip] of Object.entries(tooltips)) expect(view.get(name + ' button').tooltip).equals(tooltip);
    const box = name => bounds(view.get(name + ' button'));
    for (const group of [['proceed', 'retry'], ['step into', 'step over', 'step out', 'run to cursor'], ['restart frame', 'return'], ['edit method', 'save module', 'apply method']]) {
      group.slice(1).forEach((name, i) => expect(box(name).left).closeTo(box(group[i]).right, 0.5));
    }
    expect(box('step into').left - box('retry').right).at.least(12);
    expect(view.get('save module button').viewModel.deactivated, 'a function without module has no module to save').equals(true);
    expect(view.getWindow().title).equals('debugger - (no source url)');
    const center = pt(box('step over').left + box('step over').width / 2, box('step over').top + box('step over').height / 2);
    expect(view.get('step over button').viewModel.considerPress({ positionIn: morph => morph.localize(center) })).equals(true);
  });

  it('opens the live counter tutorial with its buttons', async () => {
    const counter = openLiveCounter($world);
    try {
      expect(counter).instanceOf(LiveCounter);
      expect(counter.submorphs.map(morph => morph.name)).deep.equals(['title', 'count', 'Increment', 'Reset', 'Edit source', 'Lessons']);
      expect(counter.get('Lessons').position.x).equals(390);
    } finally { await counter.getWindow().close(); }
  });

  it('reports the result of a lesson that stops after an await once its debugger completes it', async () => {
    const counter = openLiveCounter($world), windows = $world.getWindows(), messages = [], setStatusMessage = $world.setStatusMessage;
    $world.setStatusMessage = message => { messages.push(message); };
    try {
      const lesson = counter.debugLesson('awaitLesson');
      const win = await promise.waitFor(5000, () => $world.getWindows().find(win => !windows.includes(win) && win.targetMorph?.viewModel?.continuation));
      expect(messages, 'the lesson runs while its debugger is open').deep.equals([]);
      expect(await win.targetMorph.viewModel.proceed()).equals(counter.count);
      expect([await lesson, messages]).deep.equals([counter.count, ['Lesson result: ' + counter.count]]);
    } finally {
      $world.setStatusMessage = setStatusMessage;
      for (const win of $world.getWindows().filter(win => !windows.includes(win))) await win.close(false);
      await counter.getWindow().close();
    }
  });

  it('shows the original module with syntax colors and an accurate statement highlight', async () => {
    const counter = new LiveCounter();
    const model = await debuggerFor(run(counter.increment, null, [], { this: counter }));
    const pane = model.ui.sourcePane, view = model.view;
    expect(pane.textString).equals(RuntimeSourceDescriptor.for(LiveCounter).moduleSource);
    expect(pane.textString).contains('  increment () {').and.not.contains('function LiveCounter_increment_');
    expect(view.getWindow().title).equals('debugger - [lively.ide] js/debugger/examples/live-counter.js');
    expect(model.ui.stackList.items[0].string).equals('#0  increment');
    view.env.forceUpdate();
    expect(bounds(pane).top).closeTo(bounds(view.get('toolbar')).bottom, 0.5);
    const plugin = pane.pluginFind(p => p.isJSEditorPlugin);
    for (const fontSize of [13, 16, 22]) {
      pane.fontSize = fontSize;
      await pane.whenFontLoaded();
      model.refreshSelectedLine();
      pane.env.forceUpdate();
      plugin.highlight();
      pane.env.forceUpdate();
      const row = pane.selection.range.start.row, line = lineNode(pane, row), lineBox = line.getBoundingClientRect();
      expect(pane.getLine(row).trim()).equals('if (this.pause) debugger;');
      expect(new Set([...line.querySelectorAll('span')].map(span => span.style.color)).size).above(1);
      const selection = pane.renderingState.selectionNodes[0].getBoundingClientRect();
      expect(selection.top).closeTo(lineBox.top, 0.5);
      expect(selection.height).closeTo(lineBox.height, 0.5);
      const marker = pane.env.renderer.getNodeForMorph(pane).querySelector('.newtext-marker-layer').getBoundingClientRect();
      expect(marker.top).closeTo(lineBox.top, 0.5);
      expect(marker.height).closeTo(lineBox.height, 1);
    }
    const targetRow = pane.textString.split('\n').findIndex(line => line.trim() === 'this.count += amount;');
    pane.selection.range = { start: { row: targetRow, column: 4 }, end: { row: targetRow, column: 4 } };
    const stopped = await model.runToCursor();
    expect(stopped.isContinuation).equals(true);
    await model.selectFrame(stopped.currentFrame);
    expect(pane.selection.range.start.row).equals(targetRow);
    expect(counter.count).equals(0);
  });

  it('labels the frames of a restored debugger like the frames of the live debugger', async () => {
    const counter = new LiveCounter();
    const model = await debuggerFor(run(counter.increment, null, [], { this: counter }));
    expect(model.ui.stackList.items.map(item => item.string)).deep.equals(['#0  increment']);
    const restoredWindow = await loadMorphFromSnapshot(serializeMorph(model.view.getWindow()), { moduleManager: modules });
    $world.addMorph(restoredWindow);
    const restored = restoredWindow.targetMorph.viewModel;
    try {
      await restored.selectFrame(restored.continuation.currentFrame);
      expect(restored.ui.stackList.items.map(item => item.string)).deep.equals(['#0  increment']);
    } finally { restored.sourceBuffers.clear(); await restored.closeDebugger(); }
  });

  it('restores the closures of a lesson with its saved debugger, which the workspace calls and Proceed completes', async () => {
    const counter = openLiveCounter($world), results = [];
    try {
      for (const [lesson, expression, summary] of [['scopeLesson', 'read()', ({ outer, inner }) => [outer, inner]],
        ['loopLesson', 'reads[0]()', result => result]]) {
        const model = await debuggerFor(run(counter[lesson], null, [], { this: counter }));
        const restoredWindow = await loadMorphFromSnapshot(serializeMorph(model.view.getWindow()), { moduleManager: modules });
        $world.addMorph(restoredWindow);
        const restored = restoredWindow.targetMorph.viewModel;
        try {
          await restored.selectFrame(restored.continuation.currentFrame);
          const evaluated = await restored.evaluateWorkspaceSource(expression), result = await restored.proceed();
          results.push([lesson, evaluated.isError ? String(evaluated.value) : evaluated.value, result?.isContinuation ? String(result.exception) : summary(result)]);
        } finally {
          restored.sourceBuffers.clear();
          if (restoredWindow.owner) await restored.closeDebugger();
        }
      }
    } finally { await counter.getWindow().close(); }
    expect(results, JSON.stringify(results)).deep.equals([['scopeLesson', 2, [1, 2]], ['loopLesson', 0, [0, 1, 2]]]);
  });

  // The module has a debugger statement, so it is intercepted; no computation of it is stopped.
  const relaySource = 'import { Morph } from "lively.morphic";\nimport { connect } from "lively.bindings";\n' +
    'export class Relay extends Morph {\n' +
    '  static get properties () { return { hits: { defaultValue: 0 }, onFire: { defaultValue: null } }; }\n' +
    '  onLoad () { connect(this, "tooltip", () => { this.hits++; }); }\n' +
    '  onMouseDown (evt) { super.onMouseDown(evt); const popup = this.addMorph(new Morph({ name: "popup" }));' +
    ' connect(popup, "remove", () => { this.closed = true; }); }\n' +
    '  arm () { const node = this.env.renderer.getNodeForMorph(this), ready = this.whenRendered(), target = document;' +
    ' this.onFire = () => this.hits; }\n' +
    '  press (evt) { super.onMouseDown(evt); const node = this.env.renderer.getNodeForMorph(this); this.onFire = () => this.hits + 10;' +
    ' debugger; return [this.onFire(), typeof evt, typeof node]; }\n' +
    '}\n';
  const pointerEvent = morph => new Event('pointerdown', new PointerEvent('pointerdown'), $world.env.eventDispatcher, [morph, $world],
    $world.firstHand, $world.firstHand?.halo, $world.firstHand?.layoutHalo);

  it('saves and reloads morphs whose closures of debugged code hold events, DOM nodes and connections, as natively', () => withModule('relay.js',
    relaySource, async ({ Relay }) => {
      const relay = $world.addMorph(new Relay());
      try {
        await relay.whenRendered();
        relay.onMouseDown(pointerEvent(relay));
        relay.arm();
        // A world save loads the snapshot it makes; the packages of the local module are not saved.
        const snapshot = await createMorphSnapshot(relay, { moduleManager: modules, addPackages: false });
        const loaded = await loadMorphFromSnapshot(snapshot, { moduleManager: modules });
        loaded.tooltip = 'changed';
        expect([loaded.onFire, loaded.attributeConnections.filter(connection => connection.sourceAttrName === 'tooltip').length, loaded.hits])
          .deep.equals([undefined, 1, 1]);
        expect(relay.copy().onFire).equals(undefined);
      } finally { relay.remove(); }
    }));

  it('saves and reloads a debugger stopped after a super call in an event handler of a morph, and proceeds', () => withModule('pressed.js',
    relaySource, async ({ Relay }) => {
      const relay = $world.addMorph(new Relay({ hits: 2 })), runtime = installModuleDebugger(System), open = runtime.open;
      let model;
      runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
      try {
        await relay.whenRendered();
        const pending = relay.press(pointerEvent(relay));
        await promise.waitFor(5000, () => model);
        // The window and the morph are saved together, as in a world.
        const holder = $world.addMorph(new Morph({ submorphs: [model.view.getWindow(), relay] }));
        const snapshot = await createMorphSnapshot(holder, { moduleManager: modules, addPackages: false });
        const loaded = await loadMorphFromSnapshot(snapshot, { moduleManager: modules });
        $world.addMorph(loaded);
        const restored = loaded.submorphs.find(morph => morph.isWindow).targetMorph.viewModel;
        try {
          expect([typeof restored.continuation.currentFrame.lookup('evt'), restored.continuation.currentFrame.lookup('node')]).deep.equals(['object', undefined]);
          expect(await restored.proceed()).deep.equals([12, 'object', 'undefined']);
          expect(relay.copy().onFire()).equals(12);
        } finally { restored.sourceBuffers.clear(); if (restored.view.getWindow()?.owner) await restored.closeDebugger(); loaded.remove(); }
        expect(await model.proceed()).deep.equals([12, 'object', 'object']);
        expect([await pending, relay.copy().onFire]).deep.equals([[12, 'object', 'object'], undefined]);
        holder.remove();
      } finally { runtime.open = open; relay.remove(); }
    }));

  it('saves and reloads a debugger whose frame holds records and class instances with an id, also the id of a saved morph', () => withModule('records.js',
    'export class Shadow { constructor (id, label) { this.id = id; this.label = label; } }\n' +
    'export function records (item) { const doc = { id: "r-1", _rev: 3, title: "t" }, entry = { id: item.id, label: "entry" };' +
    ' const list = [{ id: 1, n: "a" }, { id: 2, n: "b" }], other = { id: 1, kind: "other" };' +
    ' const view = new Shadow(item.id, "view"), a = new Shadow("k-1", "a"), b = new Shadow("k-1", "b"); debugger;' +
    ' return [doc, entry, list, other, item.name, [view.id, view.label, a.label, b.label, a === b]]; }\n',
    async ({ records }) => {
      const item = new Morph({ name: 'saved item', fill: Color.red, position: pt(30, 40) }), runtime = installModuleDebugger(System);
      const open = runtime.open, expected = [{ id: 'r-1', _rev: 3, title: 't' }, { id: item.id, label: 'entry' },
        [{ id: 1, n: 'a' }, { id: 2, n: 'b' }], { id: 1, kind: 'other' }, 'saved item', [item.id, 'view', 'a', 'b', false]];
      let model;
      runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
      try {
        const pending = records(item);
        await promise.waitFor(5000, () => model);
        // The morph and the window are saved together, as in a world, which gives the loaded morph a new id.
        const holder = $world.addMorph(new Morph({ submorphs: [item, model.view.getWindow()] }));
        const snapshot = await createMorphSnapshot(holder, { moduleManager: modules, addPackages: false });
        const loaded = await loadMorphFromSnapshot(snapshot, { moduleManager: modules });
        $world.addMorph(loaded);
        const restoredItem = loaded.submorphs.find(morph => morph.name === 'saved item');
        const restored = loaded.submorphs.find(morph => morph.isWindow).targetMorph.viewModel;
        try {
          expect([restoredItem?.fill.equals(Color.red), restoredItem?.position.equals(pt(30, 40)),
            restored.continuation.currentFrame.lookup('item') === restoredItem]).deep.equals([true, true, true]);
          expect(await restored.proceed()).deep.equals(expected);
        } finally { restored.sourceBuffers.clear(); if (restored.view.getWindow()?.owner) await restored.closeDebugger(); loaded.remove(); }
        expect(await model.proceed()).deep.equals(expected);
        expect(await pending).deep.equals(expected);
        holder.remove();
      } finally { runtime.open = open; item.remove(); }
    }));

  it('keeps original module positions when stepping into a method or nested closure', async () => {
    const counter = new LiveCounter(), moduleSource = RuntimeSourceDescriptor.for(LiveCounter).moduleSource;
    for (const [method, statement, callerStatement] of [
      ['nestedLesson', 'let doubled = value * 2;', 'let amount = this.double(2);'],
      ['scopeLesson', 'read = function () { return amount; };', 'this.count = read();']
    ]) {
      const stopped = run(counter[method], null, [], { this: counter }).stepOver().stepInto();
      expect(stopped.frames()).length(2);
      for (const frame of stopped.frames()) {
        expect(readFrameSource(frame)).equals(moduleSource);
        expect(sourcePathForFrame(frame)).equals('lively.ide/js/debugger/examples/live-counter.js');
        const row = lineRangeForFrame(frame, moduleSource).start.row;
        expect(moduleSource.split('\n')[row].trim()).equals(frame === stopped.currentFrame ? statement : callerStatement);
      }
    }
  });

  // A fast-loaded world runs Lively's packages from freezer bundles; otherwise lively.modules loads their modules. A
  // bundled class shows the compiled source of its method, a loaded module the method in its module.
  it('steps into the functions and methods of Lively packages from debugged code', () => withModule('library.js',
    'import { Morph } from "lively.morphic";\nimport { string } from "lively.lang";\nimport { pt } from "lively.graphics";\n' +
    'export class Stepper extends Morph {\n  steps (delta) {\n    debugger;\n    const moved = this.moveBy(delta);\n' +
    '    const text = string.format("%s!", "x");\n    const point = pt(2, 3);\n    return [moved === this, text, point.x + point.y];\n  }\n}\n',
    async ({ Stepper }) => {
      const stepper = new Stepper(), native = new Stepper(), errors = [], entered = [];
      const bundled = !!modules.module('lively.morphic/morph.js')._frozenModule;
      const model = await debuggerFor(run(stepper.steps, null, [pt(1, 1)], { this: stepper })), pane = model.ui.sourcePane;
      model.view.showError = error => errors.push(String(error));
      const select = () => model.selectFrame(model.continuation.currentFrame);
      await model.stepOver();
      for (let i = 0; i < 3; i++) {
        await select();
        await model.stepInto();
        await select();
        const range = lineRangeForFrame(model.continuation.currentFrame, pane.textString);
        entered.push([model.ui.stackList.items.map(item => item.string), model.view.getWindow().title, range && pane.getLine(range.start.row).trim()]);
        await model.stepOut();
        await select();
        await model.stepOver();
      }
      expect([entered, errors], JSON.stringify([entered, errors])).deep.equals([[
        [[bundled ? '#0  moveBy' : '#0  Morph.moveBy', '#1  steps'], 'debugger - ' + (bundled ? '(no source url)' : '[lively.morphic] morph.js'),
          'this.position = this.position.addPt(delta);'],
        [['#0  format', '#1  steps'], 'debugger - [lively.lang] string.js', 'return formatFromArray(Array.prototype.slice.call(arguments));'],
        [['#0  pt', '#1  steps'], 'debugger - [lively.graphics] geometry-2d.js', 'export function pt (x, y) { return new Point(x, y); }']
      ], []]);
      expect([await model.proceed(), String(stepper.position)]).deep.equals([
        [native.moveBy(pt(1, 1)) === native, string.format('%s!', 'x'), pt(2, 3).x + pt(2, 3).y], String(native.position)]);
    }));

  it('locates the current line of functions without module source', () => {
    const runtimeFrame = { func: { getSource: () => 'function increment() {\n  debugger;\n}' }, getOriginalAst: () => ({ sourceFile: '[runtime]' }), getPC: () => ({ loc: { start: { line: 2, column: 2 } } }) };
    expect(moduleUrlForFrame(runtimeFrame)).equals(null);
    expect(readFrameSource(runtimeFrame)).contains('function increment');
    expect(lineRangeForFrame(runtimeFrame, readFrameSource(runtimeFrame)).start.row).equals(1);
    const nested = { getOriginalAst: () => ({ loc: { start: { line: 5 } } }), getPC: () => ({ loc: { start: { line: 6, column: 2 } } }) };
    expect(lineRangeForFrame(nested, 'function child() {\n  debugger;\n}').start.row).equals(1);
  });

  it('evaluates workspace code in the scope chain with the frame receiver and workspace temporaries', () => {
    const marker = { label: 'actual object' }, receiver = { count: 3 }, workspace = { type: 'workspace', bindings: {} };
    for (const [source, scopes, expected] of [
      ['marker.count = count + outer, marker', [{ bindings: { marker, count: 2 } }, { bindings: { count: 99, outer: 4 } }], marker],
      ['this', [{ bindings: { this: receiver } }], receiver],
      ['arguments[1]', [{ bindings: { arguments: [4, 5] } }], 5],
      ['this.count += amount', [{ bindings: { this: receiver } }, { bindings: { amount: 2 } }], 5],
      ['let scratch = amount * 2; scratch', [workspace, { bindings: { amount: 3 } }], 6],
      ['scratch += amount', [workspace, { bindings: { amount: 3 } }], 9]
    ]) expect(evaluateInDebuggerScopes(source, scopes)).equals(expected);
    expect(marker.count).equals(6);
    expect(workspace.bindings.scratch).equals(9);
    const local = { bindings: { count: 2 } };
    expect(evaluateInDebuggerScopes('count = count + 5', [local])).equals(7);
    expect(local.bindings.count).equals(7);
    const constant = { bindings: { amount: 3 }, setBinding () { throw new TypeError('constant'); } };
    expect(() => evaluateInDebuggerScopes('amount = 4', [constant])).to.throw(TypeError);
  });

  it('evaluates this as an undefined, null or primitive receiver and keeps workspace declarations and global assignments', () => {
    const workspace = { type: 'workspace', bindings: {} }, withReceiver = receiver => [workspace, { type: 'receiver', bindings: { this: receiver } }];
    try {
      expect(evaluateInDebuggerScopes('[this === undefined, typeof this, (() => this)()]', withReceiver(undefined))).deep.equals([true, 'undefined', undefined]);
      expect(evaluateInDebuggerScopes('[this === null, (() => this)()]', withReceiver(null))).deep.equals([true, null]);
      expect(evaluateInDebuggerScopes('[this === 5, typeof this, `${this}`, (() => this)()]', withReceiver(5))).deep.equals([true, 'number', '5', 5]);
      // A function and a class field initializer of the workspace code have a receiver of their own.
      expect(evaluateInDebuggerScopes('[(function () { return this; })() === globalThis, typeof new (class { own = this; })().own]', withReceiver(5)))
        .deep.equals([true, 'object']);
      expect(evaluateInDebuggerScopes('let doubled = this * 2; debuggerReceiverTestGlobal = doubled + 1', withReceiver(5))).equals(11);
      expect([workspace.bindings.doubled, globalThis.debuggerReceiverTestGlobal]).deep.equals([10, 11]);
      expect(() => evaluateInDebuggerScopes('this.count = 1', withReceiver(undefined))).to.throw(TypeError);
    } finally { delete globalThis.debuggerReceiverTestGlobal; }
  });

  it('records workspace declarations in the workspace where the frame binds the same names', async () => {
    const model = await debuggerFor(run(fn('function declaring () { let amount = 2; const receiver = this; debugger; let total = amount * 10; return [amount, total]; }'), null, [], { this: {} }));
    for (const [source, value] of [['let amount = 50; amount', 50], ['var receiver = 1; receiver', 1], ['let total = 7; total', 7]]) {
      expect(await model.evaluateWorkspaceSource(source), source).deep.equals({ value, isError: false });
    }
    expect(model.workspaceBindings).to.include({ amount: 50, receiver: 1, total: 7 });
    expect(await model.proceed(), 'the suspended frame keeps its bindings').deep.equals([2, 20]);
  });

  it('lists and evaluates the undefined or primitive receiver of strict functions and of arrows that read this', async () => {
    const strict = fn("function strictReceiver () { 'use strict'; debugger; return this; }");
    for (const [receiver, source] of [[undefined, 'this === undefined'], [5, 'this === 5']]) {
      const model = await debuggerFor(run(strict, null, [], { this: receiver }));
      expect(model.ui.scopeList.items[0].string, source).equals('this (1)');
      expect((await model.evaluateWorkspaceSource(`[${source}, typeof this]`)).value).deep.equals([true, typeof receiver]);
    }
    const arrow = await debuggerFor(run(fn("function strictArrow () { 'use strict'; const reading = () => { debugger; return this; }; return reading(); }")));
    expect(arrow.ui.scopeList.items[0].string).equals('this (1)');
    expect((await arrow.evaluateWorkspaceSource('this === undefined')).value).equals(true);
    // An interpreted arrow that does not read this has no lexical receiver.
    const stepped = await debuggerFor(run(fn('function caller () { const inner = () => 1; debugger; return inner(); }'), null, [], { this: {} }).stepOver().stepInto());
    expect(stepped.ui.scopeList.items.map(item => item.value.type)).not.include('receiver');
  });

  it('shows, resizes and hides a highlighted workspace whose editor commands evaluate in the frame', async () => {
    const model = await debuggerFor(run(fn('function workspaceLayout () { var amount = 2; debugger; return amount; }')));
    const view = model.view, input = model.ui.workspaceInput, scopes = view.get('scope/value pane');
    expect(!!view.getSubmorphNamed('status') || !!view.getSubmorphNamed('workspace do button')).equals(false);
    expect(model.isWorkspaceVisible()).equals(false);
    const assertLayout = () => {
      view.env.forceUpdate();
      const pane = bounds(input), divider = bounds(model.ui.workspaceResizer), toggle = bounds(model.ui.terminalToggler);
      expect(divider.top).closeTo(bounds(scopes).bottom, 0.5);
      expect(divider.height).closeTo(5, 0.5);
      expect(pane.top).closeTo(divider.bottom, 0.5);
      expect(toggle.top).at.least(pane.top);
      expect(toggle.bottom).at.most(pane.bottom);
      expect(bounds(model.ui.workspaceControls).bottom).closeTo(pane.bottom, 0.5);
      expect(pane.bottom).closeTo(bounds(view).bottom, 0.5);
    };
    const collapsedHeight = scopes.height, windowExtent = view.getWindow().extent;
    await view.execCommand('focus debugger workspace');
    expect(model.isWorkspaceVisible()).equals(true);
    expect(scopes.height).below(collapsedHeight);
    expect(view.getWindow().extent.equals(windowExtent)).equals(true);
    assertLayout();
    input.textString = 'let scratch = amount * 2; scratch';
    input.pluginFind(p => p.isJSEditorPlugin).highlight();
    input.env.forceUpdate();
    const node = document.getElementById(input.id);
    expect(node.getBoundingClientRect().height).above(50);
    expect(new Set([...node.querySelectorAll('.newtext-text-layer.actual span')].map(span => span.style.color)).size).above(1);
    input.selectAll();
    expect((await input.execCommand('doit')).value).equals(4);
    expect(model.workspaceBindings.scratch).equals(4);
    model.adjustWorkspaceProportions({ state: { dragDelta: { y: -20 } } });
    const workspaceHeight = input.height;
    assertLayout();
    model.toggleWorkspace();
    view.env.forceUpdate();
    expect(model.isWorkspaceVisible()).equals(false);
    expect(scopes.height).closeTo(collapsedHeight, 0.5);
    expect(model.ui.workspaceResizer.visible).equals(false);
    expect(bounds(model.ui.workspaceControls).bottom).closeTo(bounds(scopes).bottom, 0.5);
    expect(bounds(scopes).bottom).closeTo(bounds(view).bottom, 0.5);
    model.toggleWorkspace();
    expect(input.height).closeTo(workspaceHeight, 0.5);
    expect(input.textString).equals('let scratch = amount * 2; scratch');
    assertLayout();
    input.textString = 'amount = scratch - 1';
    input.selectAll();
    expect((await input.execCommand('doit')).value).equals(3);
    expect(model.selectedFrame.getScope().get('amount')).equals(3);
    expect(model.workspaceBindings.it).equals(3);
    input.textString = 'false';
    input.selectAll();
    expect(await input.doEval()).deep.include({ isError: false, value: false });
    input.textString = 'amount';
    expect(await model.evaluateWorkspace()).equals(3);
    input.selectAll();
    await input.execCommand('printit');
    expect(input.textString).contains('3');
    const errors = [], failures = signalsOf(view, 'debuggerActionFailed');
    view.showError = input.showError = error => errors.push(String(error));
    input.textString = 'missingDebuggerWorkspaceValue';
    input.selectAll();
    expect((await input.execCommand('doit')).isError).equals(true);
    expect(errors.pop()).contains('missingDebuggerWorkspaceValue');
    expect(await model.evaluateWorkspace()).equals(false);
    expect(errors.pop()).contains('missingDebuggerWorkspaceValue');
    await input.execCommand('printit');
    expect(input.textString, 'Print it shows the error').contains('ReferenceError: missingDebuggerWorkspaceValue is not defined');
    expect(failures.map(failure => failure.actionName)).deep.equals(['Workspace', 'Workspace', 'Workspace']);
  });

  it('lists scope bindings directly and keeps object expansion and navigation working', async () => {
    const receiver = { name: 'receiver' };
    const model = await debuggerFor(run(fn('function variableTree () { let amount = 2; const item = {nested: {answer: 42}, inspectee: "a real property"}; debugger; return item; }'), null, [], { this: receiver }));
    const tree = model.ui.valueTree, labels = model.ui.scopeList.items.map(item => item.string);
    expect(labels[0]).equals('this (1)');
    expect(labels[labels.length - 1]).match(/^global \(\d+\)$/);
    const scope = model.ui.scopeList.items.find(item => item.value.bindingNames().includes('item')).value;
    Object.defineProperty(scope.bindings, Symbol.for('debugger-internal-metadata'), { value: {} });
    model.selectedFrame.lookup('item')[Symbol.for('user-field')] = 23;
    await model.selectScope(scope);
    expect(tree.textString).contains('amount: 2');
    expect(tree.textString).not.contains('inspectee:').and.not.contains('debugger-internal-metadata');
    expect(tree.treeData.getContextFor(tree.treeData.root)).equals(scope.bindings);
    const item = tree.treeData.root.children.find(node => node.key === 'item');
    expect(item.value).equals(model.selectedFrame.lookup('item'));
    expect(tree.treeData.parentNode(item)).equals(tree.treeData.root);
    await tree.onNodeCollapseChanged({ node: item, isCollapsed: false });
    expect(tree.textString).contains('inspectee:').and.contains('a real property').and.contains('Symbol.for("user-field")');
    const nested = item.children.find(node => node.key === 'nested');
    await tree.onNodeCollapseChanged({ node: nested, isCollapsed: false });
    expect(tree.textString).contains('answer: 42');
    tree.selectedNode = nested;
    await tree.execCommand('goto parent');
    expect(tree.selectedNode).equals(item);
    await tree.onNodeCollapseChanged({ node: item, isCollapsed: true });
    expect(tree.textString).not.contains('answer:');
    await model.selectScope(model.ui.scopeList.items.find(item => item.value.type === 'receiver').value);
    expect(tree.treeData.root.children.map(node => [node.key, node.value])).deep.equals([['this', receiver]]);
    await model.selectScope(null);
    expect(tree.textString.trim()).equals('');
    expect(tree.selectedNode).equals(null);
  });

  it('saves the whole module and applies future edits to the suspended computation', () => withModule('counter.js',
    'export class Counter { increment() { let amount = 2; debugger; this.count += amount; return this.count; } other() { return 1; } }',
    async ({ Counter }, { mod, file }) => {
      const counter = Object.assign(new Counter(), { count: 0 }), source = await file.read();
      const model = await debuggerFor(run(counter.increment, null, [], { this: counter })), pane = model.ui.sourcePane;
      expect(pane.readOnly).equals(false);
      const edited = source.replace('+= amount;', '+= amount * 3;').replace('return 1;', 'return 7;');
      pane.textString = edited;
      expect(pane.borderColor.left.equals(Color.red), 'a draft has a red border').equals(true);
      await model.stepOver();
      await model.selectFrame(model.continuation.currentFrame);
      expect(pane.textString, 'the draft survives stepping').equals(edited);
      expect(await pane.execCommand('save debugger module')).equals(true);
      expect(await file.read()).equals(edited);
      expect(pane.borderColor.left.equals(Color.red)).equals(false);
      expect([counter.other(), counter.constructor === Counter, counter.count]).deep.equals([7, true, 0]);
      const external = edited + '\n// saved from another editor';
      await mod.changeSource(external);
      expect((await model.applySavedMethod()).isContinuation).equals(true);
      await model.selectFrame(model.continuation.currentFrame);
      expect(pane.textString).equals(external);
      expect(pane.getLine(pane.selection.range.start.row)).contains('amount * 3');
      expect(await model.proceed()).equals(6);
      expect(counter.count).equals(6);
    }));

  it('reports whether Apply Saved Method and Restart Frame run the saved source of a top-level function or refuse a closure', () => withModule('top.js',
    'export function top (amount) { var a = amount; debugger; let r = a; return r; }\n' +
    'export function make () { return amount => { var a = amount; debugger; let r = a; return r; }; }\n',
    async ({ top, make }, { mod }) => {
      const source = await mod.source(), runtime = installModuleDebugger(System), open = runtime.open, models = [], reports = [];
      runtime.open = async (continuation, callbacks) => {
        const model = await debuggerFor(continuation, callbacks);
        model.view.setStatusMessage = message => reports.push(message);
        model.view.showError = message => reports.push(message);
        models.push(model);
      };
      try {
        const results = [];
        for (const [call, edit, action] of [[() => top(2), ['let r = a;', 'let r = a * 3;'], 'applySavedMethod'],
          [() => top(2), ['let r = a;', 'let r = a * 4;'], 'restartFrame'], [() => make()(2), ['let r = a; return r; };', 'let r = a * 5; return r; };'], 'applySavedMethod']]) {
          await mod.changeSource(source, { doSave: false });
          const pending = call();
          await promise.waitFor(5000, () => models.length);
          const model = models.shift();
          await mod.changeSource(source.replace(...edit), { doSave: false });
          await model[action]();
          let result = await model.proceed();
          while (result?.isContinuation) result = await model.proceed();
          results.push(result, await pending);
        }
        expect(reports).deep.equals(['Apply Saved Method: the frame continues in the saved source.', 'Restart Frame: the frame restarts in the saved source.',
          'Apply Saved Method failed: The debugger cannot find the saved source of the selected frame, which runs a closure or a function that its module' +
          ' does not hold by its name: restart the frame of the method or the top-level function that created it.']);
        expect(results).deep.equals([6, 6, 8, 8, 2, 2]);
      } finally { runtime.open = open; }
    }));

  it('reports whether Apply Saved Method and Restart Frame run the saved source of a class method, also with an unsaved draft', () => withModule('method.js',
    'export class Tally { add (amount) { var a = amount; debugger; let r = a; this.total = r; return r; } }\n',
    async ({ Tally }, { mod }) => {
      const source = await mod.source(), runtime = installModuleDebugger(System), open = runtime.open, models = [], reports = [];
      runtime.open = async (continuation, callbacks) => {
        const model = await debuggerFor(continuation, callbacks);
        model.view.setStatusMessage = message => reports.push(message);
        model.view.showError = message => reports.push(message);
        models.push(model);
      };
      try {
        const results = [];
        // A fresh stop without an edit, a fresh stop with an unsaved draft in the source pane, and a saved edit.
        for (const [actions, edit] of [[['applySavedMethod', 'restartFrame'], null], [['applySavedMethod'], 'draft'], [['applySavedMethod'], 'save']]) {
          await mod.changeSource(source, { doSave: false });
          const tally = new Tally(), pending = tally.add(2);
          await promise.waitFor(5000, () => models.length);
          const model = models.shift(), pane = model.ui.sourcePane;
          if (edit === 'draft') pane.textString = pane.textString.replace('let r = a;', 'let r = a * 3;');
          if (edit === 'save') await mod.changeSource(source.replace('let r = a;', 'let r = a * 3;'), { doSave: false });
          for (const action of actions) await model[action]();
          if (edit === 'draft') expect(model.hasUnsavedChanges(), 'the draft stays unsaved').equals(true);
          model.sourceBuffers.clear();
          let result = await model.proceed();
          while (result?.isContinuation) result = await model.proceed();
          results.push(result, await pending, tally.total);
        }
        expect(reports, JSON.stringify(reports)).deep.equals(['Apply Saved Method: the frame already runs the saved source.', 'Restart Frame: the frame restarts.',
          'Apply Saved Method: the frame already runs the saved source.', 'Apply Saved Method: the frame continues in the saved source.']);
        expect(results, JSON.stringify(results)).deep.equals([2, 2, 2, 2, 2, 2, 6, 6, 6]);
      } finally { runtime.open = open; }
    }));

  it('lists the scopes of a restarted frame while a let binding of the frame is in its temporal dead zone', () => withModule('tdz.js',
    'export function top (amount) { var a = amount; debugger; let r = a; return r; }\n', async ({ top }) => {
      const runtime = installModuleDebugger(System), open = runtime.open, models = [];
      runtime.open = async (continuation, callbacks) => { models.push(await debuggerFor(continuation, callbacks)); };
      try {
        const pending = top(2);
        await promise.waitFor(5000, () => models.length);
        const model = models.shift(), selectFrame = model.selectFrame, selections = [];
        // The restarted frame is listed by a frame selection that the action starts and does not wait for.
        model.selectFrame = frame => { const selection = selectFrame.call(model, frame); selections.push(selection); return selection; };
        await model.restartFrame();
        await Promise.all(selections);
        const frameScope = model.ui.scopeList.items.map(item => item.value).find(scope => scope.bindingNames().includes('r'));
        expect(frameScope?.bindingNames()).to.include.members(['a', 'r']);
        let result = await model.proceed();
        while (result?.isContinuation) result = await model.proceed();
        expect([result, await pending]).deep.equals([2, 2]);
      } finally { runtime.open = open; }
    }));

  // The module is debugged: the debugger runs its class methods from their written source.
  it('shows the current line of class methods with super calls and closures and runs them to the cursor', () => withModule('pad.js',
    'import { Morph } from "lively.morphic";\nexport class Pad extends Morph {\n  remove() {\n    debugger;\n    this.removedOnce = true;\n' +
    '    return super.remove();\n  }\n}\nexport class K {\n  s1(xs) {\n    const fs = xs.map(x => () => x);\n    debugger;\n    return fs.length;\n  }\n}\n',
    async ({ Pad, K }) => {
      const pad = $world.addMorph(new Pad()), k = new K();
      const model = await debuggerFor(run(pad.remove, null, [], { this: pad })), pane = model.ui.sourcePane;
      const line = () => pane.getLine(lineRangeForFrame(model.continuation.currentFrame, pane.textString).start.row).trim();
      expect(line()).equals('debugger;');
      await model.stepOver();
      await model.selectFrame(model.continuation.currentFrame);
      expect(line()).equals('this.removedOnce = true;');
      const targetRow = pane.textString.split('\n').findIndex(line => line.trim() === 'return super.remove();');
      pane.selection.range = { start: { row: targetRow, column: 4 }, end: { row: targetRow, column: 4 } };
      await model.selectFrame((await model.runToCursor()).currentFrame);
      expect([pane.selection.range.start.row, pad.removedOnce]).deep.equals([targetRow, true]);
      expect([await model.proceed(), pad.owner]).deep.equals([pad, null]);
      const closures = await debuggerFor(run(k.s1, null, [[1]], { this: k }));
      expect(closures.ui.sourcePane.getLine(lineRangeForFrame(closures.continuation.currentFrame, closures.ui.sourcePane.textString).start.row).trim())
        .equals('debugger;');
      expect(await closures.proceed()).equals(1);
    }, mod => mod.setDebuggingEnabled(true)));

  it('shows the super call as the current line of a constructor that runs its superclass constructor, and steps to its end', () => withModule('shapes.js',
    'export class Shape {\n  constructor (size) {\n    debugger;\n    this.size = size;\n  }\n}\n' +
    'export class Square extends Shape {\n  constructor (size) {\n    super(size * 2);\n    this.square = true;\n  }\n}\n' +
    'export function square (size) { return new Square(size); }\n',
    async ({ square }) => {
      const model = await debuggerFor(run(square, null, [2])), pane = model.ui.sourcePane;
      const lines = () => model.continuation.frames().map(frame => {
        const range = lineRangeForFrame(frame, pane.textString);
        return range && pane.getLine(range.start.row).trim();
      });
      const step = async action => { await model[action](); await model.selectFrame(model.continuation.currentFrame); return lines()[0]; };
      expect(lines()).deep.equals(['debugger;', 'super(size * 2);', 'export function square (size) { return new Square(size); }']);
      expect([await step('stepOut'), await step('stepOver'), await step('stepOver')]).deep.equals(['super(size * 2);', 'this.square = true;', '}']);
      const result = await model.proceed();
      expect([result.size, result.square]).deep.equals([4, true]);
    }));

  it('opens a stop in a closure that a class method created in its editable module', () => withModule('closures.js',
    'export class K {\n  mThen() {\n    return Promise.resolve(1).then(v => {\n      debugger;\n      return v + 1;\n    });\n  }\n}\n',
    async ({ K }, { mod }) => {
      const runtime = installModuleDebugger(System), open = runtime.open;
      let model;
      runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
      try {
        const pending = new K().mThen();
        await promise.waitFor(5000, () => model);
        const frame = model.continuation.currentFrame, pane = model.ui.sourcePane;
        expect([moduleUrlForFrame(frame), pane.readOnly, model.view.getWindow().title.endsWith('closures.js')]).deep.equals([mod.id, false, true]);
        expect(pane.getLine(lineRangeForFrame(frame, pane.textString).start.row).trim()).equals('debugger;');
        expect([await model.proceed(), await pending]).deep.equals([2, 2]);
      } finally { runtime.open = open; }
    }, mod => mod.setDebuggingEnabled(true)));

  it('runs the pending finally blocks of an async method stopped at an exception after an await when its debugger closes', () => withModule('form.js',
    'import { ViewModel } from "lively.morphic";\nimport { promise } from "lively.lang";\nexport class FormModel extends ViewModel {\n' +
    '  static get properties () { return { submitting: { defaultValue: false }, log: { initialize () { this.log = []; } } }; }\n' +
    '  async submit (fail) {\n    this.submitting = true;\n    try {\n      await promise.delay(1);\n      if (fail) throw new Error("offline");\n' +
    '      this.log.push("sent");\n    } finally {\n      this.submitting = false;\n      this.log.push("idle");\n    }\n  }\n}\n',
    async ({ FormModel }) => {
      const runtime = installModuleDebugger(System), open = runtime.open;
      let model;
      runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
      try {
        const form = new FormModel(), pending = form.submit(true);
        await promise.waitFor(5000, () => model);
        expect([model.continuation.exception?.message, form.submitting, form.log], 'the stop is before the finally block').deep.equals(['offline', true, []]);
        await model.closeDebugger();
        expect([await pending, form.submitting, form.log], 'closing runs the finally block').deep.equals([undefined, false, ['idle']]);
      } finally { runtime.open = open; }
    }, mod => mod.setDebuggingEnabled(true)));

  // A module that is no component module defines a component with a button part, whose view model binds the button's
  // signal to a handler with a debugger statement.
  it('defines the components of a module with a debugger statement, whose parts and view model bindings work and whose handlers stop', () => withModule('panel.js',
    'import { ViewModel, component, part } from "lively.morphic";\nimport { SystemButton } from "lively.components/buttons.cp.js";\n' +
    'export class PanelModel extends ViewModel {\n  static get properties () {\n' +
    '    return { fired: { defaultValue: 0 }, pause: { defaultValue: false }, bindings: { get () { return [{ target: "go", signal: "fire", handler: "onGo" }]; } } };\n' +
    '  }\n  onGo () {\n    if (this.pause) debugger;\n    this.fired++;\n  }\n}\n' +
    'export const Panel = component({ defaultViewModel: PanelModel, name: "panel", submorphs: [part(SystemButton, { name: "go" })] });\n',
    async ({ Panel }, { mod }) => {
      const meta = Panel[Symbol.for('lively-module-meta')];
      expect([mod.debuggingEnabled, Panel.isComponentDescriptor, meta?.moduleId, meta?.exportedName]).deep.equals([true, true, mod.shortName(), 'Panel']);
      const panel = $world.addMorph(part(Panel)), go = panel.get('go');
      const runtime = installModuleDebugger(System), open = runtime.open;
      let model;
      runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
      try {
        expect([panel.submorphs.map(morph => morph.name), go?.get('label')?.textString]).deep.equals([['go'], 'a button']);
        signal(go, 'fire');
        expect(panel.viewModel.fired, 'the binding runs the handler').equals(1);
        panel.viewModel.pause = true;
        signal(go, 'fire');
        await promise.waitFor(5000, () => model);
        const pane = model.ui.sourcePane;
        expect(pane.getLine(lineRangeForFrame(model.continuation.currentFrame, pane.textString).start.row).trim()).equals('if (this.pause) debugger;');
        await model.proceed();
        expect(panel.viewModel.fired).equals(2);
      } finally { runtime.open = open; panel.remove(); }
    }));

  // A debugged morph class derives its fill with a getter that stops, as the list items and buttons of lively.components
  // derive theirs; the renderer reads the fill of the morph in each frame until it renders the morph.
  it('opens one debugger for a stopping fill getter that the renderer reads, while the world keeps rendering the morph', () => withModule('swatch.js',
    'import { Morph } from "lively.morphic";\nimport { Color } from "lively.graphics";\nexport class Swatch extends Morph {\n' +
    '  static get properties () {\n    return { selected: { defaultValue: false }, fill: { derived: true, get () {\n      debugger;\n' +
    '      return this.selected ? Color.red : Color.green;\n    } } };\n  }\n}\n',
    async ({ Swatch }) => {
      const runtime = installModuleDebugger(System), open = runtime.open, requests = [], models = [], renderErrors = [], error = console.error;
      const frames = async count => { for (let i = 0; i < count; i++) await new Promise(resolve => requestAnimationFrame(resolve)); };
      // The first two requests open debugger windows; the test records any further request without a window.
      runtime.open = async (continuation, callbacks) => {
        requests.push(callbacks);
        if (requests.length <= 2) models.push(await debuggerFor(continuation, callbacks));
      };
      console.error = (...args) => /Error rendering morphs/.test(String(args[0])) ? renderErrors.push(String(args[1])) : error.apply(console, args);
      // The world tells in a status message that the renderer's reads run past the stop.
      const statusMessages = [], setStatusMessage = $world.setStatusMessage;
      $world.setStatusMessage = function (message, ...rest) { statusMessages.push(String(message)); return setStatusMessage.call(this, message, ...rest); };
      const swatch = $world.addMorph(new Swatch({ extent: pt(40, 40) }));
      const background = () => swatch.env.renderer.getNodeForMorph(swatch)?.style.background;
      try {
        await frames(10);
        expect([requests.length, renderErrors.length], 'one window for ten frames, of which the first fails').deep.equals([1, 1]);
        expect(statusMessages.filter(message => message.includes('runs past its stop: the debugger window of that stop is opening')),
          'one status message for the reads while the window opens').length(1);
        await promise.waitFor(5000, () => models.length);
        await frames(5);
        const [model] = models, pane = model.ui.sourcePane, green = background();
        expect([requests.length, !!green], 'the fill renders while the window is open').deep.equals([1, true]);
        expect(pane.getLine(lineRangeForFrame(model.continuation.currentFrame, pane.textString).start.row).trim()).equals('debugger;');
        swatch.selected = true;
        await frames(5);
        expect([requests.length, background() !== green], 'a change renders while the window is open').deep.equals([1, true]);
        expect((await model.proceed())?.equals(Color.red), 'Proceed completes the stopped read with the selected state').equals(true);
        // Once the window is closed, the next read of the fill stops again, by the renderer or by another reader.
        swatch.selected = false;
        await promise.waitFor(5000, () => models.length === 2);
        expect([requests.length, models[1].continuation.currentFrame.getPC()?.type]).deep.equals([2, 'DebuggerStatement']);
      } finally {
        swatch.remove();
        for (const callbacks of requests.slice(2)) callbacks.onCancel();
        console.error = error;
        delete $world.setStatusMessage;
        if ($world.setStatusMessage !== setStatusMessage) $world.setStatusMessage = setStatusMessage;
        runtime.open = open;
      }
    }));

  it('keeps the current line visible after a save moves the code', () => withModule('moved.js',
    'export class Counter {\n task() {\n  let value = 2;\n  debugger;\n  return value;\n }\n}',
    async ({ Counter }, { file }) => {
      const model = await debuggerFor(run(Counter.prototype.task, null, [], { this: new Counter() })), pane = model.ui.sourcePane;
      await model.stepOver();
      pane.textString = '// moved by source edit\n'.repeat(250) + (await file.read()).replace('return value;', 'return value * 3;');
      expect(await model.saveModule()).equals(true);
      await model.applySavedMethod();
      await model.selectFrame(model.continuation.currentFrame);
      pane.env.forceUpdate();
      const row = pane.selection.start.row, box = lineNode(pane, row).getBoundingClientRect(), paneBox = bounds(pane);
      expect(pane.getLine(row).trim()).equals('return value * 3;');
      expect(pane.markers.find(marker => marker.id === 'lively-debugger-current-line').range.start.row).equals(row);
      expect(box.top).at.least(paneBox.top);
      expect(box.bottom).at.most(paneBox.bottom);
      expect(await model.proceed()).equals(6);
    }));

  it('keeps invalid drafts and protects external changes and closing from data loss', () => withModule('guard.js',
    'export class Guard { task() { debugger; return 1; } }',
    async ({ Guard }, { file }) => {
      const source = await file.read(), model = await debuggerFor(run(Guard.prototype.task, null, [], { this: new Guard() })), pane = model.ui.sourcePane;
      pane.textString = source + '\nthis is invalid JavaScript';
      expect(await model.saveModule()).equals(false);
      expect(await file.read()).equals(source);
      expect(model.hasUnsavedChanges()).equals(true);
      pane.textString = source.replace('return 1', 'return 2');
      const external = source + '\n// changed outside the debugger';
      await file.write(external);
      const prompts = await answering('confirm', false, async () => {
        expect(await model.saveModule()).equals(false);
        expect(await file.read()).equals(external);
        expect(await model.onWindowClose()).equals(false);
        expect(!!model.continuation).equals(true);
      });
      expect(prompts).deep.equals(['This module changed outside the debugger. Overwrite those changes?', 'Discard unsaved debugger module changes?']);
    }));

  it('reports failed actions with their reason', async () => {
    const model = await debuggerFor(run(fn('function outer () { function inner () {\n  let amount = 1;\n  debugger;\n  return amount;\n } return inner(); }')));
    const pane = model.ui.sourcePane, errors = [], failures = signalsOf(model.view, 'debuggerActionFailed');
    model.view.showError = error => errors.push(String(error));
    const [inner, outer] = model.continuation.frames();
    for (const [frame, act, message] of [
      [inner, () => { pane.selection.range = { start: { row: 4, column: 0 }, end: { row: 4, column: 0 } }; return model.runToCursor(); }, 'Run to Cursor failed: No executable statement on this line.'],
      [outer, () => model.runToCursor(), 'Run to Cursor failed: Select the active frame to run to a source line.'],
      [inner, () => { pane.textString += '\n// edited'; return model.runToCursor(); }, 'Run to Cursor failed: Apply Saved Method or Restart Frame before running to a line in edited source.'],
      [inner, () => model.saveModule(), 'Save Module failed: This frame has no editable module source.']
    ]) {
      await model.selectFrame(frame);
      expect(await act()).equals(false);
      expect(errors.pop()).equals(message);
      const { actionName, frame: failedFrame, error } = failures.pop();
      expect([actionName, failedFrame, String(error.message)]).deep.equals([message.split(' failed')[0], frame, message.split('failed: ')[1]]);
    }
    expect(model.continuation.currentFrame).equals(inner);
  });

  it('runs to the cursor line of a nested function without module source', async () => {
    const model = await debuggerFor(run(fn('function outer () {\n  function inner () {\n    let a = 1;\n    debugger;\n    a = 2;\n    a = 3;\n    return a;\n  }\n  return inner() * 10;\n}')));
    const pane = model.ui.sourcePane, row = pane.textString.split('\n').findIndex(line => line.trim() === 'a = 3;');
    expect(pane.textString, 'the pane shows the nested function').match(/^function inner/);
    pane.selection.range = { start: { row, column: 4 }, end: { row, column: 4 } };
    const stopped = await model.runToCursor();
    expect(stopped.currentFrame.lookup('a'), 'stopped before a = 3').equals(2);
    await model.selectFrame(stopped.currentFrame);
    expect(pane.selection.range.start.row).equals(row);
  });

  it('shows the exception of an exception stop once its debugger opens', async () => {
    const stopped = run(fn('function failing () { debugger; throw new Error("boom"); }')).resume(), shown = [];
    const showErrorFor = $world.showErrorFor;
    $world.showErrorFor = (morph, error) => { shown.push([morph, String(error)]); };
    let model;
    try { model = await debuggerFor(stopped); } finally { $world.showErrorFor = showErrorFor; }
    expect(shown.map(([morph, error]) => [morph === model.view, error])).deep.equals([[true, 'Error: boom']]);
  });

  it('shows an exception that ends the computation after a step or a restored Proceed as an uncaught error', () => withModule('failing.js',
    'export class Panel { constructor () { this.items = null; } onMouseDown (evt) { debugger; this.items.push(evt); } }',
    async ({ Panel }) => {
      const runtime = installModuleDebugger(System), open = runtime.open, { showErrorFor, logError } = $world, errors = [], statuses = [];
      let model;
      runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
      $world.showErrorFor = (morph, error) => { errors.push(String(error).split('\n')[0]); };
      $world.logError = error => { errors.push(String(error).split('\n')[0]); };
      const thrown = 'the computation threw TypeError: Cannot read properties of null (reading \'push\')';
      try {
        // An event handler of an intercepted module stops; Step Over runs into the exception, which does not stop.
        const handled = new Panel().onMouseDown('down').catch(error => error);
        await promise.waitFor(5000, () => model);
        model.view.setStatusMessage = message => statuses.push(message);
        for (let steps = 0; model.continuation && steps < 5; steps++) await model.stepOver();
        const error = await handled;
        expect([error instanceof TypeError, errors, statuses]).deep.equals([true, ['Step Over: ' + thrown], []]);
        // A restored debugger has no caller: Proceed shows the exception in the world as well.
        const stopped = model;
        new Panel().onMouseDown('again');
        await promise.waitFor(5000, () => model !== stopped);
        const restored = await debuggerFor(deserialize(serialize(model.continuation)));
        await restored.proceed();
        expect([errors.slice(1), restored.continuation]).deep.equals([['Proceed: ' + thrown], null]);
      } finally { Object.assign($world, { showErrorFor, logError }); runtime.open = open; }
    }));

  it('asks for a return value and for the result of a saved await', async () => {
    const completed = [];
    const nested = await debuggerFor(run(fn('function outer () { function inner () { return 1; } debugger; return inner() + 1; }')));
    await nested.stepOver();
    await nested.stepInto();
    expect(nested.continuation.frames()).length(2);
    const returnPrompts = await answering('prompt', '7', () => nested.returnFromFrame());
    expect(returnPrompts).deep.equals(['Return this value from the selected frame:']);
    const proceeded = signalsOf(nested.view, 'debuggerProceed'), resumed = nested.continuation;
    expect(await nested.proceed()).equals(8);
    expect(proceeded).deep.equals([resumed]);
    const receiver = { calls: 0, later () { this.calls++; return new Promise(() => {}); } };
    const stopped = run(fn('async function task () { debugger; let value = await this.later(); return value + this.calls; }'), null, [], { this: receiver });
    let pending;
    try { new Interpreter({ captureErrors: true }).runFromPC(stopped.currentFrame); } catch (error) { pending = Continuation.fromUnwindException(error); }
    const restored = await debuggerFor(deserialize(serialize(pending)), { onComplete: value => completed.push(value) });
    let result;
    const awaitPrompts = await answering('prompt', 'this.calls + 4', async () => { result = await restored.proceed(); });
    expect(awaitPrompts).deep.equals(['This await was saved before its operation completed. Supply the awaited result:']);
    expect([result, completed]).deep.equals([6, [6]]);
  });

  it('abandons the computation when its debugger closes while asking for a saved await result', async () => {
    const receiver = { calls: 0, later () { this.calls++; return new Promise(() => {}); } }, callbacks = [];
    const stopped = run(fn('async function task () { debugger; let value = await this.later(); this.calls += 10; return value; }'), null, [], { this: receiver });
    let pending, answer;
    try { new Interpreter({ captureErrors: true }).runFromPC(stopped.currentFrame); } catch (error) { pending = Continuation.fromUnwindException(error); }
    const restored = await debuggerFor(deserialize(serialize(pending)), {
      onComplete: value => callbacks.push(['complete', value]), onCancel: () => callbacks.push(['cancel'])
    });
    const copy = restored.continuation.currentFrame.getThis(), prompt = $world.prompt;
    $world.prompt = () => new Promise(resolve => { answer = resolve; });
    try {
      const proceeding = restored.proceed();
      await restored.closeDebugger();
      answer('1');
      await proceeding;
    } finally { $world.prompt = prompt; }
    expect([callbacks, copy.calls], 'the answer after closing runs nothing').deep.equals([[['cancel']], 1]);
  });

  it('keeps the native caller pending when its debugger is closed during Proceed', async () => {
    let resolveAwait, model, completed = false;
    const pending = new Promise(resolve => { resolveAwait = resolve; });
    const stopped = run(fn('async function task () { debugger; return await pending; }'), null, [], { pending });
    // The module debugger of the IDE opens the stop through `debuggerFor` while the test runs.
    const runtime = installModuleDebugger(System), open = runtime.open;
    runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
    try {
      const caller = runtime.deliver(stopped).then(value => { completed = true; return value; });
      while (!model) await new Promise(resolve => setTimeout(resolve, 10));
      const proceeding = model.proceed();
      await model.closeDebugger();
      await Promise.resolve(); await Promise.resolve();
      expect(completed, 'closing a running Proceed does not resolve the caller').equals(false);
      resolveAwait(42);
      expect(await proceeding).equals(42);
      expect(await caller, 'the caller receives the result').equals(42);
    } finally {
      runtime.open = open;
      resolveAwait(42);
    }
  });

  it('completes Proceed of a function that returns a rejecting promise and gives that promise to its native caller', async () => {
    const stopped = run(fn('function save () { debugger; return Promise.reject(new Error("cannot save")); }'));
    const runtime = installModuleDebugger(System), open = runtime.open;
    let model;
    runtime.open = async (continuation, callbacks) => { model = await debuggerFor(continuation, callbacks); };
    try {
      const caller = runtime.deliver(stopped).then(() => 'fulfilled', error => error.message);
      while (!model) await new Promise(resolve => setTimeout(resolve, 10));
      const failures = signalsOf(model.view, 'debuggerActionFailed');
      const result = await model.proceed();
      expect([result?.isReturnCompletion, failures.length, model.continuation], 'Proceed completes the computation').deep.equals([true, 0, null]);
      expect(await caller, 'the native caller receives the rejection').equals('cannot save');
    } finally { runtime.open = open; }
  });

  it('delivers the stops of computations at native callers to the module debugger of the IDE', async () => {
    const runtime = System.get('@lively-env').moduleDebugger, open = runtime.open, reasons = [];
    runtime.open = (continuation, { onComplete }) => { reasons.push(continuation.reason); onComplete(); };
    try {
      const { returnValue } = run(fn('function task () { const log = []; new Map([[1, "a"]]).forEach(function (value) { debugger; log.push(value); }); return log; }'));
      expect([returnValue, reasons]).deep.equals([[], ['debugger']]);
    } finally { runtime.open = open; }
  });

  it('ignores further actions while the resumed computation waits for its await', async () => {
    let resolveLater;
    const receiver = { count: 0, later () { return new Promise(resolve => { resolveLater = resolve; }); } };
    const model = await debuggerFor(run(fn('async function task () { debugger; let value = await this.later(); this.count += value; return this.count; }'), null, [], { this: receiver }));
    const proceeding = model.proceed();
    expect(model.continuation.reason, 'the debugger shows the pending await').equals('await');
    const ignored = [model.proceed(), model.stepOver(), model.runToCursor()];
    resolveLater(5);
    expect(await Promise.all(ignored)).deep.equals([false, false, false]);
    expect([await proceeding, receiver.count]).deep.equals([5, 5]);
  });

  it('delivers the completion of a running Proceed once when its debugger closed with discarded drafts', () => withModule('closing.js',
    'export class Task { async run(later) { debugger; return (await later) + 1; } }',
    async ({ Task }) => {
      let resolveLater;
      const later = new Promise(resolve => { resolveLater = resolve; }), callbacks = [];
      const model = await debuggerFor(run(Task.prototype.run, null, [later], { this: new Task() }), {
        onComplete: value => callbacks.push(['complete', value]), onCancel: () => callbacks.push(['cancel'])
      });
      model.ui.sourcePane.textString += '\n// unsaved draft';
      const proceeding = model.proceed();
      expect(await answering('confirm', true, () => model.closeDebugger())).deep.equals(['Discard unsaved debugger module changes?']);
      resolveLater(41);
      expect(await proceeding).equals(42);
      expect([callbacks, model.hasUnsavedChanges()]).deep.equals([[['complete', 42]], false]);
    }, mod => mod.setDebuggingEnabled(false)));

  it('opens the debugger for the anonymous default exports of modules, whose Proceed gives the native result', async () => {
    const shapes = [
      ['function.js', 'export default function (x) {\n  debugger;\n  return x + 1;\n}\n', exports => exports.default(1), 'default', 2],
      ['async.js', 'export default async function (x) {\n  debugger;\n  return x + 5;\n}\n', exports => exports.default(1), 'default', 6],
      ['class.js', 'export default class {\n  run (x) {\n    debugger;\n    return x + 100;\n  }\n}\n', exports => new exports.default().run(1), 'run', 101]
    ];
    for (const [name, source, call, frameName, result] of shapes) {
      await withModule('anonymous-default-' + name, source, async exports => {
        // The module debugger of the IDE opens the stop in a debugger window.
        const windows = $world.getWindows(), pending = call(exports);
        const win = await promise.waitFor(5000, () => $world.getWindows().find(win => !windows.includes(win) && win.targetMorph?.viewModel?.continuation));
        const model = win.targetMorph.viewModel, pane = model.ui.sourcePane;
        try {
          expect([model.ui.stackList.items[0].string, pane.getLine(lineRangeForFrame(model.selectedFrame, pane.textString).start.row).trim()], name)
            .deep.equals(['#0  ' + frameName, 'debugger;']);
          expect([await model.proceed(), await pending], name).deep.equals([result, result]);
        } finally { if (win.world()) await model.closeDebugger(); }
      });
    }
  });

  it('runs a computation on as without the debugger when its debugger cannot open', () => withModule('unopened.js',
    'export function steps (log) {\n  for (const step of [1, 2]) {\n    debugger;\n    log.push(step);\n  }\n  return log;\n}\n' +
    'export function failing (log) {\n  try {\n    throw new Error("offline");\n  } finally {\n    log.push("finally");\n  }\n}\n',
    async ({ steps, failing }) => {
      const runtime = installModuleDebugger(System), open = runtime.open, warn = console.warn, warnings = [];
      runtime.open = async () => { throw new Error('no world'); };
      console.warn = (...args) => String(args[0]).includes('the debugger cannot open') ? warnings.push(args.map(String).join(' ')) : warn.apply(console, args);
      try {
        // Both stops of the first computation run past with one warning; the exception of the second reaches its caller.
        expect(await steps([])).deep.equals([1, 2]);
        const log = [], error = await Promise.resolve().then(() => failing(log)).then(() => null, error => error);
        expect([error?.message, log]).deep.equals(['offline', ['finally']]);
        expect(warnings.map(warning => warning.includes('Error: no world'))).deep.equals([true, true]);
      } finally { runtime.open = open; console.warn = warn; }
    }, mod => mod.setDebuggingEnabled(true)));
});
