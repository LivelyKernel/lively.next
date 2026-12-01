/* global System, describe, it, afterEach */
import { expect } from 'mocha-es6';
import { pt } from 'lively.graphics';
import { resource } from 'lively.resources';
import { promise } from 'lively.lang';
import * as modules from 'lively.modules';
import { localInterface, serverInterfaceFor } from 'lively-system-interface';
import { createMorphSnapshot, loadMorphFromSnapshot } from 'lively.morphic/serialization.js';
import { browse } from '../../js/browser/ui.cp.js';
import { BrowserModel, PackageTreeData } from '../../js/browser/index.js';

describe('system browser client/server switching', function () {
  // Source-world tree refreshes also list files and render the browser columns.
  this.timeout(240000);
  let browser;
  afterEach(() => browser?.view.getWindow().remove());

  it('keeps the environment control disabled until its selection is refreshed', async () => {
    const environment = promise.deferred();
    const control = {
      deactivated: false,
      enable () { this.deactivated = false; },
      disable () { this.deactivated = true; }
    };
    const state = {};
    const context = { ui: { moduleEnvironment: control }, state,
      systemInterface: { moduleEnvironment: () => environment.promise } };
    const update = BrowserModel.prototype.updateModuleEnvironmentControl.call(context, { url: 'file:///test.js' });
    try {
      expect(control.deactivated).equals(true);
    } finally { environment.resolve({ environments: ['server'] }); }
    await update;
    expect(control.selection).equals('server');
    expect(control.deactivated).equals(false);
    state.isChangingModuleEnvironment = true;
    await BrowserModel.prototype.updateModuleEnvironmentControl.call(context, { url: 'file:///test.js' }, { environments: ['client'] });
    expect(control.deactivated).equals(true);
  });

  it('keeps the source package and module context across backend switches', async () => {
    browser = (await browse({ packageName: 'lively.lang', moduleName: 'index.js' })).viewModel;
    const remote = serverInterfaceFor(new URL('eval', System.baseURL).href);
    const source = await resource(new URL('lively.lang/index.js', System.baseURL).href).read();
    const serverPackage = await remote.getPackage('lively.lang');
    const before = await remote.getPackages();
    for (const backend of [remote, 'local']) {
      await browser.setEvalBackend(backend);
      const expectedURL = backend === 'local'
        ? new URL('lively.lang', System.baseURL).href : serverPackage.url;
      expect(browser.selectedPackage.url).equals(expectedURL);
      expect(browser.selectedModule.url).equals(expectedURL + '/index.js');
      expect(browser.ui.sourceEditor.textString).equals(source);
      const packages = browser.ui.columnView.treeData.root.subNodes.filter(p => p.name === 'lively.lang');
      expect(packages.map(p => p.pkg.url)).deep.equals([expectedURL]);
      let result = await browser.editorPlugin.runEval('arr.range(1, 3)');
      expect(result.isError).equals(false, String(result.value));
      expect(result.value).deep.equals([1, 2, 3]);
      await browser.selectModuleNamed('array.js', false);
      result = await browser.editorPlugin.runEval('range(3, 5)');
      expect(result.isError).equals(false, String(result.value));
      expect(result.value).deep.equals([3, 4, 5]);
      await browser.selectModuleNamed('index.js', false);
      expect(browser.ui.sourceEditor.textString).equals(source);
    }
    const after = await remote.getPackages();
    expect(after.filter(p => p.name === 'lively.lang').map(p => p.url))
      .deep.equals(before.filter(p => p.name === 'lively.lang').map(p => p.url));
    const httpCopies = await remote.coreInterface.runEvalAndStringify(`
      Object.keys(System.get('@lively-env').loadedModules)
        .filter(id => id.startsWith(${JSON.stringify(System.baseURL + 'lively.lang/')}))`);
    expect(httpCopies).deep.equals([]);
  });

  it('edits module environments through the control and preserves package metadata', async () => {
    const remote = serverInterfaceFor(new URL('eval', System.baseURL).href);
    const name = 'browser-environment-fixture-' + Date.now();
    const directory = resource(System.baseURL).join('.' + name).asDirectory();
    const remoteDirectory = resource((await remote.getConfig()).baseURL).join('.' + name).asDirectory();
    const manifest = directory.join('package.json');
    const config = {
      name, version: '1.0.0', main: 'nested/shared.js', description: 'Preserve me',
      lively: {
        environments: ['client'], ide: { exclude: ['assets'] },
        meta: { 'nested/*.js': { environments: ['client'] }, 'nested/shared.js': { custom: 'Preserve me too' } }
      }
    };
    const source = 'export const answer = 42;\n';
    await localInterface.coreInterface.resourceCreateFiles(directory.url, {
      'package.json': JSON.stringify(config, null, 2), nested: { 'shared.js': source }
    });
    try {
      await localInterface.registerPackage(directory.asFile().url);
      await remote.registerPackage(remoteDirectory.asFile().url);
      browser = (await browse({ packageName: name, moduleName: 'nested/shared.js' })).viewModel;
      const control = browser.ui.moduleEnvironment;
      expect(control.owner.name, 'environment control belongs beside the module status icons').equals('clipboard controls');
      expect(control.width <= 120 && control.height <= 30, 'environment dropdown is compact').equals(true);
      expect(browser.view.getSubmorphNamed('module environment controls'), 'no extra environment row above the tabs').equals(null);
      expect(control.viewModel.listMorph.items.map(item => item.value)).deep.equals(['client', 'shared', 'server']);
      expect(browser.selectedModule?.url).equals(directory.join('nested/shared.js').url);
      expect(control.selection, 'initial module environment').equals('client');
      expect(await manifest.readJson(), 'synchronizing the dropdown must not edit package.json').deep.equals(config);
      const choose = async mode => {
        control.selection = mode;
        await promise.waitFor(60000, () => !browser.state.isChangingModuleEnvironment && !control.viewModel.deactivated);
        expect(control.selection).equals(mode);
        expect(control.get('label').textString).includes({client: 'Client-only', shared: 'Shared', server: 'Server-only'}[mode]);
        const saved = await manifest.readJson();
        const environments = { client: ['client'], shared: ['client', 'server'], server: ['server'] }[mode];
        expect(saved.lively.meta['nested/shared.js'].environments).deep.equals(environments);
        expect(saved.description).equals(config.description);
        expect(saved.lively.environments).deep.equals(['client']);
        expect(saved.lively.ide).deep.equals(config.lively.ide);
        expect(saved.lively.meta['nested/*.js']).deep.equals(config.lively.meta['nested/*.js']);
        expect(saved.lively.meta['nested/shared.js'].custom).equals('Preserve me too');
        expect((await browser.systemInterface.moduleEnvironment(browser.selectedModule.url)).environments).deep.equals(environments);
      };
      await choose('shared');
      await choose('client');
      await browser.setEvalBackend(remote);
      expect(control.viewModel.deactivated).equals(false);
      expect(control.selection).equals('client');
      expect(browser.ui.sourceEditor.readOnly).equals(true);
      await choose('shared');
      expect(browser.ui.sourceEditor.readOnly).equals(false);
      expect(browser.ui.sourceEditor.textString).equals(source);
      expect((await browser.editorPlugin.runEval('answer + 1')).value).equals(43);
      await choose('server');
      await browser.setEvalBackend('local');
      expect(control.selection).equals('server');
      expect(browser.ui.sourceEditor.readOnly).equals(true);
      await choose('shared');
      expect(browser.ui.sourceEditor.readOnly).equals(false);
      expect(browser.ui.sourceEditor.textString).equals(source);
      expect((await browser.editorPlugin.runEval('answer + 1')).value).equals(43);
      const unsaved = source + '// unsaved changes\n';
      browser.ui.sourceEditor.textString = unsaved;
      const warn = browser.warnForUnsavedChanges;
      browser.warnForUnsavedChanges = async () => false;
      try {
        await choose('client');
        expect(browser.ui.sourceEditor.textString).equals(unsaved);
        expect(browser.hasUnsavedChanges()).equals(true);
        await choose('shared');
        expect(browser.ui.sourceEditor.textString).equals(unsaved);
        expect(await browser.setModuleEnvironment('server')).equals(false);
        expect(browser.ui.sourceEditor.textString).equals(unsaved);
        expect(control.selection).equals('shared');
        expect((await manifest.readJson()).lively.meta['nested/shared.js'].environments).deep.equals(['client', 'server']);
        let confirmations = 0;
        browser.warnForUnsavedChanges = async () => { confirmations++; return true; };
        expect(await browser.setModuleEnvironment('server')).equals(true);
        expect(confirmations).equals(1);
        expect(browser.ui.sourceEditor.readOnly).equals(true);
        expect(await directory.join('nested/shared.js').read()).equals(source);
      } finally { browser.warnForUnsavedChanges = warn; }
      await choose('shared');
      expect(await browser.setModuleEnvironment('__proto__')).equals(false);
      await browser.selectModuleNamed('package.json', false);
      expect(control.viewModel.deactivated).equals(true);
    } finally {
      browser?.view.getWindow().remove();
      browser = null;
      await localInterface.removePackage(directory.asFile().url);
      await remote.removePackage(remoteDirectory.asFile().url);
      await directory.remove();
    }
  });

  it('blocks frontend modules on the server and server modules on the client', async () => {
    browser = (await browse({ packageName: 'lively.morphic', moduleName: 'world.js' })).viewModel;
    const remote = serverInterfaceFor(new URL('eval', System.baseURL).href);
    await browser.setEvalBackend(remote);
    expect(browser.state.moduleEnvironmentError, 'frontend module on server').includes('client only');
    expect(browser.ui.sourceEditor.readOnly).equals(true);
    const source = await remote.moduleRead(browser.selectedModule.url);
    await browser.save();
    expect(await remote.moduleRead(browser.selectedModule.url)).equals(source);
    let result = await browser.editorPlugin.runEval('globalThis.browserEnvironmentExecuted = true');
    expect(result.isError).equals(true);
    expect(String(result.value)).includes('client only');
    result = await remote.runEval('globalThis.browserEnvironmentExecuted', { targetModule: 'lively://browser-test/environment' });
    expect(result.value).equals(undefined);
    await browser.browse({ packageName: 'lively.server', moduleName: 'server.js' });
    expect(browser.state.moduleEnvironmentError).equals(null);
    expect(browser.selectedModule.url.startsWith('file:')).equals(true);
    await browser.setEvalBackend('local');
    expect(browser.state.moduleEnvironmentError, 'server module after returning to client').includes('server only');
    expect(browser.ui.sourceEditor.readOnly).equals(true);
    let error;
    try { await browser.editorPlugin.runEval('1 + 1'); } catch (err) { error = err; }
    expect(String(error)).includes('server only');
  });
});

describe('system browser package list', () => {
  it('lists the selected project while none of its modules are loaded', async () => {
    const projectURL = name => System.baseURL + 'local_projects/' + name;
    const selected = { name: 'selected', url: projectURL('selected'), modules: [] };
    const unselected = { name: 'unselected', url: projectURL('unselected'), modules: [] };
    const tree = new PackageTreeData({
      browser: {
        selectedPackage: { ...selected },
        systemInterface: {
          getPackages: async () => [selected, unselected],
          getConfig: async () => ({ baseURL: System.baseURL })
        }
      }
    });
    for (const modules of [[], [{ name: selected.url + '/package.json' }]]) {
      selected.modules = unselected.modules = modules;
      expect((await tree.listAllPackages()).map(node => node.name)).deep.equals(['selected']);
    }
  });

  it('selects a package before expanding the package list to it', async () => {
    const pkg = { name: 'selected', address: 'selected', url: 'selected' };
    const steps = [];
    const browserModel = {
      systemInterface: { getPackage: async () => pkg },
      ui: { columnView: { treeData: { root: {} }, setExpandedPath: async () => { steps.push('expand'); } } },
      onPackageSelected: async p => { steps.push('select ' + p.name); },
      whenPackageUpdated: async () => {}
    };
    expect(await BrowserModel.prototype.selectPackageNamed.call(browserModel, 'selected')).equals(pkg);
    expect(steps).deep.equals(['select selected', 'expand']);
  });
});

describe('system browser modules', () => {
  it('load in any order: the browser UI is in no import cycle', function () {
    // A world that loads modules from source evaluates the browser UI after every module that it imports, also when
    // another module, such as the debugger UI, imports the browser model (browser/index.js) first.
    const ui = modules.module('lively.ide/js/browser/ui.cp.js');
    // The modules of a bundle have no import records.
    if (!ui.directRequirements().length) this.skip();
    expect(ui.requirements().map(m => m.id)).not.include(ui.id);
  });
});

describe('system browser serialization', function () {
  this.timeout(120000);
  let browser;
  afterEach(() => browser?.view.getWindow()?.remove());

  it('serializes and restores a world with an open System Browser and multiple tabs', async () => {
    browser = (await browse({ packageName: 'lively.lang', moduleName: 'index.js' })).viewModel;
    await browser.selectModuleNamed('array.js', false);
    browser.ui.sourceEditor.scroll = pt(0, 42);
    const tabs = browser.ui.tabs;
    tabs.addTab('Second Tab', {
      config: { packageName: 'lively.lang', moduleName: 'string.js', scroll: pt(0, 12) },
      history: { left: [], right: [], navigationInProgress: null }
    }, false);
    // Include a history entry without a module to verify null-safe serialization.
    browser.state.history.left.unshift({
      package: browser.selectedPackage,
      module: null,
      cursor: { row: 0, column: 0 },
      scroll: pt(0, 7)
    });

    const snapshot = await createMorphSnapshot($world, { moduleManager: modules });
    const restoredWorld = await loadMorphFromSnapshot(snapshot, { moduleManager: modules });
    const restoredBrowserView = restoredWorld.getWindows()
      .map(w => w.targetMorph)
      .find(m => m?.isBrowser);
    expect(restoredBrowserView, 'restored world contains System Browser').to.be.ok;

    const restored = restoredBrowserView.viewModel;
    if (restored._restorePromise) await restored._restorePromise;
    expect(restored.ui.tabs.tabs.length).equals(2);
    expect(restored.ui.tabs.tabs[1].caption).equals('Second Tab');
    expect(restored.ui.tabs.tabs[1].selected).equals(false);
    expect(restored.ui.tabs.selectedTab).equals(restored.ui.tabs.tabs[0]);
    expect(restored.selectedPackage?.name).equals('lively.lang');
    expect(restored.selectedModule?.nameInPackage).equals('array.js');
    expect(restored.state.history.left[0].scroll.isPoint).equals(true);
    expect(restored.state.history.left[0].scroll).equals(pt(0, 7));
    expect(restored.state.history.left[1].module?.url).includes('lively.lang/index.js');
  });
});

describe('system browser test commands', function () {
  this.timeout(120000);
  let browser;
  afterEach(() => {
    browser?.view.getWindow()?.remove();
    browser = null;
    $world.get('test runner window')?.remove();
  });

  it('runs a single test, a suite, and setup hooks at point', async () => {
    const pkgName = 'browser-test-at-point-' + Date.now();
    const directory = resource(System.baseURL).join('.' + pkgName).asDirectory();
    const pkgUrl = directory.asFile().url;
    const testSource = [
      '/* global describe, it, before */',
      "import { expect } from 'mocha-es6';",
      "describe('suite a', () => {",
      '  before(() => { globalThis.__browserSetupRuns = (globalThis.__browserSetupRuns || 0) + 1; });',
      "  it('first', () => { expect(1 + 1).equals(2); });",
      "  it('first extra', () => { expect(2 + 2).equals(4); });",
      '});',
      "describe('suite b', () => {",
      "  it('other', () => { expect(true).equals(true); });",
      '});'
    ].join('\n');
    await localInterface.coreInterface.resourceCreateFiles(directory.url, {
      'package.json': JSON.stringify({ name: pkgName, version: '1.0.0' }),
      'a-test.js': testSource
    });
    delete globalThis.__browserSetupRuns;
    const wasRunning = System._testsRunning;
    try {
      await localInterface.registerPackage(pkgUrl);
      browser = (await browse({ packageName: pkgName, moduleName: 'a-test.js' })).viewModel;
      const ed = browser.ui.sourceEditor;

      // Cursor inside `it('first', ...)`
      ed.cursorPosition = ed.indexToPosition(ed.textString.indexOf("it('first'") + 12);
      System._testsRunning = false;
      const singleRecord = await browser.view.execCommand('run tests at point');
      const byTitle = record => Object.fromEntries(
        record.tests.filter(t => t.type === 'test').map(t => [t.fullTitle, t.state || 'not-run'])
      );
      expect(byTitle(singleRecord)).deep.equals({
        'suite a first': 'succeeded',
        'suite a first extra': 'not-run',
        'suite b other': 'not-run'
      });

      // Cursor on `describe('suite a', ...)` header (outside `it(...)`)
      ed.cursorPosition = ed.indexToPosition(ed.textString.indexOf("describe('suite a'") + 10);
      System._testsRunning = false;
      const suiteRecord = await browser.view.execCommand('run tests at point');
      expect(byTitle(suiteRecord)).deep.equals({
        'suite a first': 'succeeded',
        'suite a first extra': 'succeeded',
        'suite b other': 'not-run'
      });

      // Cursor inside `it('first', ...)` -> run setup code (`before`)
      globalThis.__browserSetupRuns = 0;
      ed.cursorPosition = ed.indexToPosition(ed.textString.indexOf("it('first'") + 12);
      await browser.view.execCommand('run setup code of tests (before and beforeEach)');
      expect(globalThis.__browserSetupRuns).equals(1);
    } finally {
      System._testsRunning = wasRunning;
      delete globalThis.__browserSetupRuns;
      browser?.view.getWindow()?.remove();
      browser = null;
      $world.get('test runner window')?.remove();
      await localInterface.removePackage(pkgUrl);
      await directory.remove();
    }
  });
});
