/* global System */
import { Color, Rectangle, pt } from 'lively.graphics';
import { arr, tree, Path, obj, fun, promise, string } from 'lively.lang';

import {
  Morph,
  easings,
  config,
  Icon,
  ViewModel, part, component
} from 'lively.morphic';

import { TreeData } from 'lively.components/tree.js';

import { editableFiles, listEditableFilesInDir, listJSONScope } from './tree.js';
import JavaScriptEditorPlugin from '../editor-plugin.js';
import JSONEditorPlugin from '../../json/editor-plugin.js';
import JSXEditorPlugin from '../../jsx/editor-plugin.js';
import EvalBackendChooser from '../eval-backend-ui.js';
import browserCommands from './commands.js';

// -=-=-=-=-=-
// Browser UI
// -=-=-=-=-=-

import { categorizer, parse, query, fuzzyParse } from 'lively.ast';
import { testsFromSource } from '../../test-runner.js';
import * as modules from 'lively.modules/index.js';
import DarkTheme from '../../themes/dark.js';
import DefaultTheme from '../../themes/default.js';
import { objectReplacementChar } from 'lively.morphic/text/document.js';
import { serverInterfaceFor, localInterface } from 'lively-system-interface/index.js';

import { mdCompiler } from '../../md/compiler.js';
import MarkdownEditorPlugin from '../../md/editor-plugin.js';

import { ColumnListDefault, ColumnListDark } from 'lively.components/muller-columns.cp.js';
import { joinPath } from 'lively.lang/string.js';
import * as LoadingIndicator from 'lively.components/loading-indicator.cp.js';
import { noUpdate } from 'lively.bindings';
import CSSEditorPlugin from '../../css/editor-plugin.js';
import HTMLEditorPlugin from '../../html/editor-plugin.js';
import { InteractiveComponentDescriptor } from '../../components/editor.js';
import { adoptObject } from 'lively.lang/object.js';
import { resource } from 'lively.resources';
import { findComponentDef, getComponentNode } from '../../components/helpers.js';

if (!lively.FreezerRuntime) { component.DescriptorClass = InteractiveComponentDescriptor; }

export const COLORS = {
  js: Color.rgb(46, 204, 113),
  json: Color.rgb(128, 139, 150),
  md: Color.rgb(142, 68, 173),
  css: Color.rgbHex('1D365E'),
  cp: Color.rgbHex('E67E22'),
  html: Color.rgbHex('0091EA')
};

export class PackageControls extends Morph {
  focusOn (browser) {
    this._browser = browser;
  }

  onMouseUp (evt) {
    super.onMouseUp(evt);
    switch (evt.targetMorph.name) {
      case 'run all pkg tests':
        this._browser.execCommand('run all tests in package');
        break;
      case 'add pkg':
        this._browser.execCommand('add package');
        break;
      case 'remove pkg':
        this._browser.execCommand('remove package');
        break;
    }
  }
}

export class DirectoryControls extends Morph {
  focusOn (browser, dir) {
    this._browser = browser;
    this._dir = dir;
  }

  onMouseUp (evt) {
    super.onMouseUp(evt);
    if (evt.targetMorph.name === 'remove selected') {
      this.removeSelected();
    }
    if (evt.targetMorph.name === 'add file') {
      this.addFile(evt);
    }
    if (evt.targetMorph.name === 'add folder') {
      this.addFolder();
    }
  }

  // this is new behavior, that is not yet implemented on the browser
  // the browser currently just knows how to remove/add modules
  // there is no directory/file concept

  addFolder () {
    this._browser.execCommand('create new folder', { dir: this._dir });
  }

  async addFile (evt) {
    let type;
    const style = { paddingTop: '4px', fontSize: 14 };
    const menu = await this.world().openWorldMenu(evt, [
      { title: 'Select file type:' },
      { isDivider: true },
      [[...Icon.textAttribute('js-square', { ...style, fontColor: COLORS.js, fontWeight: '400' }), '  Javascript'], () => { type = 'js'; }],
      [[...Icon.textAttribute('shapes', { ...style, fontColor: COLORS.cp, fontWeight: '900' }), '  Component'], () => { type = 'cp.js'; }],
      [[...Icon.textAttribute('gear', { ...style, fontColor: COLORS.json, fontWeight: '900' }), ' JSON'], () => { type = 'json'; }],
      [[...Icon.textAttribute('markdown', { ...style, fontColor: COLORS.md, fontWeight: '400' }), ' Markdown'], () => { type = 'md'; }]
    ]);
    await menu.whenFinished();
    if (!type) return;
    this._browser.execCommand('create new module', { dir: this._dir, type });
  }

  removeSelected () {
    this._browser.execCommand('remove selected entity', { dir: this._dir });
  }
}

export class PackageTreeData extends TreeData {
  constructor (root, opts = {}) {
    const { showPkgVersion = false, showDependencyPackages = false, showHiddenFolders = false } = opts;
    super(root);
    this.showPkgVersion = showPkgVersion;
    this.showDependencyPackages = showDependencyPackages;
    this.showHiddenFolders = showHiddenFolders;
  }

  get __dont_serialize__ () { return [...super.__dont_serialize__, '_childListings', '_moduleListings']; }

  invalidate (node = this.root) {
    if (node === this.root) this._childListings = new WeakMap();
    else this._childListings?.delete(node);
    this._moduleListings = new Map();
  }

  async loadChildren (node, load) {
    const cache = this._childListings || (this._childListings = new WeakMap());
    let pending = cache.get(node);
    if (!pending || (node !== this.root && pending.settled)) {
      pending = { promise: Promise.resolve().then(load), settled: false };
      cache.set(node, pending);
    }
    try {
      const children = await pending.promise;
      if (this._childListings !== cache || cache.get(node) !== pending) return this.loadChildren(node, load);
      const previous = new Map((node.subNodes || []).map(child => [child.url, child]));
      node.subNodes = children.map(child => {
        const existing = previous.get(child.url);
        return existing ? Object.assign(existing, child, { isCollapsed: existing.isCollapsed }) : child;
      });
      // Directory contents can change outside this browser or process. Share
      // concurrent reads, but revalidate membership whenever a column reopens.
      pending.settled = true;
      return node.subNodes;
    } catch (err) {
      if (cache.get(node) === pending) cache.delete(node);
      throw err;
    }
  }

  get columnView () {
    return this.root.browser.ui.columnView;
  }

  get systemInterface () {
    return this.root.browser.systemInterface;
  }

  get editorPlugin () {
    return this.root.browser.editorPlugin;
  }

  display (node) {
    const { type, pkg, isCollapsed, isDeclaration, name } = node;
    if (type === 'package') {
      return this.displayPackage(pkg);
    } else if (isDeclaration) {
      return this.displayDeclaration(node);
    } else {
      let displayedName;
      const isSelected = this.columnView.isSelected(node);
      switch (type) {
        case 'md':
          displayedName = this.displayMarkdown(name, isSelected);
          break;
        case 'js':
        case 'mjs':
        case 'cjs':
          displayedName = this.displayModule(name, isSelected, node.isLoaded);
          break;
        case 'json':
          displayedName = this.displayJson(name, isSelected);
          break;
        case 'directory':
          displayedName = this.displayDirectory(name, !isCollapsed);
          break;
        case 'css':
          displayedName = this.displayCSS(name, isSelected);
          break;
        case 'html':
          displayedName = this.displayHTML(name, isSelected);
          break;
      }

      return [
        ...displayedName
      ];
    }
  }

  displayDeclaration (decl) {
    let icon = [];
    switch (decl.type) {
      case 'class-class-method':
        icon = ['static ', {}];
        break;
      case 'class-instance-method':
      case 'function-decl':
        icon = Icon.textAttribute('dice-d6', {
          paddingLeft: '3px',
          paddingRight: '3px'
        });
        break;
      case 'class-decl':
        icon = Icon.textAttribute('sitemap');
        break;
      case 'object-decl':
        icon = Icon.textAttribute('atom', {
          paddingLeft: '2px',
          paddingRight: '2px'
        });
        break;
      case 'array-decl':
        icon = Icon.textAttribute('list-ol', {
          paddingLeft: '2px',
          paddingRight: '2px'
        });
        break;
      case 'var-decl':
        icon = Icon.textAttribute('asterisk', {
          paddingLeft: '2px',
          paddingRight: '2px'
        });
        break;
      case 'class-class-getter':
        icon = Icon.textAttribute('arrow-right', {
          paddingLeft: '2px',
          paddingRight: '2px'
        });
        break;
      case 'class-instance-getter':
        icon = ['get ', null];
        break;
      case 'class-instance-setter':
        icon = ['set ', null];
        break;
      case 'describe':
        icon = Icon.textAttribute('vials');
        break;
      case 'xdescribe':
        icon = Icon.textAttribute('vials', { opacity: 0.5 });
        break;
      case 'it':
        icon = Icon.textAttribute('vial');
        break;
      case 'xit':
        icon = Icon.textAttribute('vial', { opacity: 0.5 });
        break;
      case 'before':
      case 'beforeEach':
      case 'after':
      case 'afterEach':
        icon = Icon.textAttribute('hammer');
        break;
    }
    return [...icon, ' ' + string.truncate(decl.name || '[PARSE_ERROR]', 18, '…'), null];
  }

  formatPackageName (pkg) {
    return this.root.browser.formatPackageName(pkg);
  }

  displayPackage (pkg) {
    let pkgNameString = pkg.name;
    if (pkg.kind === 'project') {
      pkgNameString = this.formatPackageName(pkg);
    }

    return [
      ...pkg.kind === 'project' ? Icon.textAttribute('paintbrush') : Icon.textAttribute('cube'),
      ' ' + string.truncate(this.showPkgVersion ? `${pkgNameString}@${pkg.version}` : pkgNameString, 26, '…'), {
        fontStyle: pkg.kind === 'git' ? 'italic' : 'normal'
      },
      `\t${pkg.kind}`, {
        paddingTop: '3px',
        opacity: 0.5,
        fontSize: '70%',
        textStyleClasses: ['annotation']
      }
    ];
  }

  displayDirectory (dir, isOpen) {
    return [
      ...Icon.textAttribute(isOpen ? 'folder-open' : 'folder', {
        fontWeight: '400'
      }),
      ' ' + dir, null
    ];
  }

  displayModule (mod, isSelected, isLoaded) {
    return [
      ...Icon.textAttribute(mod.endsWith('.cp.js') ? 'shapes' : 'js-square', {
        fontColor: isSelected ? Color.white : mod.endsWith('.cp.js') ? COLORS.cp : COLORS.js,
        opacity: isLoaded ? 1 : 0.5,
        fontWeight: mod.endsWith('.cp.js') ? 900 : 400
      }),
      ' ' + string.truncate(mod, 24, '…'), null
    ];
  }

  displayJson (json, isSelected) {
    return [
      ...Icon.textAttribute('gear', {
        fontColor: isSelected ? Color.white : COLORS.json,
        fontWeight: '900'
      }),
      ' ' + json, null
    ];
  }

  displayMarkdown (md, isSelected) {
    return [
      ...Icon.textAttribute('markdown', {
        fontColor: isSelected ? Color.white : COLORS.md
      }),
      ' ' + md, null
    ];
  }

  displayCSS (css, isSelected) {
    return [
      ...Icon.textAttribute('css3-alt', {
        fontColor: isSelected ? Color.white : COLORS.css
      }),
      ' ' + css, null
    ];
  }

  displayHTML (html, isSelected) {
    return [
      ...Icon.textAttribute('file-code', {
        fontColor: isSelected ? Color.white : COLORS.html,
        fontWeight: '900'
      }),
      ' ' + html + ' ', null
    ];
  }

  async listModuleScope (moduleName) {
    const source = await this.systemInterface.moduleRead(moduleName);
    const parsed = fuzzyParse(source);
    return categorizer.findDecls(parsed).filter(ea => !ea.parent && ea.name).map(ea => {
      ea.isDeclaration = true;
      ea.isCollapsed = true;
      return ea;
    });
  }

  async listJSONScope (jsonLocation) {
    return listJSONScope(jsonLocation, this.systemInterface);
  }

  async listMarkdownHeadings (mdFile) {
    const { headings } = mdCompiler.parse({ textString: await this.systemInterface.moduleRead(mdFile) });
    return headings.map(heading => {
      heading.isDeclaration = true;
      heading.isCollapsed = true;
      heading.name = heading.string.replace(/^#+\s?/, '');
      return heading;
    });
  }

  async listAllPackages () {
    let [pkgs, { baseURL }] = await Promise.all([this.systemInterface.getPackages(), this.systemInterface.getConfig()]);
    const projectsDirectory = resource(baseURL).join('local_projects').asDirectory();

    pkgs = arr.sortBy(pkgs.map(pkg => {
      let kind = 'git';
      if (pkg.url.startsWith('local')) kind = 'local';
      if (pkg.name.startsWith('lively')) kind = 'core';
      if (resource(new URL(pkg.url, baseURL).href).asFile().parent().equals(projectsDirectory)) kind = 'project';
      if (pkg.url.includes('/node_modules/')) kind = 'dependency';
      pkg.kind = kind;
      return {
        url: pkg.url + (pkg.url.endsWith('/') ? '' : '/'),
        isCollapsed: true,
        type: 'package',
        name: pkg.name,
        tooltip: pkg.name,
        pkg
      };
    }), ({ pkg }) => ({ core: 1, local: 2, git: 3, dependency: 4 }[pkg.kind]));

    if (!this.showDependencyPackages) pkgs = pkgs.filter(p => p.pkg.kind !== 'dependency');

    // To allow correct resolution of projects we list all available projects in the package registry.
    // This filters out projects which are entirely unloaded, to make the system browser less cluttered.
    const selectedPackage = this.root.browser?.selectedPackage;
    pkgs = pkgs.filter(p => {
      const modulesOfPkg = p.pkg.modules;
      return (p.pkg.kind !== 'project' ||
      (selectedPackage && (p.pkg.address === selectedPackage.address || p.pkg.url === selectedPackage.url)) ||
      modulesOfPkg.length > 1 ||
      // This excludes packages for which only the package.json is loaded, which happens only for projects which are newly cloned as dependencies at the beginning of the session.
      modulesOfPkg.length === 1 && !modulesOfPkg[0].name.endsWith('package.json'));
    });
    return pkgs;
  }

  async listEditableFilesInPackage (pkg) {
    return await this.listEditableFilesInDir(pkg);
  }

  async getLoadedModuleUrls (gitIgnoreExists) {
    const selectedPkg = this.root.subNodes.find(pkg => !pkg.isCollapsed);
    const gitignore = [];
    if (gitIgnoreExists) { // keeping the second condition around for defensive programming
      const gitIgnoreContents = await this.systemInterface.coreInterface.resourceRead(resource(selectedPkg.url).join('.gitignore').url);
      if (gitIgnoreContents) { gitignore.push(...gitIgnoreContents.split('\n')); }
    }
    const key = JSON.stringify([selectedPkg.url, gitignore]);
    const listings = this._moduleListings || (this._moduleListings = new Map());
    if (!listings.has(key)) {
      listings.set(key, (async () => {
        const files = await this.systemInterface.resourcesOfPackage(selectedPkg.url, ['node_modules', 'build', 'assets', 'objectdb', '.git', ...gitignore]);
        await this.systemInterface.getPackage(selectedPkg.url);
        return Object.fromEntries(files.map(file => [file.url, file]));
      })());
    }
    try { return await listings.get(key); } catch (error) {
      listings.delete(key);
      throw error;
    }
  }

  async listEditableFilesInDir (folderLocation) {
    const files = await listEditableFilesInDir(folderLocation, this.systemInterface.coreInterface);
    const gitIgnoreExists = await this.systemInterface.coreInterface.resourceExists(resource(folderLocation).join('.gitignore').url);

    const loadedModules = await this.getLoadedModuleUrls(gitIgnoreExists);
    return files.map(file => {
      if (!this.showHiddenFolders && file.type === 'directory' && file.name[0] === '.') return false;
      Object.assign(file, loadedModules[file.url] || {}, { isDirty: true });
      return file;
    }).filter(Boolean);
  }

  isCollapsed ({ isCollapsed }) { return isCollapsed; }

  async collapse (node, bool) {
    if (node === this.root) {
      bool = false; // never collapse root
      await this.loadChildren(node, () => this.listAllPackages());
      node.listControl = node.listControl || await System.import('lively.ide/js/browser/ui.cp.js').then(b => part(b.BrowserPackageControls));
      node.listControl.focusOn(this.root.browser);
    }
    node.isCollapsed = bool;
    node.isDirty = true;
    if (!bool) {
      if (node.type === 'package') {
        await this.loadChildren(node, () => this.listEditableFilesInPackage(node.url));
        node.listControl = node.listControl || await System.import('lively.ide/js/browser/ui.cp.js').then(b => part(b.BrowserDirectoryControls));
        node.listControl.focusOn(this.root.browser, node.url);
      }

      if (node.children) {
        node.children.forEach(child => {
          child.isDeclaration = true;
          child.isCollapsed = true;
          child.parent = node;
        });
        node.subNodes = node.children;
      }

      if (node.type === 'directory') {
        await this.loadChildren(node, () => this.listEditableFilesInDir(node.url));
        node.listControl = node.listControl || await System.import('lively.ide/js/browser/ui.cp.js').then(b => part(b.BrowserDirectoryControls));
        node.listControl.focusOn(this.root.browser, node.url);
      }

      if (node.type === 'js' || node.type === 'mjs') {
        node.subNodes = await this.listModuleScope(node.url);
      }

      if (node.type === 'md') {
        try {
          node.subNodes = await this.listMarkdownHeadings(node.url);
        } catch (err) {
          node.subNodes = [];
        }
      }

      if (node.type === 'json') {
        node.subNodes = await this.listJSONScope(node.url);
      }
    }
  }

  getChildren (parent) {
    let { subNodes } = parent;
    let result = subNodes || [];
    // cache for faster parent lookup
    result && result.forEach(n => this.parentMap.set(n, parent));
    return result;
  }

  isLeaf ({ type, isDeclaration, children }) {
    if (isDeclaration) return !children;
    return !['package', 'directory', 'js', 'mjs', 'json', 'md'].includes(type);
  }
}

export class CodeDefTreeData extends TreeData {
  constructor (defs) {
    // defs come from lively.ast.categorizer.findDecls()
    defs.forEach(ea => ea.children && (ea.isCollapsed = true));
    super({
      name: 'root',
      isCollapsed: false,
      children: defs.filter(ea => !ea.parent)
    });
    this.defs = defs;
  }

  display (node) {
    let string = String(node.name);
    if (node.type === 'class-instance-getter') string = 'get ' + string;
    if (node.type === 'class-instance-setter') string = 'set ' + string;
    return string;
  }

  isLeaf (node) { return !node.children; }
  isCollapsed (node) { return node.isCollapsed; }
  collapse (node, bool) { node.isCollapsed = bool; }
  getChildren (node) {
    return this.isLeaf(node)
      ? null
      : this.isCollapsed(node)
        ? []
        : node.children;
  }
}

export class BrowserModel extends ViewModel {
  static get properties () {
    return {
      systemInterface: {
        derived: true,
        readOnly: true,
        after: ['editorPlugin'],
        get () {
          const env = this.editorPlugin.evalEnvironment;
          try {
            return this.editorPlugin.systemInterface();
          } catch (err) {
            return env.systemInterface;
          }
        },
        set (systemInterface) {
          this.editorPlugin.setSystemInterfaceNamed(systemInterface);
        }
      },

      associatedSearchPanel: {
        derived: true,
        get () { return this.state.associatedSearchPanel; },
        set (panel) { this.state.associatedSearchPanel = panel; }
      },

      editorPlugin: {
        readOnly: true,
        derived: true,
        get () {
          return this.ui.sourceEditor.pluginFind(p => p.isEditorPlugin);
        }
      },

      expose: {
        get () {
          return [
            'isBrowser',
            'focus',
            'keybindings',
            'browse',
            'browserFromConfig',
            'browseSnippetForSelection',
            'commands',
            'systemInterface',
            'selectedModule',
            'selectedPackage',
            'selectedCodeEntity',
            'selectCodeEntity',
            'selectPackageNamed',
            'setEvalBackend',
            'editorPlugin',
            'isTestModule',
            'reloadModule',
            'renderedCodeEntities',
            'focusSourceEditor',
            'historyBackward',
            'historyForward',
            'save',
            'hasUnsavedChanges',
            'interactivelyBrowseHistory',
            'interactivelyAddNewModule',
            'interactivelyCreateNewFolder',
            'interactivelyRemoveSelectedItem',
            'searchForModuleAndSelect',
            'updateModuleList',
            'refreshTree',
            'onWindowClose',
            'onModuleLoaded',
            'onModuleChanged',
            'onModuleUnloaded',
            'onPackageChanged',
            'showDependencyPackages',
            'showPackageVersionNumber',
            'showHiddenFolders',
            'menuItems',
            'resetChangedContentIndicator',
            'formatPackageName',
            'toggleWindowStyle',
            'relayout',
            'ensureColumnViewData',
            'state',
            'updateFocusedCodeEntityDebounced',
            { method: 'serializeBrowser', as: '__serialize__' }
          ];
        }
      },

      bindings: {
        get () {
          return [
            { signal: 'extent', handler: 'relayout' },
            { target: 'global search', signal: 'fire', handler: 'execCommand', converter: () => 'open code search' },
            { target: 'go back', signal: 'fire', handler: 'execCommand', converter: () => 'browser history backward' },
            { target: 'go forward', signal: 'fire', handler: 'execCommand', converter: () => 'browser history forward' },
            { target: 'browse history', signal: 'fire', handler: 'execCommand', converter: () => 'browser history browse' },
            { target: 'browse modules', signal: 'fire', handler: 'execCommand', converter: () => 'choose and browse module' },
            { target: 'add tab', signal: 'fire', handler: 'execCommand', converter: () => 'open new tab' },
            { target: 'module environment', signal: 'selection', handler: 'setModuleEnvironment' },

            { target: 'run tests in module', signal: 'onMouseDown', handler: 'execCommand', converter: () => 'run all tests in module' },
            { target: 'jump to entity', signal: 'onMouseDown', handler: 'execCommand', converter: () => 'jump to codeentity' },
            { target: 'export to html', signal: 'onMouseDown', handler: 'renderMarkdown' },
            { target: 'copy to clipboard', signal: 'onMouseDown', handler: 'execCommand', converter: () => 'open browse snippet' },
            { target: 'freeze button', signal: 'onMouseDown', handler: 'execCommand', converter: () => 'freeze selected module' },
            { target: 'open in editor', signal: 'onMouseDown', handler: 'execCommand', converter: () => 'open selected module in text editor' },
            { target: 'close button', signal: 'onMouseDown', handler: 'closeStatusMessage' },
            { target: 'open in workspace', signal: 'onMouseDown', handler: 'openStatusMessage' },

            { target: 'column view', signal: 'selectionChange', handler: 'onListSelectionChange' },
            { target: 'source editor', signal: 'textChange', handler: 'updateUnsavedChangeIndicatorDebounced' },
            { target: 'source editor', signal: 'onMouseDown', handler: 'updateFocusedCodeEntity' },
            { target: 'source editor', signal: 'onScroll', handler: 'repositionComponentEditButtons' },
            { target: 'source editor', signal: 'addPlugin', handler: 'toggleComponentControlsOnOccur' },
            { target: 'source editor', signal: 'removePlugin', handler: 'toggleComponentControlsOnOccur' },
            { target: 'source editor', signal: 'textString', handler: 'resetComponentControls' },
            { target: 'tabs', signal: 'onSelectedTabChange', handler: 'browsedTabChanged' },
            { target: 'tabs', signal: 'oneTabRemaining', handler: 'makeTabsNotCloseable' },
            { target: 'tabs', signal: 'becameVisible', handler: 'relayout' },
            { target: 'tabs', signal: 'becameInvisible', handler: 'relayout' },

            { signal: 'onWindowActivated', handler: 'allowKeyboardNavigation' },
            { signal: 'onWindowDeactivated', handler: 'prohibitKeyboardNavigation' },
            { signal: 'toggleFader', handler: 'updateKeyboardNavigation' }
          ];
        }
      }
    };
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // initialization & serialization
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  serializeBrowser ($serialize) {
    const browserSpec = this.browserSpec();
    const scrollPlaceholder = '__LIVELY-SCROLL-PLACEHOLDER__';
    const interfacePlaceholder = '__LIVELY-INTERFACE-PLACEHOLDER__';
    let stringifiedSpec = browserSpec.map((spec) => {
      return JSON.stringify(spec, (key, value) => {
        if (key === 'systemInterface') return interfacePlaceholder; // always resort to local...
        if (key === 'scroll') return scrollPlaceholder;
        if (key === 'module') return obj.select(value, ['pathInModule', 'packageName', 'name']);
        return value;
      }).replace(JSON.stringify(scrollPlaceholder), spec.content.spec.scroll.toString())
        .replace(JSON.stringify(interfacePlaceholder), 'localInterface');
    });
    stringifiedSpec = '[' + stringifiedSpec.join(',') + ']';
    return {
      __expr__: `let b = part(SystemBrowser); b.browserFromConfig(${stringifiedSpec}); b;`,
      bindings: {
        'lively.morphic': ['part'],
        'lively.ide/js/browser/ui.cp.js': ['SystemBrowser'],
        'lively-system-interface': ['localInterface'],
        'lively.graphics': ['pt']
      }
    };
  }

  async ensureColumnViewData () {
    const { columnView } = this.ui;
    if (!columnView.treeData) {
      await columnView.setTreeData(new PackageTreeData({ browser: this }));
    }
  }

  async viewDidLoad () {
    this.state = {
      packageUpdateInProgress: null,
      moduleUpdateInProgress: null,
      selectedPackage: null,
      sourceHash: string.hashCode(''),
      moduleChangeWarning: null,
      isSaving: false,
      history: { left: [], right: [], navigationInProgress: null }
    };
    this.refreshHistoryButtons();
    this.relayout();
    this.view.doNotAcceptDropsForThisAndSubmorphs();
    this.ui.metaInfoText.reset();
    const ed = this.ui.sourceEditor;
    if (!ed.plugins.length) { ed.addPlugin(new JavaScriptEditorPlugin(config.codeEditor.defaultTheme)); }

    if (this._serializedState) {
      const s = this._serializedState;
      delete this._serializedState;
      await this.browse(s);
    }
    this.ui.evalBackendButton.target = this.view;
    new EvalBackendChooser().buildEvalBackendDropdownFor(this, this.ui.evalBackendButton);
    this.ui.tabs.addTab('Browser Tab', null);
    this.ui.verticalResizer.movedVerticallyBy(0); // FIXME: in order to avoid the master from inserting the wrong position...
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // layouting
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  relayout () {
    const {
      columnView,
      sourceEditor,
      headerButtons,
      verticalResizer,
      smiley,
      tabs
    } = this.ui;
    const { view } = this;
    const headerButtonsVisibleThreshhold = 400;
    const headerButtonsHeight = Math.ceil(headerButtons.height);
    const tabsOffset = tabs.visible ? tabs.height : 0;
    headerButtons.visible = view.width > headerButtonsVisibleThreshhold;
    if (!headerButtons.visible) {
      columnView.top = tabsOffset;
      if (tabs.visible) tabs.top = 0;
      columnView.height = verticalResizer.top - tabsOffset;
    } else {
      columnView.top = tabs.visible ? headerButtonsHeight + tabs.height : headerButtonsHeight;
      if (tabs.visible) tabs.top = headerButtonsHeight;
      columnView.height = verticalResizer.top - headerButtonsHeight - tabsOffset;
    }
    tabs.applyLayoutIfNeeded();
    smiley.center = sourceEditor.center;
    this.repositionComponentEditButtons();
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // accessing
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  get isBrowser () { return true; }

  get selectedModule () {
    return this.ui.columnView.getExpandedPath().find(node => this.isModule(node));
  }

  set selectedModule (m) {
    const mlist = this.ui.columnView;
    if (!m) mlist.setExpandedPath(); // only select current Package
    else this.selectModuleNamed(typeof m === 'string' ? m : m.url || m.id);
  }

  get selectedPackage () { return this.state && this.state.selectedPackage; }
  set selectedPackage (p) {
    this.selectPackageNamed(!p ? null : typeof p === 'string' ? p : p.url || p.address);
  }

  get selectedCodeEntity () {
    const entities = this.ui.columnView.getExpandedPath().filter(n => n.isDeclaration);
    if (entities.length > 1) {
      if (arr.last(entities).children?.length > 0) {
        // in case an entity is selected that contains
        // a set of sub entities, we automatically drill down
        // and select the entity closest to the center
        // of the code editor view.
        return this.determineCodeEntityFromViewPort();
      }
      return entities;
    }
    let entity = arr.last(entities);
    if (!entity) {
      // in cases where no entity is selected, we attempt to extract one based on the
      // current part of the source code scrolled into view.
      return this.determineCodeEntityFromViewPort();
    }
    return entity;
  }

  determineCodeEntityFromViewPort () {
    const defs = this.renderedCodeEntities();
    const yCenter = this.ui.sourceEditor.scroll.y + this.ui.sourceEditor.height / 2;
    const textPos = this.ui.sourceEditor.textPositionFromPoint(pt(0, yCenter));
    const idx = this.ui.sourceEditor.positionToIndex(textPos);
    return arr.min(defs, def => Math.abs(def.node.start - idx));
  }

  get selectedDirectory () {
    return this.ui.columnView.getExpandedPath().reverse().find(m => ['package', 'directory'].includes(m.type));
  }

  isModule (node) {
    return node && editableFiles.includes(node.type);
  }

  formatPackageName (pkg) {
    const ownerAndNameExtraction = pkg.name.match(/([a-zA-Z\d]*)--(.*)/);
    if (!ownerAndNameExtraction) return pkg.name;
    // only add the "by" in case we really have a conflict
    const actualName = ownerAndNameExtraction[2];
    const ownerName = ownerAndNameExtraction[1];
    const allPackages = obj.keys(modules.PackageRegistry.ofSystem(System).packageMap);
    const noConflict = allPackages.filter(n => n.endsWith('--' + actualName)).length == 1;
    if (noConflict) return actualName;
    return `${actualName} by ${ownerName}`;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // source changes
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  resetChangedContentIndicator () {
    this.state.sourceHash = string.hashCode(this.ui.sourceEditor.textString);
    this.indicateNoUnsavedChanges();
  }

  updateSource (source, cursorPos) {
    const ed = this.ui.sourceEditor;

    source = source.split(objectReplacementChar).join('');
    source = source.replaceAll(/\r\n/g, '\n');

    if (ed.textString !== source) {
      ed.textString = source;
    }

    this.resetChangedContentIndicator();
    this.state.moduleChangeWarning = null;
    if (cursorPos) ed.cursorPosition = cursorPos;
  }

  async ensureNoEditSessionActive () {
    if (this.ui.sourceEditor.pluginFind(plugin => plugin.isComponentSourceEditorPlugin)?.sessions.size) return true;
    const openSessions = this.activeComponentEditSessions();
    if (openSessions.length > 0) {
      const plural = openSessions.length > 1;
      const proceed = await $world.confirm([
        'Active Component Edit Sessions', { fontWeight: 'bold' },
        '\nThere' + (plural ? ' are ' : ' is ') + openSessions.length + ` active edit session${plural ? 's' : ''} that need${plural ? '' : 's'} to be closed before you can proceed with entering custom code.`, { fontWeight: 'normal', fontSize: 18 }], { requester: this.view });
      if (!proceed) return false;
      await Promise.all(openSessions.map(m => m.terminateEditSession()));
    }
    return true;
  }

  async indicateUnsavedChanges () {
    this.prohibitKeyboardNavigation();
    if (!await this.ensureNoEditSessionActive()) {
      this.ui.sourceEditor.textString = await this.systemInterface.moduleRead(this.state.selectedModule.url);
      this.relayout();
      return;
    }
    if (!this.ui.sourceEditor.pluginFind(plugin => plugin.isComponentSourceEditorPlugin)?.sessions.size) {
      this.hideComponentEditButtons();
    }
    Object.assign(this.ui.sourceEditor,
      {
        padding: Rectangle.inset(2, 60 - 2, 2, 0),
        border: { width: 2, color: Color.red }
      });
  }

  indicateNoUnsavedChanges () {
    this.allowKeyboardNavigation();
    this.showComponentEditButtons();
    Object.assign(this.ui.sourceEditor,
      {
        padding: Rectangle.inset(4, 60, 4, 0),
        border: { width: 0, color: Color.transparent }
      });
  }

  /*
   * Returns wether or not there are unsaved changes
   * inside the source code editor that are not yet written to the file.
   */
  hasUnsavedChanges (compareToSource) {
    let content = this.ui.sourceEditor.textString;
    content = content.split(objectReplacementChar).join('');
    if (compareToSource && content !== compareToSource) {
      return true;
    }
    return this.state.sourceHash !== string.hashCode(content);
  }

  updateUnsavedChangeIndicatorDebounced () {
    fun.debounceNamed(this.id + '-updateUnsavedChangeIndicatorDebounced', 20,
      () => this.updateUnsavedChangeIndicator())();
  }

  updateUnsavedChangeIndicator () {
    this[this.hasUnsavedChanges() ? 'indicateUnsavedChanges' : 'indicateNoUnsavedChanges']();
  }

  updateKeyboardNavigation () {
    this.view._faderTriggered ? this.prohibitKeyboardNavigation() : this.allowKeyboardNavigation();
  }

  prohibitKeyboardNavigation () {
    const cv = this.ui.columnView;
    cv.treeData.listNavigationProhibited = true;
    cv.lists.forEach(list => list.arrowNavigationProhibited = true);
  }

  allowKeyboardNavigation () {
    const cv = this.ui.columnView;
    cv.treeData.listNavigationProhibited = false;
    cv.lists.forEach(list => list.arrowNavigationProhibited = false);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // system interface
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  async setEvalBackend (newRemote) {
    newRemote = newRemote || 'local';
    return this.browse({ ...this.browseSpec(), systemInterface: newRemote });
  }

  async toggleWindowStyle (animated = true) {
    const duration = 1000; const easing = easings.outExpo;
    let theme;
    const { columnView, sourceEditor } = this.ui;
    columnView.reset();

    if ((await this.systemInterface.runEval("System.get('@system-env').node", { targetModule: 'lively://system-browser/environment' })).value) {
      theme = DarkTheme.instance;
      columnView.listMaster = ColumnListDark;
    } else {
      theme = DefaultTheme.instance;
      columnView.listMaster = ColumnListDefault;
    }

    this.editorPlugin.theme = theme;
    if (animated) {
      sourceEditor.animate({
        fill: theme.background, duration, easing
      });
      columnView.animate({
        fill: theme.background, duration, easing
      });
    } else {
      sourceEditor.fill = theme.background;
      columnView.fill = theme.background;
    }
    this.editorPlugin.highlight();
    this.relayout();
  }

  async packageResources (p) {
    const excluded = (Path('lively.ide.exclude').get(p) || []).map(ea =>
      ea.includes('*') ? new RegExp(ea.replace(/\*/g, '.*')) : ea);
    excluded.push('.git', 'node_modules', '.module_cache', 'assets');
    try {
      return (await this.systemInterface.resourcesOfPackage(p.address, excluded))
        .filter(({ url }) => (url.endsWith('.js') || url.endsWith('.mjs') || url.endsWith('.json') || url.endsWith('.jsx')) &&
                        !excluded.some(ex => ex instanceof RegExp ? ex.test(url) : url.includes(ex)))
        .map((ea) => { ea.name = ea.url; return ea; });
    } catch (e) { this.view.showError(e); return []; }
  }

  async showPackageVersionNumber (bool) {
    const { columnView } = this.ui;
    const treeData = columnView.treeData;
    await columnView.setTreeData(new PackageTreeData({ browser: this }, { showPkgVersion: bool, showDependencyPackages: treeData.showDependencyPackages, showHiddenFolders: treeData.showHiddenFolders }));
    await this.selectPackageNamed(null, true);
  }

  async showDependencyPackages (bool) {
    const { columnView } = this.ui;
    const treeData = columnView.treeData;
    treeData.showDependencyPackages = bool;
    treeData.invalidate();
    await treeData.collapse(treeData.root, false);
    await this.selectPackageNamed(null, true);
  }

  async showHiddenFolders (bool) {
    const { columnView } = this.ui;
    const treeData = columnView.treeData;
    treeData.showHiddenFolders = bool;
    // save state to reconstruct after exchanging tree data
    const browseState = this.browseSpec();
    await columnView.setTreeData(new PackageTreeData({ browser: this }, { showHiddenFolders: bool, showDependencyPackages: treeData.showDependencyPackages, showPkgVersion: treeData.showPkgVersion }));
    await this.browse(browseState); // reconstruct state
  }

  toggleTextMap (bool) {
    const ed = this.ui.sourceEditor;
    if (!bool) ed.removeTextMap();
    else {
      ed.showTextMap();
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // browser actions
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  browseSpec () {
    let codeEntity;
    if (this.selectedCodeEntity) {
      if (Array.isArray(this.selectedCodeEntity)) codeEntity = arr.last(this.selectedCodeEntity).name;
      else codeEntity = this.selectedCodeEntity.name;
    } else codeEntity = null;
    return {
      packageName: this.selectedPackage ? this.selectedPackage.name : 'lively.morphic',
      textPosition: this.ui.sourceEditor.selection.start,
      scroll: this.ui.sourceEditor.scroll,
      moduleName: this.selectedModule ? this.selectedModule.nameInPackage : null,
      codeEntity,
      systemInterface: this.systemInterface
    };
  }

  browserSpec () {
    this.ui.tabs.selectedTab.content = {
      config: this.browseSpec(),
      history: this.state.history
    };

    let tabs = this.ui.tabs.tabs;
    let tabsConfig = tabs.map(tab => tab.config);
    return tabsConfig;
  }

  browserFromConfig (tabConfigs) {
    noUpdate(() => {
      this.ui.tabs.loadFromConfig(tabConfigs);
    });
    const curr = this.ui.tabs.selectedTab;
    this.state.history = curr.content.history;
    this.refreshHistoryButtons();
    this.browse(curr.content.config);
    return this.view;
  }

  /**
   * Opens a particular module of a package with an optional
   * code entity selected. Also offers the scroll and text cursor position
   * to be specified and set accordingly.
   * @param { Object } browseSpec
   * @param { string } browseSpec.packageName - The name of the package the module belongs to.
   * @param { string } browseSpec.moduleName - The name of the module to be opened.
   * @param { Object } [browseSpec.textPosition] - The position of the text cursor specified by row + col.
   * @param { string } [browserSpec.codeEntity] - The name of the code entity to select.
   * @param { Point }  [browseSpec.scroll] - The scroll position of the code editor.
   * @param { Interface } [browseSpec.systemInterface] - The evaluation context for the code editor.
   * @param { Interface } optSystemInterface - The evaluation context for the code editor
   * @returns { Morph } The browser morph.
   */
  async browse (browseSpec = {}, optSystemInterface) {
    let {
      packageName,
      moduleName,
      textPosition,
      codeEntity,
      scroll,
      systemInterface,
      range
    } = browseSpec;

    const { sourceEditor } = this.ui;
    const oldSystemInterface = this.systemInterface;

    if (optSystemInterface || systemInterface) {
      try {
        this.systemInterface = optSystemInterface || systemInterface;
        if (this.ui.evalBackendList) { await this.ui.evalBackendList.updateFromTarget(); }
      } catch (e) { // known case: switching from a tab with markdown opened to another tab
      }
    }
    const environmentChanged = this.systemInterface !== oldSystemInterface;
    if (environmentChanged && this.hasUnsavedChanges() && !await this.warnForUnsavedChanges()) {
      this.systemInterface = oldSystemInterface;
      return;
    }
    if (!environmentChanged && packageName && moduleName && packageName === this.selectedPackage?.name && moduleName === this.selectedModule?.name) return;
    if (environmentChanged) {
      this.state.selectedPackage = null;
      this.state.selectedModule = null;
      this.editorPlugin.evalEnvironment.targetModule = 'lively://system-browser/environment';
      const { showPkgVersion, showDependencyPackages, showHiddenFolders } = this.ui.columnView.treeData || {};
      await this.ui.columnView.setTreeData(new PackageTreeData({ browser: this }, { showPkgVersion, showDependencyPackages, showHiddenFolders }));
    }
    await this.ensureColumnViewData();
    await this.toggleWindowStyle(false);

    if (packageName) {
      await this.selectPackageNamed(packageName);
      if (moduleName) await this.selectModuleNamed(moduleName, false);
    } else if (moduleName) {
      const system = this.systemInterface;
      let m = await system.getModule(moduleName); let p;

      if (m) {
        moduleName = m.id;
        p = await system.getPackageForModule(m.id);
      } else {
        const mNameParts = moduleName.split('/');
        const pName = mNameParts.shift();
        const mNameRest = mNameParts.join('/');
        p = await system.getPackage(pName);
        m = await system.getModule(`${p.url}/${mNameRest}`);
      }

      if (m && p) {
        moduleName = m.id;
        await this.selectPackageNamed(p.url);
        await this.selectModuleNamed(moduleName, false);
      }
    }

    this.historyRecord();

    if (this.selectedModule) { await this.prepareCodeEditorForModule(this.selectedModule); }

    if (codeEntity && scroll) {
      await this.selectCodeEntityInColumnView(codeEntity, false);
    }

    if (codeEntity && !scroll) {
      await this.selectCodeEntity(codeEntity, false);
    }

    if (range) {
      const startPos = sourceEditor.indexToPosition(range.start);
      const endPos = sourceEditor.indexToPosition(range.end);
      sourceEditor.selection = { start: startPos, end: endPos };
      sourceEditor.centerRange();
    }

    if (textPosition) {
      sourceEditor.cursorPosition = textPosition;
      sourceEditor.centerRow(textPosition.row);
      sourceEditor.selectLine(textPosition.row);
    }

    if (scroll) {
      if (this.world()) await promise.delay(10);
      sourceEditor.scroll = scroll;
    }

    return this.view;
  }

  whenPackageUpdated () { return this.state.packageUpdateInProgress || Promise.resolve(); }
  whenModuleUpdated () {
    this.reactivateEditor();
    return this.state.moduleUpdateInProgress || Promise.resolve();
  }

  async selectPackageNamed (pName, selectPackageNode = false) {
    pName = pName || 'lively.morphic';
    if (this.selectedPackage?.address === pName) return;
    const p = await this.systemInterface.getPackage(pName);
    const columnView = this.ui.columnView;
    const td = columnView.treeData;
    const pkgURL = p && (p.address.endsWith('/') ? p.address : p.address + '/');
    if (pkgURL && !td.root.subNodes?.some(n => n.url === pkgURL)) {
      this.state.selectedPackage = p;
      td.invalidate(td.root);
    }
    await columnView.setExpandedPath(n => {
      return n === td.root || (pkgURL && n.url === pkgURL);
    }, td.root, false);

    if (selectPackageNode && p) {
      let pNode = columnView.treeData.root.subNodes.find(({ name }) => pName === name);
      if (pNode) {
        await columnView.selectNode(pNode);
        columnView.submorphs.forEach(list => {
          list.scrollSelectionIntoView();
        });
      }
    }

    await this.onPackageSelected(p);
    await this.whenPackageUpdated();

    return p;
  }

  async onPackageSelected (p) {
    this.switchMode('js');
    this.state.selectedPackage = p;
    let deferred;
    if (!this.state.packageUpdateInProgress) {
      deferred = promise.deferred();
      this.state.packageUpdateInProgress = deferred.promise;
    }

    try {
      const win = this.view.getWindow();
      if (!p) {
        this.updateSource('');
        win.title = 'browser';
      } else {
        this.ui.moduleEnvironment.disable();
        const manifest = resource(p.url).join('package.json').url;
        try {
          if (await this.systemInterface.coreInterface.resourceExists(manifest)) {
            const source = await this.systemInterface.coreInterface.resourceRead(manifest);
            await this.systemInterface.packageConfChange(source, manifest, { doSave: false });
          }
        } catch (err) { this.view.showError(err); }
        win.title = 'browser - ' + this.formatPackageName(p);
        if (!this.ui.tabs.selectedTab.caption.includes(p.name)) this.ui.tabs.selectedTab.caption = p.name;
      }
      // this is super slow. find a faster way to check for tests
      // const tests = await findTestModulesInPackage(this.systemInterface, p);
      // $world.logError(tests.length);
    } finally {
      if (deferred) {
        this.state.packageUpdateInProgress = null;
        deferred.resolve(p);
      }
    }
  }

  async reviveFrozenModuleIfNeeded () {
    if (!this.selectedModule || this.state.moduleEnvironmentError) return;
    const m = await this.systemInterface.getModule(this.selectedModule.url);
    if (!m) return; // possibly operating within server context
    if (m._frozenModule) {
      await m.revive();
    }
  }

  async updateRecorderIfNeeded () {
    const m = await this.systemInterface.getModule(this.selectedModule.url);
    if (!m?.System) return; // Bundled recorder updates only apply to local modules.
    const rec = m.System.get('@lively-env').moduleEnv(m.id).recorder;
    if (rec?.contextModule) {
      await m.updateBundledModules([rec.contextModule]);
    }
  }

  getDisplayedModuleNodes () {
    const columnView = this.ui.columnView;
    const moduleLists = columnView.submorphs.filter(m => ['directory', 'package'].includes(m._managedNode.type));
    return moduleLists.map(list => list.items.map(m => m.value)).flat();
  }

  alreadySelectedModule (moduleUrl) {
    return this.state.selectedModule?.url === moduleUrl && this.selectedModule.url === moduleUrl;
  }

  async selectModuleNamed (mName, animated = true) {
    const columnView = this.ui.columnView;
    let m = this.getDisplayedModuleNodes().find(({ nameInPackage, url }) =>
      mName === url || mName === nameInPackage);

    if (m) {
      if (this.alreadySelectedModule(m.url)) return;

      await columnView.selectNode(m, animated);
      columnView.submorphs.forEach(list => {
        list.scrollSelectionIntoView();
      });
    }

    if (!m) {
      const system = this.systemInterface;
      const p = this.state.selectedPackage;
      let url;

      if (await system.doesModuleExist(mName)) {
        if (p && !mName.startsWith(p.url)) {
          url = p.url + '/' + mName;
        } else url = mName;
      } else if (p && await system.doesModuleExist(p.url + '/' + mName, true)) {
        url = p.url + '/' + mName;
      }

      if (url) {
        if (this.alreadySelectedModule(url)) return;
        const td = columnView.treeData;
        const pkgURL = p && (p.address.endsWith('/') ? p.address : p.address + '/');
        if (pkgURL && !td.root.subNodes?.some(n => n.url === pkgURL)) {
          td.invalidate(td.root);
        }
        await columnView.setExpandedPath(node => {
          return node === td.root || url.startsWith(node.url);
        }, td.root, false);
        m = this.getDisplayedModuleNodes().find(node => node.url === url);
        await this.onModuleSelected(m || { url, name: resource(url).name(), nameInPackage: url.slice(p.url.length + 1) });
      }
    }
    this.ui.sourceEditor.undoManager.reset();
    await this.whenModuleUpdated();
    await this.reviveFrozenModuleIfNeeded();
    return m;
  }

  async searchForModuleAndSelect (moduleURI) {
    // moduleURI = System.decanonicalize("lively.vm")
    // var x= await (that.getWindow().searchForModuleAndSelect(System.decanonicalize("lively.vm")));
    const { selectedModule } = this;
    if (selectedModule && selectedModule.url === moduleURI) { return selectedModule; }

    const system = this.systemInterface;
    const mods = await system.getModules();
    const m = mods.find(({ name }) => name === moduleURI);
    const p = m && await system.getPackageForModule(m.name);

    if (!p) return null;
    await this.selectPackageNamed(p.address);
    await this.selectModuleNamed(m.name);
    await this.prepareCodeEditorForModule(this.selectedModule);
    return this.selectedModule;
  }

  async warnForUnsavedChanges () {
    return await this.world().confirm([
      'Discard Changes\n', {}, 'The unsaved changes to this module are going to be discarded.\nAre you sure you want to proceed?', { fontSize: 16, fontWeight: 'normal' }], { requester: this.view, width: 350 });
  }

  async loadES6Mocha () {
    const { value: isInstalled } = await this.systemInterface.runEval(`
      const g = typeof global !== 'undefined' ? global : window;
     !!g.Mocha && !!g.chai
    `, { targetModule: 'lively://lively.morphic/browser' });
    if (isInstalled) return;
    const pkg = await this.systemInterface.importPackage('mocha-es6');
    await this.systemInterface.runEval(`
      const g = typeof global !== 'undefined' ? global : window;
      const promise = await System.import('lively.lang/promise.js')
      promise.waitFor(30 * 1000, () =>  !!g.Mocha && !!g.chai);
    `, { targetModule: 'lively://lively.morphic/browser' });

    return pkg;
  }

  onListSelectionChange (selectedPath) {
    // called every time the user selects something inside the column view
    const selectedFile = arr.last(selectedPath);
    if (this.isModule(selectedFile)) {
      this.ui.sourceEditor.opacity = 1;
      this.ui.sourceEditor.readOnly = false;
      this.onModuleSelected(selectedFile);
    }

    if (selectedFile.type === 'package') {
      this.onPackageSelected(selectedFile.pkg);
    }

    if (selectedFile.isDeclaration) {
      this.onCodeEntitySelected(selectedFile);
    }

    if (['directory', 'package'].includes(selectedFile.type)) {
      this.state.selectedModule = null;
      this.deactivateEditor();
    }
  }

  deactivateEditor () {
    const { sourceEditor, metaInfoText } = this.ui;
    this.ui.moduleEnvironment.disable();
    sourceEditor.opacity = 0.7;
    sourceEditor.readOnly = true;
    sourceEditor.submorphs = [];
    this.updateSource('');
    metaInfoText.showInactive();
    let selectedPathItems = this.ui.columnView.getExpandedPath();
    selectedPathItems = selectedPathItems.slice(selectedPathItems.findIndex(i => i.type === 'package'));
    this.view.getWindow().title = `browser - [${this.formatPackageName(selectedPathItems[0])}] ${selectedPathItems.slice(1).map(i => i.name).join('/')}`;
  }

  reactivateEditor () {
    const { sourceEditor, metaInfoText } = this.ui;
    sourceEditor.opacity = 1;
    sourceEditor.readOnly = !!this.state.moduleEnvironmentError;
    metaInfoText.showDefault();
  }

  async onModuleSelected (m, cleanupComponents = true) {
    const pack = this.selectedPackage;

    if (this._return || this.alreadySelectedModule(m.url)) return;

    let proceed = true;
    if (this.selectedModule && this.hasUnsavedChanges()) {
      proceed = await this.warnForUnsavedChanges();
    }

    if (cleanupComponents && proceed) proceed = await this.cleanupActiveEditSessions();

    if (!proceed) {
      this._return = true;
      await this.state.history.navigationInProgress;
      await this.selectModuleNamed(arr.last(this.state.history.left).module.url);
      this._return = false;
      return;
    }

    this.state.moduleChangeWarning = null;
    this.state.moduleEnvironmentError = null;

    if (!m) {
      this.updateSource('');
      if (!this.ui.tabs.selectedTab.caption.includes(pack.name)) this.ui.tabs.selectedTab.caption = pack.name;
      this.updateCodeEntities(null);
      this.ui.metaInfoText.textString = '';
      return;
    }

    if (!pack) {
      this.showError(new Error('Browser>>onModuleSelected called but no package selected!' + m));
      return;
    }

    let deferred;
    if (!this.state.moduleUpdateInProgress) {
      deferred = promise.deferred();
      this.state.moduleUpdateInProgress = deferred.promise;
    }

    try {
      const system = this.systemInterface;

      if (['js', 'mjs', 'cjs', 'jsx'].includes(resource(m.url).ext())) {
        const environment = await system.moduleEnvironment(m.url);
        await this.updateModuleEnvironmentControl(m, environment);
        const { supported, reason } = environment;
        if (!supported) {
          this.state.moduleEnvironmentError = reason;
          this.state.selectedModule = m;
          this.updateSource('// ' + reason);
          this.ui.sourceEditor.readOnly = true;
          Object.assign(this.editorPlugin.evalEnvironment, { targetModule: m.url, format: 'esm' });
          return;
        }
      }

      if (!['js', 'mjs', 'cjs', 'jsx'].includes(resource(m.url).ext())) this.ui.moduleEnvironment.disable();

      // fixme: actually perform that in the context of the module
      if (this.isTestModule(await system.moduleRead(m.url))) {
        await this.loadES6Mocha();
      }

      if (!m.isLoaded && (m.name.endsWith('.js') || m.name.endsWith('.mjs'))) {
        let err;

        try { await system.importModule(m.url); } catch (e) { err = e; }

        if (err) this.view.showError(err);

        const p = await system.getPackage(pack.address);
        const isLoadedNow = p.modules.map(ea => ea.name).includes(m.url);

        if (isLoadedNow) {
          Object.assign(pack, p);
          m.isLoaded = true;
          m.isDirty = true;
          await this.updateModuleList();
          this.state.moduleUpdateInProgress = null;
          await this.selectModuleNamed(m.url);
          m = this.selectedModule;
          if (deferred) { this.state.moduleUpdateInProgress = deferred.promise; }
          return;
        }
      }

      this.ui.tabs.selectedTab.caption = `[${pack.name}] ${m.nameInPackage}`;
      const source = await system.moduleRead(m.url);
      this.updateSource(source, { row: 0, column: 0 });

      await this.prepareCodeEditorForModule(m);

      this.historyRecord();

      m.isLoaded = true;
      m.isDirty = true;
      this.updateModuleList();
      this.state.selectedModule = m;
      await this.reviveFrozenModuleIfNeeded();
    } finally {
      if (deferred) {
        this.state.moduleUpdateInProgress = null;
        deferred.resolve(m);
      }
      this.ui.metaInfoText.showDefault();
    }
  }

  async updateModuleEnvironmentControl (mod, environment) {
    const control = this.ui.moduleEnvironment;
    const editable = mod && ['js', 'mjs', 'cjs', 'jsx'].includes(resource(mod.url).ext());
    control.disable();
    if (!editable) return;
    const { environments } = environment || await this.systemInterface.moduleEnvironment(mod.url);
    noUpdate({ sourceObj: control, sourceAttribute: 'selection' }, () => {
      control.selection = environments.length === 1 ? environments[0] : 'shared';
    });
    if (!this.state.isChangingModuleEnvironment) control.enable();
  }

  async setModuleEnvironment (mode) {
    const environments = { client: ['client'], shared: ['client', 'server'], server: ['server'] }[mode];
    const mod = this.selectedModule;
    const pack = this.selectedPackage;
    const system = this.systemInterface;
    if (!Array.isArray(environments) || !mod || !pack || this.state.isChangingModuleEnvironment ||
        !['js', 'mjs', 'cjs', 'jsx'].includes(resource(mod.url).ext())) return false;
    this.state.isChangingModuleEnvironment = true;
    this.ui.moduleEnvironment.disable();
    try {
      const { current } = await system.moduleEnvironment(mod.url);
      const supportsCurrent = environments.includes(current);
      if (!supportsCurrent && this.hasUnsavedChanges() && !await this.warnForUnsavedChanges()) return false;
      const directory = resource(pack.url).asDirectory();
      const path = mod.nameInPackage || resource(mod.url).relativePathFrom(directory);
      if (path.startsWith('../')) throw new Error('The selected module is outside its package');
      const manifest = directory.join('package.json').url;
      const config = JSON.parse(await system.coreInterface.resourceRead(manifest));
      config.lively = config.lively || {};
      config.lively.meta = config.lively.meta || {};
      config.lively.meta[path] = { ...config.lively.meta[path], environments };
      if (this.systemInterface !== system || this.selectedModule?.url !== mod.url) return false;
      await system.packageConfChange(JSON.stringify(config, null, 2), manifest);
      if (this.systemInterface === system && this.selectedModule?.url === mod.url &&
          (this.state.moduleEnvironmentError || !supportsCurrent)) {
        this.resetChangedContentIndicator();
        this.state.selectedModule = null;
        this.ui.sourceEditor.readOnly = false;
        await this.onModuleSelected(mod);
      }
      return true;
    } catch (err) {
      this.view.showError(err);
      return false;
    } finally {
      this.state.isChangingModuleEnvironment = false;
      await this.updateModuleEnvironmentControl(this.selectedModule);
    }
  }

  closeStatusMessage () {
    this.ui.metaInfoText.showDefault();
  }

  openStatusMessage () {
    this.ui.metaInfoText.showInfoInWorkspace();
  }

  switchMode (mode) {
    let Mode = JavaScriptEditorPlugin;
    switch (mode) {
      case 'js': /* default */break;
      case 'json': Mode = JSONEditorPlugin; break;
      case 'jsx': Mode = JSXEditorPlugin; break;
      case 'md': Mode = MarkdownEditorPlugin; break;
      case 'css': Mode = CSSEditorPlugin; break;
      case 'html': Mode = HTMLEditorPlugin; break;
    }

    // switch text mode
    if (this.editorPlugin.constructor !== Mode) {
      const env = this.editorPlugin.evalEnvironment;
      this.ui.sourceEditor.removePlugin(this.editorPlugin);
      this.ui.sourceEditor.addPlugin(new Mode(config.codeEditor.defaultTheme));
      if (!this.editorPlugin.evalEnvironment) {
        // markdown does not really have a systemInterface, so we glue one on here
        this.editorPlugin.evalEnvironment = {
          systemInterface: localInterface
        };
      }
      Object.assign(this.editorPlugin.evalEnvironment, env);
      this.editorPlugin.highlight();
    }
  }

  async prepareCodeEditorForModule (mod) {
    if (this.state.moduleEnvironmentError) return;
    const { sourceEditor } = this.ui;
    const system = this.systemInterface;
    const format = (await system.moduleFormat(mod.url)) || 'esm';
    const pack = this.selectedPackage;
    const [_, ext] = mod.name.match(/\.([^\.]+)$/) || [];
    // FIXME we already have such "mode" switching code in the text editor...
    // combine these?!
    this.switchMode(ext);
    if (ext === 'md' && modules.module('lively.ide/md/compiler.js')._frozenModule) {
      await modules.module('lively.ide/md/compiler.js').revive();
    }
    if (this.editorPlugin.evalEnvironment.targetModule !== mod.url) {
      sourceEditor.scroll = pt(0, 0);
      sourceEditor.undoManager.reset();
    }
    Object.assign(this.editorPlugin.evalEnvironment, {
      targetModule: mod.url,
      context: sourceEditor,
      format
    });
    this.editorPlugin._tokenizerValidBefore = { row: 0, column: 0 };
    this.editorPlugin.requestHighlight(true);

    await this.injectComponentEditControls(mod);
    await this.updateTestUI(mod);
    this.ui.metaInfoText.setPath([
        `[${this.formatPackageName(pack)}]`,
        {
          nativeCursor: 'pointer',
          textDecoration: 'underline',
          doit: { code: `$world.execCommand("open file browser", {location: "${pack.url}"})` }
        },
        ' ', null,
        mod.nameInPackage || '', null
    ]);
    this.view.getWindow().title = `browser - [${this.formatPackageName(pack)}] ${mod.nameInPackage || ''} `;
  }

  updateFocusedCodeEntityDebounced () {
    fun.debounceNamed(this.id + 'updateFocusedCodeEntityDebounced', 20,
      () => this.updateFocusedCodeEntity())();
  }

  updateFocusedCodeEntity () {
    const minWidthToDisplay = 600;
    const { sourceEditor, metaInfoText } = this.ui;
    const cursorIdx = sourceEditor.positionToIndex(sourceEditor.cursorPosition);
    let { parent, name } = arr.last(this.renderedCodeEntities().filter(
      (entity) => {
        if (!entity.node) return;
        const { start, end } = entity.node;
        return start < cursorIdx && cursorIdx < end;
      })) || {};
    const parents = parent ? [parent.name, ''] : [];
    while (parent && (parent = parent.parent)) {
      parents.unshift(parent.name);
    }
    if (name && this.view.width > minWidthToDisplay) {
      metaInfoText.setPath([
        ...metaInfoText.getPath().slice(0, 4),
        ` - ${parents.join('>>')}${name}:${sourceEditor.cursorPosition.row}`, {
          fontSize: 12, paddingTop: '2px'
        }]);
    }
  }

  async isComponentEntity (entity) {
    if (!this.selectedModule.name?.endsWith('.cp.js')) return false;
    const res = await this.systemInterface.runEval(entity.name + '?.isComponentDescriptor', {
      targetModule: this.selectedModule.url
    });
    return res.value;
  }

  async onCodeEntitySelected (entity) {
    if (!entity) return;
    const { sourceEditor } = this.ui;
    if (['js', 'mjs', 'json'].includes(this.selectedModule.type)) {
      const moduleType = this.selectedModule.type;
      const start = sourceEditor.indexToPosition(moduleType === 'json' ? entity.start : entity.node.start);
      const end = sourceEditor.indexToPosition(moduleType === 'json' ? entity.end : entity.node.end);
      const isComponent = await this.isComponentEntity(entity);
      sourceEditor.cursorPosition = start;
      sourceEditor.flash({ start, end }, { id: 'codeentity', time: 1000, fill: Color.rgb(200, 235, 255) });
      if (isComponent) start.row -= 2; // ensure component edit button not covered by meta info
      sourceEditor.centerRange({ start, end });
      sourceEditor.scrollDown(-60);
    }
    if (this.selectedModule.type === 'md') {
      sourceEditor.execCommand('[markdown] goto heading', { choice: entity });
    }
  }

  findCodeEntity ({
    name, type,
    parent
  }) {
    const parentDef = parent ? this.findCodeEntity(parent) : null;
    const defs = this.renderedCodeEntities();
    if (!defs) return null;
    return defs.find((def) => {
      if (parentDef && def.parent !== parentDef) return false;
      if (def.name !== name) return false;
      if (!type || def.type === type) return true;
      if (type === 'method' && def.type.includes('method')) return true;
      return false;
    });
  }

  renderedCodeEntities () {
    const { columnView } = this.ui;
    const selectedModuleNode = this.selectedModule;
    const td = columnView && columnView.treeData;
    if (!td || !selectedModuleNode) return [];
    return tree.filter(selectedModuleNode, node => {
      return node.isDeclaration;
    }, node => {
      if (!node.subNodes && node.children) {
        node.subNodes = node.children;
        node.subNodes.forEach(n => n.isDeclaration = true);
      }
      return td.getChildren(node);
    });
  }

  async selectCodeEntityInColumnView (spec, animated) {
    if (typeof spec === 'string') spec = { name: spec };
    let def;
    const parents = [this.selectedModule];
    if (obj.isArray(spec)) {
      spec = spec.map(sp => {
        return typeof sp === 'string' ? { name: sp } : sp;
      });
      let current;
      while (current = spec.shift()) {
        current.parent = arr.last(parents);
        parents.push(def = this.findCodeEntity(current));
      }
    } else {
      def = this.findCodeEntity(spec);
      let parent = def;
      if (!parent) return; // entity does not appear in code
      while (parent = parent.parent) {
        parents.push(parent);
      }
    }

    await this.ui.columnView.setExpandedPath((n) => {
      return n.name === def.name || !!parents.find(p => p.type === n.type && p.name === n.name);
    }, this.selectedModule, animated);
    return def;
  }

  async selectCodeEntity (spec, animated = true) {
    const def = await this.selectCodeEntityInColumnView(spec, animated);

    this.onListSelectionChange(this.ui.columnView.getExpandedPath());
    return def;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  async updateModuleList (m) {
    const { columnView } = this.ui;
    if (m) return this.refreshTree();
    await columnView.refresh(false);
  }

  async refreshTree () {
    const { columnView } = this.ui;
    const data = columnView.treeData;
    const path = columnView.getExpandedPath().map(node => obj.select(node, ['url', 'type', 'name']));
    data.invalidate();
    await columnView.setExpandedPath((node, depth) => node === data.root || (node.url
      ? node.url === path[depth]?.url
      : node.type === path[depth]?.type && node.name === path[depth]?.name), data.root, false);
  }

  async updateCodeEntities (mod) {
    const { columnView } = this.ui;
    const modNode = columnView.getExpandedPath().find(node => this.isModule(node));
    modNode.subNodes = null;
    await columnView.treeData.collapse(modNode, false);
    await columnView.refresh(false);
  }

  isTestModule (astOrSource) {
    const tests = testsFromSource(astOrSource);
    return tests && tests.length > 0;
  }

  isMarkdown (mod) {
    return mod.type === 'md';
  }

  updateTestUI (mod) {
    const { metaInfoText, sourceEditor } = this.ui;
    let hasTests = false;
    if (this.editorPlugin.isJSEditorPlugin) {
      try {
        const ast = this.editorPlugin.getNavigator().ensureAST(sourceEditor);
        hasTests = this.isTestModule(ast || sourceEditor.textString);
      } catch (err) {
        console.warn(`sytem browser updateTestUI: ${err}`); // eslint-disable-line no-console
        hasTests = false;
      }
    }
    if (hasTests) sourceEditor.submorphs = [];
    metaInfoText.testModuleMode = hasTests;
  }

  async getComponentDeclsFromScope (modId, scope) {
    const mod = modules.module(modId);
    if (!scope) scope = await mod.scope();
    const componentDecls = [];
    for (let decl of scope.varDecls) {
      const varName = decl.declarations[0]?.id?.name; // better to use a source descriptor??
      if (!varName) continue;
      const val = mod.recorder[varName];
      if (val?.isComponentDescriptor) {
        componentDecls.push([val, decl]);
      }
    }
    return componentDecls;
  }

  async injectComponentEditControls (mod) {
    const { sourceEditor: editor } = this.ui;
    editor.submorphs = arr.compact([editor.textMap]);
    editor.anchors = editor.anchors.filter(anchor => !anchor.id?.startsWith('Component->'));
    if (!mod.name.endsWith('.cp.js')) return;
    this.getComponentDeclsFromScope(mod.url)
      .then(decls => Promise.all(
        decls.map(([val, decl]) => {
          if (query.queryNodes(decl, '.// CallExpression [ /:callee Identifier [ @name == \'component\']]').length > 0) { return this.ensureComponentEditButtonFor(val, decl); }
        }))
      ).then(btns => arr.compact(btns).forEach(btn => btn.opacity = 1));
  }

  async resetComponentControls () {
    const { sourceEditor: editor } = this.ui;
    try {
      const { scope } = query.topLevelDeclsAndRefs(parse(editor.textString));
      for (let [val, decl] of await this.getComponentDeclsFromScope(this.selectedModule.url, scope)) {
        const matchingControl = editor.submorphs.find(m => m.componentDescriptor === val);
        if (matchingControl) matchingControl.declaration = decl;
      }
    } catch (err) {

    }
  }

  repositionComponentEditButtons () {
    this.ui.sourceEditor.submorphs.forEach(m => m.isComponentControl && m.positionInLine());
  }

  showComponentEditButtons () {
    const { sourceEditor } = this.ui;
    sourceEditor.submorphs.forEach(m => {
      if (sourceEditor.textMap === m) return;
      if (!m.visible && m.isComponentControl) m.positionInLine();
      m.visible = true;
    });
  }

  toggleComponentControlsOnOccur (arg) {
    if (arg?.isTextSnippet) return;
    if (this.ui.sourceEditor.pluginFind(plugin => plugin.isOccurPlugin)) {
      this.hideComponentEditButtons();
    } else this.showComponentEditButtons();
  }

  activeComponentEditSessions () {
    const { sourceEditor } = this.ui;
    return sourceEditor.submorphs.filter(m => {
      return m.isActiveEditSession;
    });
  }

  hideComponentEditButtons () {
    const { sourceEditor } = this.ui;
    sourceEditor.submorphs.forEach(m => {
      if (sourceEditor.textMap === m) return;
      m.visible = false;
    });
  }

  async ensureComponentEditButtonFor (componentDescriptor, declaration) {
    const { ComponentEditButton } = await System.import('lively.ide/js/browser/ui.cp.js');
    const editor = this.ui.sourceEditor;
    const btn = part(ComponentEditButton, {
      name: 'edit component btn',
      componentDescriptor,
      epiMorph: true,
      declaration
    });
    adoptObject(componentDescriptor, InteractiveComponentDescriptor);
    InteractiveComponentDescriptor.ensureInteractive(componentDescriptor);
    editor.addMorph(btn);
    await btn.positionInLine();
    return btn;
  }

  async runOnServer (source) {
    const result = await serverInterfaceFor(config.remotes.server).runEval(`
        ${source}
    `, { targetModule: 'lively://PackageBrowser/eval' });
    if (result.isError) { throw result.value; }
    return result.value;
  }

  async getInstalledPackagesList () {
    const pmap = await this.runOnServer(`
      let r = System.get("@lively-env").packageRegistry;
      r.toJSON();`);

    const items = [];

    for (const pname in pmap.packageMap) {
      const { versions } = pmap.packageMap[pname];
      for (const v in versions) {
        const p = versions[v];
        items.push(p);
      }
    }
    return items;
  }

  async updatePackageDependencies () {
    // const parsedJSON = this.editorPlugin.parse();
    // const installedPackages = await this.getInstalledPackagesList();
    // const depDefFields = parsedJSON.body[0].expression.properties.filter(p => {
    //   return ['devDependencies', 'dependencies'].includes(p.key.value);
    // });
    // // find added modules
    //
    // for (const field of depDefFields) {
    //   for (const { key: { value: packageName }, value: { value: range }, end } of field.value.properties) {
    //     if (modules.semver.validRange(range) || modules.semver.valid(range)) {
    //       if (installedPackages.find(p => p._name === packageName && modules.semver.satisfies(p.version, range))) { continue; }
    //       const { versions } = await resource(`https://registry.npmjs.com/${packageName}`).makeProxied().readJson();
    //       // find the best match for the version that satisfies the range
    //       const version = modules.semver.minSatisfying(obj.keys(versions), range);
    //       await this.installPackage(packageName, version, end);
    //     }
    //   }
    // }
  }

  async installPackage (name, version, sourceIdx) {
    const packageURL = this.selectedModule && System.get('@lively-env').packageRegistry.findPackageHavingURL(this.selectedModule.url)?.url;
    const packagePath = packageURL?.startsWith(System.baseURL) ? packageURL.slice(System.baseURL.length) : '';
    const targetPath = packagePath && !packagePath.includes('node_modules/') ? packagePath : 'local_projects/user-packages/';
    const result = await this.runOnServer(`(async () => {
      const { fileURLToPath } = System._nodeRequire('node:url');
      const { installProjectDependencies } = await System.nativeImport(new URL('lively.project/package-install.mjs', System.baseURL).href);
      const projectURL = new URL(${JSON.stringify(targetPath)}, System.baseURL);
      const directory = fileURLToPath(projectURL);
      const fs = System._nodeRequire('node:fs');
      const path = System._nodeRequire('node:path');
      const create = !fs.existsSync(path.join(directory, 'package.json'));
      if (create) {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'user-packages', private: true, version: '1.0.0' }));
      }
      await installProjectDependencies(directory, {
        update: create,
        dependency: ${JSON.stringify({ name, version })}
      });
      const registry = System.get('@lively-env').packageRegistry;
      await registry.update();
      return { pkgRegistry: registry.toJSON() };
    })()`);
    System.get('@lively-env').packageRegistry.updateFromJSON(result.pkgRegistry);
  }

  async save (attempt = 0) {
    const { ui: { sourceEditor, metaInfoText }, state, systemInterface: system } = this;
    const module = this.selectedModule;

    if (!module || state.moduleEnvironmentError) {
      return;
    }

    await this.updateRecorderIfNeeded(module.url);

    let content = sourceEditor.textString.split(objectReplacementChar).join('');
    let warnings = [];
    // moduleChangeWarning is set when this browser gets notified that the
    // current module was changed elsewhere (onModuleChanged) and it also has
    // unsaved changes
    if (state.sourceHash !== string.hashCode(content) &&
     state.moduleChangeWarning && state.moduleChangeWarning === module.url) {
      const really = await this.world().confirm(
        ['Change Conflict\n', null, `The module ${module.url} you are trying to save changed elsewhere!\nOverwrite those changes?`, { fontSize: 16, fontWeight: 'normal' }], { requester: this.view, width: 350 });
      if (!really) {
        return;
      }
      state.moduleChangeWarning = null;
    }

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
    // FIXME!!!!!! redundant with module load / prepare "mode" code!
    // this seems to always scan the transformed code. this is not what we want...
    (await system.moduleFormat(module.url)) || 'esm';
    const [_, ext] = module.name.match(/\.([^\.]+)$/) || [];
    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

    state.isSaving = true;
    try {
      sourceEditor.cleanupSnippetsExpansions();
      // deal with non-js code, this needs to be cleaned up as well!
      if (!['js', 'mjs', 'jsx'].includes(ext)) {
        if (module.nameInPackage === 'package.json') {
          await system.packageConfChange(content, module.url);
          this.updatePackageDependencies();
        } else {
          await system.coreInterface.resourceWrite(module.url, content);
          if (ext === 'md') {
            if (this.editorPlugin.isMarkdownEditorPlugin && sourceEditor._mdPreviewMorph?.world()) {
              await this.renderMarkdown(false);
            }
          }
        }
        metaInfoText.showSaved();
      // js save
      } else {
        if (config.systemBrowser.fixUndeclaredVarsOnSave) {
          const fixed = await sourceEditor.execCommand('[javascript] fix undeclared variables');
          if (!fixed) {
            return;
          }

          content = sourceEditor.textString;
        }

        const linterOutput = await System.lint(content);
        content = linterOutput[0];
        warnings = linterOutput[1];

        if (module.isLoaded) { // is loaded in runtime
          await system.interactivelyChangeModule(
            module.url, content, { targetModule: module.url, doEval: true });
        } else await system.coreInterface.resourceWrite(module.url, content);
      }
      const cursorPosition = sourceEditor.cursorPosition;
      this.updateSource(content);
      await this.updateCodeEntities(module);
      await this.injectComponentEditControls(module);
      await this.updateTestUI(module);
      sourceEditor.focus();
      // This is to keep the editor from "jumping around" when saving and the source code gets replaced by **altered** output of the linter.
      // However, this is not a clean solutions. E.g. when empty lines are removed by the linter, the cursor position will be off afterwards.
      // Thus, this hack is better than what we previously had, but still not great.
      sourceEditor.cursorPosition = cursorPosition;
    } catch (err) {
      if (attempt > 0 || err instanceof SyntaxError) {
        metaInfoText.showError(err);
        return;
      }

      // try to reload the module, sometimes format changes (global => esm etc need a reload)
      const result = await this.reloadModule(false);
      sourceEditor.textString = content;
      return !result || result instanceof Error
        ? metaInfoText.showError(err)
        : this.save(attempt + 1);
    } finally { this.state.isSaving = false; }

    if (warnings.length > 0) {
      const warningStrings = warnings.map(warning => `"${warning.message}" on line ${warning.line}`);
      const warningMessage = ['Saved with warnings:'].concat(warningStrings).join('\n');
      if (warnings.some(w => w.severity === 2)) metaInfoText.showError(warningMessage);
      else metaInfoText.showWarning(warningMessage);
      await promise.delay(5000);
      if (metaInfoText.master.getState() == 'warning') metaInfoText.showSaved(); // only if we are not default yet
      return;
    }
    metaInfoText.showSaved();
  }

  async reloadModule (hard = false) {
    // hard reload: reset module environment and (hard) reload all module
    // dependencies.  Most of the time this is undesired as it completely
    // recreates the modules and variables (classes etc) therein, meaining that
    // existing instances might orphan
    const proceed = await this.cleanupActiveEditSessions();
    if (!proceed) return null;
    const { selectedModule: m, systemInterface, ui: { sourceEditor } } = this;
    const { scroll, cursorPosition } = sourceEditor;
    if (!m) return null;
    const reloadDeps = !!hard;
    const resetEnv = !!hard;
    try {
      await systemInterface.interactivelyReloadModule(
        null, m.url, reloadDeps, resetEnv);
      this.state.selectedModule = null;
      await this.selectModuleNamed(m.nameInPackage);
      sourceEditor.scroll = scroll;
      sourceEditor.cursorPosition = cursorPosition;
    } catch (err) {
      return new Error(`Error while reloading ${m.name}:\n${err.stack || err}`);
    }
    return m;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // history
  // -=-=-=-=-

  async historyBackward () {
    if (this.state.history.left.length < 2) return;
    const current = this.state.history.left.pop();
    const before = arr.last(this.state.history.left);

    this.state.history.right.unshift(current);
    this.refreshHistoryButtons();
    const { scroll, cursor } = this.historyGetLocation();
    current.scroll = scroll; current.cursor = cursor;

    try {
      await this.historySetLocation(before);
    } catch (e) {
      this.state.history.left.push(before);
      this.state.history.right.unshift();
      throw e;
    }
  }

  async historyForward () {
    const current = arr.last(this.state.history.left);
    const next = this.state.history.right.shift();
    if (!next) return;
    this.state.history.left.push(next);
    this.refreshHistoryButtons();

    if (current) {
      const { scroll, cursor } = this.historyGetLocation();
      current.scroll = scroll; current.cursor = cursor;
    }

    try {
      await this.historySetLocation(next);
    } catch (e) {
      this.state.history.left.pop();
      this.state.history.right.unshift(next);
      throw e;
    }
  }

  historyGetLocation () {
    const ed = this.ui.sourceEditor;
    return {
      package: this.selectedPackage,
      module: this.selectedModule,
      // codeEntity: this.get("codeStructureList").selection,
      cursor: ed.cursorPosition,
      scroll: ed.scroll
    };
  }

  historyRecord (addToRight = false) {
    if (this.state.history.navigationInProgress) return;

    this.state.history.right.length = 0;

    const loc = this.historyGetLocation(); let last;
    if (addToRight) {
      while ((last = this.state.history.right[0]) &&
          last.module && loc.module &&
          (last.module.url === loc.module.url)) {
        this.state.history.right.shift();
      }
      this.state.history.right.unshift(loc);
    } else {
      while ((last = arr.last(this.state.history.left)) &&
          last.module && loc.module &&
          (last.module.url === loc.module.url)) {
        this.state.history.left.pop();
      }
      this.state.history.left.push(loc);
    }
    this.refreshHistoryButtons();
  }

  refreshHistoryButtons () {
    const { goBack, goForward } = this.ui;
    // if there is no previous history, disable the back button
    if (this.state.history.left.length < 2) goBack.disable();
    else goBack.enable();

    // if there is no future, disable the forward button
    if (this.state.history.right.length === 0) goForward.disable();
    else goForward.enable();
  }

  historyReset () {
    this.state.history.left = [];
    this.state.history.right = [];
    this.state.history.navigationInProgress = null;
  }

  async historySetLocation (loc) {
    // var codeEntities = this.get("codeEntityTree").nodes

    if (!loc) return;

    const hstate = this.state.history;

    if (hstate.navigationInProgress) {
      await hstate.navigationInProgress;
      this.historySetLocation(loc);
      return;
    }

    const { promise: navPromise, resolve } = promise.deferred();

    hstate.navigationInProgress = navPromise;

    try {
      const ed = this.ui.sourceEditor;
      // var loc = hstate.left[0]

      await this.whenPackageUpdated();
      await this.whenModuleUpdated();
      if (!this.selectedPackage || loc.package.address !== this.selectedPackage.address) { await this.selectPackageNamed(loc.package.address); }
      if (!this.selectedModule || loc.module.url !== this.selectedModule.url) { await this.selectModuleNamed(loc.module.url); }

      ed.cursorPosition = loc.cursor;
      ed.scroll = loc.scroll;
      ed.scrollCursorIntoView();
    } finally {
      hstate.navigationInProgress = null;
      resolve();
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // tab integration
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  makeTabsNotCloseable () {
    this.ui.tabs.tabs.forEach(tab => tab.closeable = false);
  }

  adaptViewForTabs () {
    this.ui.columnView.top = this.ui.columnView.top + 32;
  }

  async browsedTabChanged (tabs) {
    const { curr, prev } = tabs;
    // make it so that we cannot close the very first tab until we have another tab
    if (!prev) {
      curr.closeable = false;
      return;
    }
    this.ui.tabs.tabs.forEach(tab => tab.closeable = true);

    // make sure that we want to change the tab when the currently edited file is not saved
    if (this.selectedModule && this.hasUnsavedChanges()) {
      const proceed = await this.warnForUnsavedChanges();
      if (!proceed) {
        noUpdate({ sourceObj: this.ui.tabs, sourceAttribute: 'onSelectedTabChange' }, () => {
          prev.selected = true;
        });
        if (!curr.content) curr.closeSilently();
        if (this.ui.tabs.tabs.length === 1) prev.closeable = false;
        return;
      }
    }

    // save the current editor state associated with the tab we just left
    prev.content = {
      config: this.browseSpec(),
      history: this.state.history
    };
    prev.caption = `[${prev.content.config.packageName}]${prev.content.config.moduleName ? '- ' + prev.content.config.moduleName : ''}`;

    // restore the editor tab from the tab we switched to
    // if the tab was newly created populate the editor state with fresh data
    if (!curr.content) {
      curr.content = {
        config: $world.openedProject
          ? { packageName: $world.openedProject.fullName, moduleName: $world.openedProject.config.main || 'index.js', scroll: pt(0, 0) }
          : { packageName: 'lively.morphic', moduleName: 'morph.js', scroll: pt(0, 0) },
        history: {
          left: [],
          right: [],
          navigationInProgress: null
        }
      };
      curr.caption = $world.openedProject ? `[${$world.openedProject.fullName}] - ${$world.openedProject.config.main || 'index.js'}` : '[lively.morphic] - morph.js';
    }
    const loading = LoadingIndicator.open('Preparing Editor');
    this.state.history = curr.content.history;
    this.refreshHistoryButtons();

    delete this.state.selectedModule;
    await this.browse(curr.content.config);
    loading.remove();
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // system events
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  async onModuleChanged (evt) {
    this.onPackageChanged(evt);
    if (this.state.isSaving) return;

    const m = modules.module(evt.module);
    const { selectedModule, selectedPackage } = this;

    if (!selectedPackage) return;
    if (!m.package() || m.package().address !== selectedPackage.address) return;

    if (selectedModule && selectedModule.url === m.id) {
      if (this.hasUnsavedChanges()) {
        this.addModuleChangeWarning(m.id);
        this.state.sourceHash = string.hashCode(await m.source());
      } else {
        await this.ui.sourceEditor.saveExcursion(() => {
          this.onModuleSelected(selectedModule, false);
        });
      }
    }
  }

  onModuleLoaded (evt) { this.onPackageChanged(evt); }

  onModuleUnloaded (evt) { this.onPackageChanged(evt); }

  onPackageChanged () { this.ui.columnView.treeData?.invalidate(); }

  addModuleChangeWarning (mid) {
    this.state.moduleChangeWarning = mid;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // events
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  setStatusMessage () {
    const ed = this.ui.sourceEditor;
    return ed.setStatusMessage.apply(ed, arguments);
  }

  async onWindowClose () {
    let proceed = true;
    if (this.hasUnsavedChanges()) proceed = await this.warnForUnsavedChanges();
    if (proceed) proceed = await this.cleanupActiveEditSessions();
    return proceed;
  }

  async cleanupActiveEditSessions () {
    const activeSessions = this.activeComponentEditSessions();
    for (let session of activeSessions) {
      if (!await session.terminateIfNoEditorExcept()) return false;
    }
    delete this.ui.sourceEditor._confirmedProceed;
    return true;
  }

  focus (evt) {
    const { sourceEditor } = this.ui;
    sourceEditor.focus();
  }

  focusSourceEditor () {
    this.ui.sourceEditor.focus();
    this.ui.sourceEditor.show();
  }

  focusColumnView () {
    this.models.columnView.focusActiveList();
  }

  get keybindings () {
    return [
      { keys: { mac: 'Meta-S', win: 'Ctrl-S' }, command: 'browser save' },
      { keys: 'Alt-Up', command: 'focus list with selection' },
      { keys: 'F1', command: 'focus module list' },
      { keys: 'F2', command: 'focus code entities' },
      { keys: 'F3|Alt-Down', command: 'focus source editor' },
      { keys: 'F4', command: 'resize editor panel' },
      { keys: 'Alt-R', command: 'reload module' },
      { keys: 'Alt-Ctrl-R', command: { command: 'reload module', args: { hard: true } } },
      { keys: 'Alt-L', command: 'load or add module' },
      { keys: 'Ctrl-C Ctrl-T', command: 'run all tests in module' },
      { keys: 'Ctrl-C T', command: 'run tests at point' },
      { keys: 'Ctrl-C B E F', command: 'run setup code of tests (before and beforeEach)' },
      { keys: 'Ctrl-C A F T', command: 'run teardown code of tests (after and afterEach)' },
      { keys: 'Alt-P', command: 'browser history backward' },
      { keys: 'Alt-N', command: 'browser history forward' },
      { keys: 'Alt-H', command: 'browser history browse' },
      { keys: 'Meta-Shift-L b a c k e n d', command: 'activate eval backend dropdown list' },
      { keys: 'Alt-J', command: 'jump to codeentity' },
      { keys: 'Meta-N', command: 'open new tab' }
    ].concat(this.ui.tabs.keybindings);
  }

  get commands () {
    return browserCommands(this)
      .concat(EvalBackendChooser.default.activateEvalBackendCommand(this))
      .concat(this.ui.tabs.commands);
  }

  renderMarkdown (openInWorld = true) {
    this.ui.sourceEditor.execCommand('[markdown] convert to html', { openInWorld });
  }

  async interactivelyJumpToCodeentity () {
    const { sourceEditor: ed, columnView } = this.ui;
    if (this.isTestModule(ed.textString)) { return this.execCommand('jump to test'); }
    if (this.isMarkdown(this.selectedModule)) {
      return ed.execCommand('[markdown] goto heading');
    }

    const codeEntities = this.renderedCodeEntities();
    const currentIdx = codeEntities.indexOf(columnView._selectedNode);
    const items = codeEntities.map((def) => {
      const { name, type, parent } = def;
      return {
        isListItem: true,
        label: [
                  `${parent ? parent.name + '>>' : ''}${name}`, null,
                  `${type}`, { fontSize: '70%', textStyleClasses: ['annotation'] }
        ],
        value: def
      };
    });
    const { selected: [choice] } = await this.world().filterableListPrompt(
      'Select item', items,
      {
        preselect: currentIdx,
        requester: this.view,
        historyId: 'js-browser-codeentity-jump-hist'
      });
    if (choice) {
      ed.saveMark();
      this.selectCodeEntity(choice);
    }
  }

  async interactivelyJumpToTest () {
    const { selectedModule: m, ui: { sourceEditor } } = this;
    if (!m) return true;

    const source = sourceEditor.textString;
    const items = []; const testsByFile = [];
    const lines = source.split('\n');
    const { cursorPosition: { row: currentRow } } = sourceEditor;
    let preselect = 0;

    const { loadTestModuleAndExtractTestState } = await System.import('mocha-es6');

    await loadTestModuleAndExtractTestState(m.url, testsByFile);
    const tests = testsByFile[0].tests.filter(ea => ea.fullTitle);
    for (let i = 0; i < tests.length; i++) {
      const value = tests[i];
      const { depth, fullTitle, title, type } = value;
      const fnName = type === 'suite' ? 'describe' : 'it';
      const row = value.row = lines.findIndex(
        line => line.match(new RegExp(`${fnName}.*".*${title}.*"`)));
      if (row <= currentRow) preselect = i;
      items.push({
        isListItem: true,
        value,
        label: [
              `${'\u2002'.repeat(depth - 1)}${fullTitle}`, null,
              `line ${row} ${type}`, { fontSize: '70%', textStyleClasses: ['annotation'] }
        ]
      });
    }
    const { selected: [choice] } = await this.world().filterableListPrompt(
          `tests of ${m.nameInPackage}`, items, {
            requester: this.view,
            preselect
          });
    if (choice) {
      sourceEditor.saveMark();
      sourceEditor.cursorPosition = { row: choice.row, column: 0 };
      sourceEditor.execCommand('goto line start');
      sourceEditor.centerRow(choice.row);
    }
    return true;
  }

  async interactivelyAddOrLoadModule (dir) {
    const p = this.selectedPackage;
    const m = this.selectedModule;
    const system = this.systemInterface;
    const requester = this.view;
    let mods;
    try {
      mods = await system.interactivelyAddModule(requester, m ? m.name : p ? p.address : null);
    } catch (e) {
      e === 'Canceled'
        ? requester.setStatusMessage(e)
        : this.world().inform(`Error while trying to load modules:\n${e.stack || e}`, { requester });
      return;
    }

    mods.forEach(({ name, error }) =>
      error
        ? requester.showError(`Error while loading module ${name}: ${error.stack || error}`)
        : requester.setStatusMessage(`Module ${name} loaded`));
    await this.updateModuleList(p);
    mods.length && this.selectModuleNamed(mods[0].name);
    return true;
  }

  async interactivelyCreateNewFolder (dir) {
    const { columnView } = this.ui;
    const td = columnView.treeData;
    if (!dir) return;
    const coreInterface = this.systemInterface.coreInterface;
    const name = await this.world().prompt('Enter folder name', { requester: this.view });
    if (!name) return;
    let dirPath = joinPath(dir, name);
    if (!dirPath.endsWith('/')) dirPath += '/';
    await coreInterface.resourceMkdir(dirPath);
    // uncollapse the parent node of the dir
    const parentNode = columnView.getExpandedPath().find(n => n.url === dir);
    if (!parentNode) return;
    td.invalidate(parentNode);
    await td.collapse(parentNode, false);
    await columnView.selectNode(parentNode.subNodes.find(n => n.url === dirPath));
  }

  async interactivelyAddNewModule (dir, type) {
    const { columnView } = this.ui;
    const td = columnView.treeData;
    if (!dir) return;
    const coreInterface = this.systemInterface.coreInterface;
    let name = '';
    if (type) {
      name = await this.world().prompt([
        'Enter module name', null], { requester: this.view });
      if (name) {
        name = name.replace(/(\.js|\.md|\.json)$/, '') + '.' + type;
      }
    } else {
      while (name !== undefined && !name.match(/(\.js|\.md|\.json)$/)) {
        name = await this.world().prompt({
          title: 'Enter module name',
          text: ['Supported file types are:\n', { fontSize: 16, fontWeight: 'normal' },
            'markdown (.md)\nJavascript (.js)\nJSON (.json)', { fontWeight: 'normal', fontSize: 16, fontStyle: 'italic' }]
        }, { requester: this.view });
      }
    }
    if (!name) return;
    let dirPath = joinPath(dir, name);
    await coreInterface.resourceEnsureExistance(dirPath, '\'format esm\';');

    // uncollapse the parent node of the dir
    const parentNode = columnView.getExpandedPath().find(n => n.url === dir);
    if (!parentNode) return;
    td.invalidate(parentNode);
    await td.collapse(parentNode, false);
    await columnView.selectNode(parentNode.subNodes.find(n => n.url === dirPath));
  }

  async interactivelyBrowseHistory () {
    const { left, right } = this.state.history;
    const current = arr.last(left);
    const currentIdx = left.indexOf(current);

    const items = left.concat(right).map(loc => ({
      isListItem: true,
      string: loc.module
        ? (loc.package ? loc.package.name + ' - ' + loc.module.nameInPackage : loc.module.nameInPackage)
        : loc.package
          ? loc.package.name || loc.package.address
          : 'strange location',
      value: loc
    }));

    const { selected: [choice] } = await this.world().filterableListPrompt(
      'Jump to location', items, { preselect: currentIdx, requester: this.view });
    if (choice) {
      if (left.includes(choice)) {
        this.state.history.left = left.slice(0, left.indexOf(choice) + 1);
        this.state.history.right = left.slice(left.indexOf(choice) + 1).concat(right);
      } else if (right.includes(choice)) {
        this.state.history.left = left.concat(right.slice(0, right.indexOf(choice) + 1));
        this.state.history.right = right.slice(right.indexOf(choice) + 1);
      }
      if (current) {
        const { scroll, cursor } = this.historyGetLocation();
        current.scroll = scroll; current.cursor = cursor;
      }
      await this.historySetLocation(choice);
    }

    return true;
  }

  async interactivelyRemoveSelectedItem (dir) {
    const { selectedPackage, ui: { columnView }, systemInterface } = this;
    const coreInterface = systemInterface.coreInterface;
    if (!dir || !selectedPackage) return;
    const parentNode = columnView.getExpandedPath().find(n => n.url === dir);
    const selectedNodeInDir = parentNode.subNodes.find(n => !n.isCollapsed);
    const textStyle = { fontSize: 16, fontWeight: 'normal' };
    if (!selectedNodeInDir) return;
    if (this.isModule(selectedNodeInDir)) {
      let removed = false;
      // if is .md or .json, just remove the file
      // else remove module!
      if (selectedNodeInDir.url.match(/(\.md|\.json)$/)) {
        removed = await this.execCommand('remove module');
      } else {
        removed = await this.execCommand('remove module', { mod: selectedNodeInDir });
      }
      // clear the module
      if (removed) {
        this.deactivateEditor();
        this.world()
          .withAllSubmorphsSelect(m =>
            m.isBrowser && m.selectedModule?.url === selectedNodeInDir.url)
          .forEach(m => m.getWindow().close(false));
      }
      return;
    }
    if (selectedNodeInDir.type === 'directory') {
      const proceed = await this.world().confirm([
        'Folder removal\n', {},
        'You are about to remove a folder containing several modules. ', textStyle,
        'All of these modules will be immediately unloaded from the system.\n', textStyle,
        'This may potentially crash the system, especially if the modules in question are currently in use by one or more objects. Proceed with caution.', textStyle
      ], { width: 400, requester: this.view });
      if (!proceed) return;
      const pkg = await coreInterface.getPackage(selectedPackage.address);
      const modulesToRemove = pkg.modules.filter(m => m.name.startsWith(selectedNodeInDir.url));
      for (let mod of modulesToRemove) {
        await this.execCommand('remove module', { mod });
      }
      await coreInterface.resourceRemove(selectedNodeInDir.url);
    }
    await this.refreshTree();
  }

  browseSnippetForSelection () {
    // produces a string that, when evaluated, will open the browser at the
    // same location it is at now
    const p = this.selectedPackage;
    const m = this.selectedModule;
    const c = this.selectedCodeEntity;
    const sysI = this.systemInterface;

    let codeSnip = '$world.execCommand("open browser", {';
    if (m) {
      codeSnip += `moduleName: "${m.nameInPackage}", `;
      if (p) codeSnip += `packageName: "${p.name}", `;
    } else {
      if (p) codeSnip += ` packageName: "${p.name}", `;
    }
    if (c) {
      codeSnip += `codeEntity: ${obj.isArray(c) ? JSON.stringify(c.map(c => obj.select(c, ['name', 'type']))) : `"${c.name}"`}`;
    }

    if (sysI.name !== 'local') codeSnip += `, systemInterface: "${sysI.name}"`;
    codeSnip += '});';

    return codeSnip;
  }

  menuItems () {
    const td = this.ui.columnView.treeData;
    const ed = this.ui.sourceEditor;

    const checked = Icon.textAttribute('check-square', { paddingRight: '3px' });
    const unchecked = Icon.textAttribute('square', { paddingRight: '3px' });
    Object.assign(checked[1], { float: 'none', display: 'inline' });

    const p = this.selectedPackage;
    const m = this.selectedModule;

    return [
      { command: 'refresh browser', target: this, showKeyShortcuts: false },
      p && { command: 'open browse snippet', target: this, showKeyShortcuts: false },
      m && { command: 'open selected module in text editor', target: this, showKeyShortcuts: false },
      (m || p) && { isDivider: true },
      [[...(td.showDependencyPackages ? checked : unchecked), ' ' + 'Display Dependency Packages', { float: 'none' }],
        () => { this.showDependencyPackages(!td.showDependencyPackages); }],
      [[...(td.showPkgVersion ? checked : unchecked), ' ' + 'Display Packages Version Number', { float: 'none' }],
        () => { this.showPackageVersionNumber(!td.showPkgVersion); }],
      [[...(td.showHiddenFolders ? checked : unchecked), ' ' + 'Show Hidden Folders', { float: 'none' }],
        () => { this.showHiddenFolders(!td.showHiddenFolders); }],
      [[...(ed.showLineNumbers ? checked : unchecked), ' ' + 'Display Line Numbers', { float: 'none' }],
        () => { ed.execCommand('toggle line numbers'); }],
      [[...(ed.textMap ? checked : unchecked), ' ' + 'Display Code Map', { float: 'none' }],
        () => { this.toggleTextMap(!ed.textMap); }]
    ].filter(Boolean);
  }
}
