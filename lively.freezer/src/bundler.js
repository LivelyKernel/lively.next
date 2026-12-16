/* global process */
import babel from '@babel/core';
import t from '@babel/types';
import { resource } from 'lively.resources';
import * as ast from 'lively.ast';
import * as classes from 'lively.classes';
import { arr, string, Path, fun, obj } from 'lively.lang';
import {
  es5Transpilation,
  replaceImportedNamespaces,
  replaceExportedVarDeclarations,
  ensureComponentDescriptors,
  replaceExportedNamespaces
} from 'lively.source-transform';
import {
  ensureComponentDescriptors as babel_ensureComponentDescriptors,
  replaceExportedVarDeclarations as babel_replaceExportedVarDeclarations,
  replaceExportedNamespaces as babel_replaceExportedNamespaces,
  replaceImportedNamespaces as babel_replaceImportedNamespaces,
  rewriteToCaptureTopLevelVariables as babel_rewriteToCaptureTopLevelVariables,
  getScopeFromPath,
  babelNodes
} from 'lively.source-transform/babel/plugin.js';
import {
  rewriteToCaptureTopLevelVariables,
  insertCapturesForFunctionDeclarations,
  insertCapturesForExportedImports
} from 'lively.source-transform/capturing.js';
import config from 'lively.morphic/config.js'; // can be imported without problems in nodejs
import { GlobalInjector } from 'lively.modules/src/import-modification.js';
import {
  fixSourceForBugsInGoogleClosure,
  gzip,
  brotli,
  ROOT_ID,
  generateLoadHtml,
  generateLoadHtmlForEntry,
  instrumentStaticSystemJS,
  compileOnServer
} from './util/helpers.js';
import { joinPath, ensureFolder } from 'lively.lang/string.js';
import { resolveViaImportMap } from 'lively.modules/src/import-map.js';


const separator = `__${'Separator'}__`; // obscure formatting to prevent breaking builds when this files in included

const GLOBAL_FETCH = `var G = typeof window !== "undefined" ? window :
      typeof global!=="undefined" ? global :
        typeof self!=="undefined" ? self : this;`;
const SYSTEMJS_STUB = `
${GLOBAL_FETCH}
if (!G.System) G.System = G.lively.FreezerRuntime;`;

const CLASS_INSTRUMENTATION_MODULES = [
  'lively.morphic',
  'lively.components',
  'lively.ide',
  'lively.halos',
  'lively.bindings',
  'lively-system-interface', // required to make inspector serializable
  'typeshift.components',
  'https://jspm.dev/npm:rollup@2.28.2' // this contains a bunch of class definitions which right now screws up the closure compiler
];

const ESM_CDNS = [/^esm:\/\/([^\/]*)\//, /^https:\/\/(?:ga\.jspm\.io|esm\.sh)\//];

// fixme: Why is a blacklist nessecary if there is a whitelist?
const CLASS_INSTRUMENTATION_MODULES_EXCLUSION = ['lively.lang'];

// rsm 30.7.24: There are packages which when bundled will crash any build reliably. We exclude these from any build by default.
const ALWAYS_EXCLUDED_MODULES = ['mermaid-it-markdown'];

const baseURL = typeof System !== 'undefined'
  ? System.baseURL.replace(/\\/g, '/')
  : ensureFolder((process.env.lv_next_dir || resource(new URL('../../', import.meta.url).href).path()).replace(/\\/g, '/'));

export function bulletProofNamespaces (code, chunkFileName, isResurrectionBuild, sourceMap = false) {
  if (sourceMap) {
    let { code: transformedCode, map } = babel.transform(code, {
      sourceMaps: true,
      comments: true,
      compact: true,
      plugins: [() => ({
        visitor: {
          Program (path) {
            const functionBody = path.get('body.0.expression.arguments.1.body')
            const [useStrictDirective] = functionBody.get('directives');
            if (useStrictDirective) {
              useStrictDirective.remove();
              functionBody.unshiftContainer('body', babel.parse("var __contextModule__ = typeof module !== 'undefined' ? module : arguments[1];").program.body[0]);
            }
            if (isResurrectionBuild) {
              path.get('body.0.expression.callee.object').replaceWith(t.Identifier('BootstrapSystem'));
              path.unshiftContainer('body', babel.parse(`BootstrapSystem._currentFile = ${JSON.stringify(chunkFileName)};`).program.body[0]);
            }
          },
          VariableDeclaration (path) {
            let hasPureComment = false;
            for (const declarator of path.node.declarations) {
              const init = declarator.init;
              if (!init) continue;
              const leading = init.leadingComments;
              if (Array.isArray(leading)) {
                hasPureComment = leading.some(comment => {
                  return comment.value.trim() === "#__PURE__";
                });
    
                if (hasPureComment) {
                  break;
                }
              }
            }
            if (!hasPureComment) return;
            try {
              const matchingGetter = path.get('declarations.0.init.arguments.0.properties').find(({ node: prop }) => prop?.key?.name === 'default' && prop.kind === 'get');
              const [returnStmt] = matchingGetter.get('body.body');
              if (!returnStmt?.isReturnStatement()) return;
              matchingGetter.get('body').unshiftContainer('body', babel.parse(`if (typeof ${returnStmt.node.argument.name} === 'undefined') throw new Error('Module not yet initialized!');`).program.body[0])
            } catch (err) {

            }
          }
        }
      })]
    });
    return { code: transformedCode, map }
  }

  let rewrites = [];
  let parsed = ast.parse(code, { withComments: true });
  const pureComments = parsed.allComments.filter(c => c.text === '#__PURE__');
  if (pureComments.length > 0) {
    ast.ReplaceVisitor.run(parsed, (node) => {
      if (node.type === 'VariableDeclaration') {
        const matchingComment = pureComments.find(c => node.start < c.start && c.end > node.end);
        if (!matchingComment) return node;
        const matchingGetter = node.declarations[0]?.init?.arguments?.[0]?.properties?.find(prop => prop?.key?.name === 'default' && prop.kind === 'get');
        if (!matchingGetter) return node;
        const getterBody = matchingGetter.value.body;
        const [returnStmt] = getterBody.body;
        if (returnStmt?.type !== 'ReturnStatement' || returnStmt.argument?.type !== 'Identifier') return node;
        rewrites.push([getterBody, `\nif (typeof ${returnStmt.argument.name} === 'undefined') throw new Error('Module not yet initialized!');\n`]);
      }
      return node;
    });
  }
  if (rewrites.length > 0) {
    arr.sortBy(rewrites, ([node]) => node.start).forEach(([node, snippet]) => {
      code = code.slice(0, node.start + 1) + snippet + code.slice(node.start + 1);
    });
  }
  if (isResurrectionBuild) {
    // this messes up the source map
    code = code.replace('System.register', `BootstrapSystem._currentFile = ${JSON.stringify(chunkFileName)};\nBootstrapSystem.register`);
  }
  code = code.replace("'use strict';", "var __contextModule__ = typeof module !== 'undefined' ? module : arguments[1];\n");
  return { code };
}

/**
 * Custom warn() that is triggered by RollupJS to inidicate problems with the bundle.
 * @param { object } warning - The warning object.
 * @param { function } warn - The custom error function to utilize for logging the warning.
 */
export function customWarn (warning, warn, bundler) {
  if (warning.code === 'UNRESOLVED_IMPORT') {
    // add the import to the source map to link to empty
    arr.pushIfNotIncluded(bundler.excludedModules, warning.source);
  }
  if (!bundler.verbose) return;
  switch (warning.code) {
    case 'THIS_IS_UNDEFINED':
    case 'EVAL':
    case 'MODULE_LEVEL_DIRECTIVE':
      return;
    case 'CIRCULAR_DEPENDENCY':
      bundler.resolver.setStatus({ status: warning.message });
      return;
    case 'SOURCEMAP_ERROR':
      // FIXME: for the time being, these are caused by babel
      // once we remove babel, these should go away
      // do not need to be filtered any more.
      return;
    case 'SHIMMED_EXPORT':
      if (warning.exporter === '@empty') return;
      if (warning.exporter.startsWith('\x00')) return;
      bundler.resolver.setStatus({ status: warning.message });
      return;
  }
  warn(warning);
}

/**
 * Generates unique id for a importer, importee pair.
 * This is for internal and debugging purpose only.
 * @param {string} id - The id of the imported module.
 * @param {string} importer - The id of the importing module.
 * @returns {string} A unique id for the module pair.
 */
function resolutionId (id, importer) {
  if (!importer) return id;
  else return importer + ' -> ' + id;
}

function equivalentCdnModuleIds (id) {
  if (!id || typeof id !== 'string') return [];
  const ids = [id];
  if (id.startsWith('https://')) ids.push(id.replace(/^https:/, 'esm:'));
  else if (id.startsWith('esm://')) ids.push(id.replace(/^esm:/, 'https:'));
  return ids;
}

/**
 * For a given id, returns wether or not it is imported
 * from one of the supported ESM CDNs.
 * @param { string } id - The id of the module in question.
 * @param { string } importer - The importing module.
 * @param { object } resolver - The resolver for the current build context (browser or node.js).
 * @returns { boolean } Wether or not the module was served from an ESM CDN.
 */
function isCdnImport (id, importer, resolver) {
  if (importer && importer !== ROOT_ID && ESM_CDNS.find(cdn => id.match(cdn) || importer.match(cdn))) {
    const { url } = resource(resolver.ensureFileFormat(importer)).root(); // get the cdn host root
    return ESM_CDNS.find(cdn => url.match(cdn));
  }
  return false;
}

/**
 * esm.sh rewrites Node built-ins to private `/node/*.mjs` URLs. Translate
 * those URLs back to standard `node:*` specifiers so the project's browser
 * import map can choose one consistent polyfill implementation.
 */
export function resolveEsmShNodeBuiltin (id, importer, importMap) {
  if (!id || !importer || !importMap ||
      !/^(?:esm|https):\/\/esm\.sh\//.test(importer)) return null;

  const match = id.match(/^\/node\/(.+)\.mjs$/) ||
    id.match(/^(?:esm|https):\/\/esm\.sh\/node\/(.+)\.mjs$/);
  if (!match) return null;

  const builtinName = match[1];
  const importers = [
    importer,
    ...Object.keys(importMap.scopes || {}).filter(scope => scope.includes('ga.jspm.io/'))
  ];
  for (const resolutionImporter of importers) {
    for (const builtinId of [`node:${builtinName}`, builtinName]) {
      const remapped = resolveViaImportMap(builtinId, importMap, resolutionImporter);
      if (remapped && remapped !== builtinId) return remapped;
    }
  }
  return null;
}

export default class LivelyRollup {
  constructor (props = {}) {
    this.setup(props);
  }

  setup ({
    snapshot,
    rootModule,
    resolver,
    excludedModules = [],
    autoRun = false,
    asBrowserModule = true,
    useTerser = false,
    useSwc = false,
    isResurrectionBuild = false,
    includePolyfills = true,
    includeLivelyAssets = true,
    compress = true,
    minify = true,
    captureModuleScope = true,
    verbose = false,
    sourceMap = false
  }) {
    this.verbose = verbose; // wether or not to log the warnings to the console that happen during build
    this.resolver = resolver; // resolves the modules to the respective urls, for either client or browser
    this.useTerser = useTerser;
    this.useSwc = useSwc;
    this.includePolyfills = includePolyfills; // wether or not to include the pointer event polyfill
    this.snapshot = null; // DEPRECATED
    if (rootModule) { this.rootModuleId = resolver.resolveModuleId(rootModule); } // the root module to use as an entry point
    this.autoRun = autoRun; // If root module is specified then this flag indicates that the main function of the module is to be invoked on load.
    this.asBrowserModule = asBrowserModule; // Wether or not to export this module as a browser loadable one. This will stub some nodejs packages like fs.
    this.excludedModules = excludedModules; // Set of package names whose modules to exclude from the bundle.
    this.excludedModules.push(...ALWAYS_EXCLUDED_MODULES);
    this.captureModuleScope = captureModuleScope; // Wether or not the scopes of the modules should be captured. This is needed for supporting meta programming capabilities in the bundle.
    this.isResurrectionBuild = isResurrectionBuild; // If set to true, this will make the lively.core modules hot swappable. This requires not only scope capturing but also embedding of constructs in the build that allow for hot swapping of the modules in the static build scripts.
    this.includeLivelyAssets = includeLivelyAssets; // If set to true, will include the default fonts and css from lively.next into the bundle. Disabling this is probably a bad idea.
    this.compress = compress; // If true, this will perform custom compression of the files to brotli and gzip.
    this.minify = minify;
    this.sourceMap = sourceMap;
    this.swcTransform = null;
    this._swcTransformPromise = null;

    this.globalMap = {}; // accumulates the package -> url mappings that are provided by each of the packages
    this.modulesWithDynamicLoads = new Set(); // collection of all modules that include System.import()
    this.hasDynamicImports = false; // Internal flag that indicates wether or not we need to perform code splitting or not.
    this.globalModules = {}; // Collection of global modules, which are not imported via ESM. Can be ditched?
    this.resolved = {};
    this.projectAssets = [];
    this.customFontFiles = [];
    this.projectsInBundle = new Map();
    this.moduleToPkg = new Map();
    this.moduleSources = {};
    this.entryPaths = null; // for multi-entry builds, stores the original entry paths

    this.resolver.setStatus({ label: 'Preparing bundle...' });
  }

  async ensureSwcTransform () {
    if (!this.useSwc) return null;
    if (this.swcTransform) return this.swcTransform;
    if (!this._swcTransformPromise) {
      const dynamicImport = new Function('specifier', 'return import(specifier);');
      // Keep this import non-static so browser-targeted rollup bundles
      // do not try to include the node-only SWC module.
      this._swcTransformPromise = dynamicImport('./bundler-swc.js').then(({ LivelySwcTransform }) => {
        this.swcTransform = new LivelySwcTransform({ captureObj: '__varRecorder__' });
        return this.swcTransform;
      });
    }
    return this._swcTransformPromise;
  }

  /**
   * Wether or not we need the (soon to be replaced) 0.21 version of SystemJS instead of SystemJS 6.x.x.
   */
  get needsOldSystem () {
    return this.isResurrectionBuild || !this.excludedModules.includes('lively.modules');
  }

  /**
   * Depending in the configuration of the bundle, we return a different
   * kind of resolution context, with Lively mappings for Node or the browser.
   * @returns { "node"|"systemjs-node"|"systemjs-browser" }
   */
  getResolutionContext () {
    if (!this.asBrowserModule) { return 'systemjs-node'; } else { return 'systemjs-browser'; }
    // fixme: how to configure "system-node"
  }

  modulePackageFor (moduleId) {
    return this.resolver.resolvePackage(moduleId, this.getResolutionContext()) ||
      equivalentCdnModuleIds(moduleId).map(id => this.moduleToPkg.get(id)).find(Boolean);
  }

  rememberModulePackage (moduleId, pkg) {
    if (!pkg) return;
    equivalentCdnModuleIds(moduleId).forEach(id => this.moduleToPkg.set(id, pkg));
  }

  defaultImportMapForCdnImports () {
    if (this._defaultCdnImportMap !== undefined) return this._defaultCdnImportMap;
    const knownPackage = [...new Set(this.moduleToPkg.values())].find(pkg => pkg?.systemjs?.importMap);
    if (knownPackage) return this._defaultCdnImportMap = knownPackage.systemjs.importMap;
    try {
      const freezerPackage = this.resolver.resolvePackage(
        this.resolver.normalizeFileName('lively.freezer/index.js'),
        this.getResolutionContext());
      return this._defaultCdnImportMap = freezerPackage?.systemjs?.importMap || null;
    } catch (err) {
      return this._defaultCdnImportMap = null;
    }
  }

  resolveBareLoadId (id) {
    if (!id || id === ROOT_ID || id.startsWith('__rootModule__:') ||
        id.startsWith('.') || id.startsWith('/') || id.startsWith('\0') || id.includes(':')) return null;
    const importMap = this.defaultImportMapForCdnImports();
    const remapped = importMap && resolveViaImportMap(id, importMap, '');
    if (remapped && remapped !== id) return remapped;
    try {
      const fallbackImporter = this.resolver.normalizeFileName('lively.freezer/index.js');
      return this.resolver.resolveModuleId(id, fallbackImporter, this.getResolutionContext());
    } catch (err) {
      return null;
    }
  }

  /**
   * Resolve relative imports with the target conditions and package mappings.
   * Imports from modules fetched by URL resolve against that URL.
   * @param { string } moduleId - The module from where the import happens.
   * @param { string } path - The relative path to be imported.
   */
  resolveRelativeImport (moduleId, path, isRequire = false) {
    if (/^[a-z][a-z\d+.-]+:\/\//i.test(moduleId) && !moduleId.startsWith('file:')) {
      return resource(moduleId).parent().join(path).withRelativePartsResolved().url;
    }
    return this.resolver.resolveModuleId(path, moduleId, this.getResolutionContext(), isRequire);
  }

  /**
   * Clear the id of a module from any host specific information.
   * @param { string } id - The id of the module.
   */
  normalizedId (id) {
    return id.replace(/\\/g, '/').replace(baseURL, '').replace('local://lively-object-modules/', '').replace('local_projects/', '');
  }

  /**
   * Given a module, determine the options we need to pass to the class transform
   * such that it transforms the custom class definitions in our modules
   * in a way that makes sense in a frozen build.
   * @param { Module } mod - The module object to transform the class definitions for.
   * @returns { object } The transform options.
   */
  getTransformOptions (modId, parsedSource) {
    if (modId === '@empty.js') return {};
    const parsedGlobals = parsedSource.scope?.globals && Object.keys(parsedSource.scope?.globals) || GlobalInjector.getGlobals(null, parsedSource);
    let version, name;
    const pkg = this.modulePackageFor(modId);
    if (pkg) {
      name = pkg.name;
      version = pkg.version;
    } else if (modId.startsWith('esm://')) {
      [name, version] = resource(modId).path().slice(1).split('@');
      if (version) version = version.split('/')[0];
    } else {
      // assuming the module comes from jspm
      version = modId.split('@')[1];
      name = modId.split('npm:')[1].split('@')[0];
    }
    const normalizedId = this.normalizedId(modId);
    const pathInPackage = this.resolver.pathInPackageFor(modId);
    const classToFunction = this.sourceMap ? {
        classHolder: babel.parse(`((lively.FreezerRuntime || lively.frozenModules).recorderFor(${JSON.stringify(normalizedId)}, __contextModule__))`).program.body[0].expression,
        functionNode: t.Identifier('initializeES6ClassForLively'),
        transform: (path, options) => {
          classes.classToFunctionTransformBabel(path, {}, options);
        },
        nodes: babelNodes,
        currentModuleAccessor: babel.parse(`({
          pathInPackage: () => {
             return ${JSON.stringify(pathInPackage)}
          },
          unsubscribeFromToplevelDefinitionChanges: () => () => {},
          subscribeToToplevelDefinitionChanges: () => () => {},
          package: () => { 
            return {
              name: ${JSON.stringify(name)},
              version: ${JSON.stringify(version)}
            } 
          } 
        })`).program.body[0].expression
      } : {
        classHolder: ast.parse(`((lively.FreezerRuntime || lively.frozenModules).recorderFor(${JSON.stringify(normalizedId)}, __contextModule__))`).body[0].expression,
        functionNode: { type: 'Identifier', name: 'initializeES6ClassForLively' },
        transform: classes.classToFunctionTransform,
        currentModuleAccessor: ast.parse(`({
          pathInPackage: () => {
             return ${JSON.stringify(pathInPackage)}
          },
          unsubscribeFromToplevelDefinitionChanges: () => () => {},
          subscribeToToplevelDefinitionChanges: () => () => {},
          package: () => { 
            return {
              name: ${JSON.stringify(name)},
              version: ${JSON.stringify(version)}
            } 
          } 
        })`).body[0].expression
      };
    return {
      captureImports: this.sourceMap, // for the babel transform, we need to capture imports as well
      exclude: [
        'System',
        '__contextModule__',
        ...this.resolver.dontTransform(modId, [...ast.query.knownGlobals, ...parsedGlobals]),
        ...arr.range(0, 50).map(i => `__captured${i}__`)
      ],
      classToFunction
    };
  }

  getSwcTransformOptions (modId, source, { instrumentClasses, moduleHash, enableDynamicImportTransform = true } = {}) {
    if (modId === '@empty.js') return {};
    let parsedSource;
    try {
      parsedSource = ast.parse(source);
    } catch (err) {
      parsedSource = { scope: { globals: {} } };
    }
    const parsedGlobals = parsedSource.scope?.globals && Object.keys(parsedSource.scope.globals) || GlobalInjector.getGlobals(null, parsedSource);
    let resolvedImports = {};
    try {
      const scope = ast.query.topLevelDeclsAndRefs(parsedSource).scope;
      const imports = ast.query.imports(scope);
      const exports = ast.query.exports(scope);
      const moduleSources = new Set([
        ...imports.map(imp => imp.fromModule).filter(Boolean),
        ...exports.map(exp => exp.fromModule).filter(Boolean)
      ]);
      for (const sourceId of moduleSources) {
        const resolved = this.resolveId(sourceId, modId);
        if (resolved && typeof resolved === 'string') {
          resolvedImports[sourceId] = this.normalizedId(resolved);
        }
      }
    } catch (err) {
      resolvedImports = {};
    }
    let version, name;
    const pkg = this.modulePackageFor(modId);
    if (pkg) {
      name = pkg.name;
      version = pkg.version;
    } else if (modId.startsWith('esm://')) {
      [name, version] = resource(modId).path().slice(1).split('@');
      if (version) version = version.split('/')[0];
    } else {
      version = modId.split('@')[1];
      name = modId.split('npm:')[1].split('@')[0];
    }
    const normalizedId = this.normalizedId(modId);
    const classHolder = `((lively.FreezerRuntime || lively.frozenModules).recorderFor(${JSON.stringify(normalizedId)}, __contextModule__))`;
    const currentModuleAccessor = `({
      pathInPackage: () => ${JSON.stringify(this.resolver.pathInPackageFor(modId))},
      unsubscribeFromToplevelDefinitionChanges: () => () => {},
      subscribeToToplevelDefinitionChanges: () => () => {},
      package: () => ({
        name: ${JSON.stringify(name)},
        version: ${JSON.stringify(version)}
      })
    })`;
    return {
      moduleId: normalizedId,
      packageName: name,
      packageVersion: version,
      currentModuleAccessor,
      // Keep parity with legacy transform pipeline:
      // import capture is only enabled for source-map builds.
      // Re-exported imports are handled separately by the SWC transform's
      // export { x } from '...' splitting (when capture_imports is false,
      // it still splits re-export-from statements for capture).
      captureImports: this.sourceMap,
      enableDynamicImportTransform,
      resurrection: this.isResurrectionBuild,
      // For resurrection builds, wrap function declarations through __define__
      ...(this.isResurrectionBuild ? { declarationWrapper: `__varRecorder__[${JSON.stringify(normalizedId + '__define__')}]` } : {}),
      resolvedImports,
      classToFunction: instrumentClasses ? {
        classHolder,
        functionNode: 'initializeES6ClassForLively',
        currentModuleAccessor
      } : null,
      exclude: [
        'System',
        '__contextModule__',
        ...this.resolver.dontTransform(modId, [...ast.query.knownGlobals, ...parsedGlobals]),
        ...arr.range(0, 50).map(i => `__captured${i}__`)
      ],
      sourceMap: this.sourceMap,
      filename: modId,
      ...(moduleHash != null ? { moduleHash } : {})
    };
  }

  /**
   * Returns the source code of the root module for the current freeze build.
   * This needs to be a module as specified by the config.
   * @returns { string } The source code of the root module.
   */
  async getRootModule () {
    if (this.rootModuleId) {
      if (!this.autoRun) { // if there is no main function specified, we just export the entire module in the root module
        return `export * from ${JSON.stringify(this.rootModuleId)};`;
      }
      return await this.synthesizeMainModule();
    }
  }

  async getRootModuleForEntry (entryPath) {
    // Generate a synthetic root module for a specific entry point
    // This is used in multi-entry builds where each entry needs its own wrapper
    if (!this.autoRun) {
      return `export * from ${JSON.stringify(entryPath)};`;
    }
    return await this.synthesizeMainModuleForEntry(entryPath);
  }

  /**
   * Returns the source code of a synthesized modules that creates plain
   * morphic world and then calls the configured main method with that
   * world as the argument.
   */
  async synthesizeMainModule () {
    let mainModuleSource = await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/src/util/main-module.js'))).read();
    mainModuleSource = mainModuleSource.replaceAll('TRACE', this.isResurrectionBuild ? 'true' : 'false');
    return mainModuleSource.replace('prepare()', `const { main, WORLD_CLASS = World, TITLE } = await System.import(${JSON.stringify(this.rootModuleId)})`);
  }

  async synthesizeMainModuleForEntry (entryPath) {
    // Generate a synthetic main module for a specific entry point
    let mainModuleSource = await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/src/util/main-module.js'))).read();
    mainModuleSource = mainModuleSource.replaceAll('TRACE', this.isResurrectionBuild ? 'true' : 'false');
    return mainModuleSource.replace('prepare()', `const { main, WORLD_CLASS = World, TITLE } = await System.import(${JSON.stringify(entryPath)})`);
  }

  /**
   * Determines if a given module requires the scope to be captured.
   * Capturing the scope means that the module gets exposed to the static runtime
   * and allows deserialization to work in the bundled instances.
   * In principle, the following modules need the scope to be captured:
   * 1. component modules (.cp.js)
   * 2. Any modules that are imported by the component modules.
   * 3. Any objects that we want to copy at runtime... but how do we identify those? All the modules that require custom class transformations? Any modules that are not 3rd party?
   * @param { string } moduleId - The id of the module.
   * @param { string } importModuleId - The id of the module that imported the module.
   */
  needsScopeToBeCaptured (moduleId, importModuleId, sourceCode = false) {
    if (sourceCode && this.resolver.detectFormatFromSource(sourceCode) === 'global') return false; // skip global modules since they are non esm
    if (this.isResurrectionBuild && this.wasFetchedFromEsmCdn(moduleId)) return true;
    if (importModuleId && resource(moduleId).host() !== resource(importModuleId).host()) {
      return false;
    }
    return !this.wasFetchedFromEsmCdn(moduleId); // just capture anything that is a core module
  }

  /**
   * Returns wether or not a particular module was loaded from an ESM server.
   * @param { string } moduleId - The module in question.
   * @returns { boolean }
   */
  wasFetchedFromEsmCdn (moduleId) {
    return !!ESM_CDNS.find(url => moduleId.match(url));
  }

  /**
   * Determine if the given module needs the class definitions to be instrumented.
   * Reminder: We need this instrumentation to make our custom property definition work
   * among other things, which is needed for deserialization etc.
   * This is particulary tricky. We can check for the following:
   * 1. Wether or not we directly subclass Morph, ViewModel etc... but that only works for direct subcclasses in a module. What happens to further derived subclasses?
   * 2. For further derived subsclasses we need to gather class derivation info during code analysis.... that is quite annoying...
   * 3. Rejecting all modules coming from a esm cdn (those surely do not rely on our custom stuff)
   * @param { string } moduleId - The id of the module.
   * @param { string } moduleSource - The source code of the module.
   */
  needsClassInstrumentation (moduleId, moduleSource) {
    if (CLASS_INSTRUMENTATION_MODULES_EXCLUSION.some(pkgName => moduleId.includes(pkgName))) { return false; } // is explicitly excluded
    if (CLASS_INSTRUMENTATION_MODULES.some(pkgName => moduleId.includes(pkgName) || pkgName === moduleId)) { // belongs to lively package
      return true;
    }
    if (this.isResurrectionBuild) return true;
    if (this.wasFetchedFromEsmCdn(moduleId)) return false; // never instrument stuff from ESM cdns
    if (this.isComponentModule(moduleId)) return true; // defines components
    if (moduleSource && moduleSource.match(/extends\ (Morph|Image|Ellipse|HTMLMorph|Path|Polygon|Text|InteractiveMorph|ViewModel)/)) return true; // contains lively class defs, but...
    // fixme: ...how about 3rd party derivations of lively classes in non lively modules (such as local project?) i.e: [class CustomMorph extends MyMorph] extends Morph ?
    return false;
  }

  /**
   * Returns wether or not the given module id belongs to a component module.
   * @param { string } moduleId - The module id.
   */
  isComponentModule (moduleId) {
    return moduleId.endsWith('.cp.js');
  }

  isLivelyCoreModule (moduleId) {
    return moduleId.includes('lively.');
  }

  /**
   * Returns true if the given module contains code of the sort of System.import(...) which we need
   * to convert into plain import() calls for rollup to consume correctly.
   * @param { string } moduleId - The module id.
   */
  needsDynamicLoadTransform (sourceCode) {
    return sourceCode.includes('System.import'); // good enough
  }

  rewriteExcludedDynamicImports (sourceCode) {
    if (!this.needsDynamicLoadTransform(sourceCode)) return sourceCode;
    const replacements = [];
    babel.traverse(babel.parse(sourceCode), {
      CallExpression: path => {
        const { callee } = path.node;
        if (!t.isMemberExpression(callee) || callee.computed ||
            !t.isIdentifier(callee.object, { name: 'System' }) ||
            !t.isIdentifier(callee.property, { name: 'import' }) ||
            path.node.arguments.length !== 1) return;
        const specifier = path.get('arguments.0').evaluate();
        if (specifier.confident && typeof specifier.value === 'string' &&
            this.excludedModules.some(pkg => specifier.value === pkg || specifier.value.startsWith(`${pkg}/`))) {
          replacements.push({ start: callee.start, end: callee.end });
        }
      }
    });
    return replacements.reverse().reduce(
      (rewritten, { start, end }) => rewritten.slice(0, start) + "System['import']" + rewritten.slice(end),
      sourceCode);
  }

  /**
   * Prepares the source code of a given module such that all SystemJS
   * dependent import calls are replaced by native import() such that
   * rollup is able to perform proper code splitting.
   * @param { string } source - The source code of the module to transform.
   * @param { string } moduleId - The module id.
   */
  instrumentDynamicLoads (parsed, moduleId) {
    return ast.ReplaceVisitor.run(parsed, (node) => {
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
        if (node.callee.property.name === 'import' && node.callee.object.name === 'System' && node.arguments.length === 1) {
          // evaluate the imported expression on the spot
          // this forces lively.modules into the system. This can not be supported
          try {
            const resolvedImport = eval(ast.stringify(node.arguments[0]));
            if (resolvedImport) this.hasDynamicImports = true;
            return ast.parse(`import(${JSON.stringify(resolvedImport)})`).body[0].expression;
          } catch (err) {
            return node;
          }
        }
      }
      return node;
    });
  }

  babel_instrumentDynamicLoads (path) {
    const self = this;
    path.traverse({
      CallExpression (path) {
        if (path.get('callee').type === 'MemberExpression' && path.get('arguments').length === 1) {
          const { property, object } = path.get('callee').node;
          if (property.name === 'import' && object.name === 'System') {
            try {
              const resolvedImport = eval(path.get('arguments')[0].getSource());
              if (resolvedImport) self.hasDynamicImports = true;
              path.replaceWith(babel.parse(`import(${JSON.stringify(resolvedImport)})`).program.body[0].expression);
            } catch (err) {
            }
          }
        }
      }
    });
  }

  getInvalidLocalExports (source) {
    try {
      const parsed = ast.parse(source);
      const topLevel = ast.query.topLevelDeclsAndRefs(parsed);
      const exports = ast.query.exports(topLevel.scope, true);
      return exports
        .filter(exp => !exp.fromModule && exp.local && !exp.decl)
        .map(exp => `${exp.exported}<=${exp.local}`);
    } catch (err) {
      return [];
    }
  }

  getExportedNames (source) {
    try {
      const parsed = ast.parse(source);
      const topLevel = ast.query.topLevelDeclsAndRefs(parsed);
      const exports = ast.query.exports(topLevel.scope, true);
      return new Set(exports.map(exp => exp.exported).filter(Boolean));
    } catch (err) {
      // Fallback: regex-based export detection for code that acorn can't parse
      // in strict module mode (e.g., class-to-function transformed output).
      const names = new Set();
      const exportRe = /export\s*\{([^}]+)\}/g;
      const defaultRe = /export\s+default\b/g;
      let m;
      while ((m = exportRe.exec(source)) !== null) {
        m[1].split(',').forEach(spec => {
          const parts = spec.trim().split(/\s+as\s+/);
          const exported = (parts[1] || parts[0]).trim();
          if (exported) names.add(exported);
        });
      }
      if (defaultRe.test(source)) names.add('default');
      // Also match `export function/class/const/let/var`
      const declRe = /export\s+(?:async\s+)?(?:function|class|const|let|var)\s+(\w+)/g;
      while ((m = declRe.exec(source)) !== null) names.add(m[1]);
      return names;
    }
  }

  shouldCompareSwcForModule (id) {
    const patterns = (process.env.LV_SWC_COMPARE_MODULES || '')
      .split(',')
      .map(ea => ea.trim())
      .filter(Boolean);
    if (patterns.length === 0) return false;
    return patterns.some(pattern => id.includes(pattern));
  }

  async writeSwcComparisonArtifacts (id, swcCode, legacyCode) {
    try {
      const outputDir = process.env.LV_SWC_COMPARE_DIR || '/tmp/lively-swc-compare';
      const safeModuleName = id.replace(/[^\w.-]+/g, '_').slice(-180);
      const swcFile = joinPath(outputDir, `${safeModuleName}.swc.js`);
      const legacyFile = joinPath(outputDir, `${safeModuleName}.legacy.js`);
      await Promise.all([
        resource(this.resolver.ensureFileFormat(swcFile)).write(swcCode),
        resource(this.resolver.ensureFileFormat(legacyFile)).write(legacyCode)
      ]);
      if (this.verbose) {
        console.warn(`       SWC comparison: ${swcFile}, ${legacyFile}`);
      }
    } catch (err) {
      if (this.verbose) console.warn(`\x1b[33m       [!] SWC comparison write failed: ${err.message}\x1b[0m`);
    }
  }

  async transformWithLegacyPipeline (source, id, needsLoadInstrumentation) {
    const self = this;

    // FIXME: here we need to move over to a babel transform and also pass over the sourcemap
    // The easiest way to achieve thatis via an inline visitor that basically performs the same steps as below within babel.
    if (this.sourceMap) {
      function inlinePlugin () {
        return {
          visitor: {
            Program (path, state) {
              const source = self.moduleSources[id];
              if (!source) return;
              if (id === ROOT_ID && !needsLoadInstrumentation) return;
              if (needsLoadInstrumentation) {
                self.babel_instrumentDynamicLoads(path, state, id);
              }
              if (id === ROOT_ID) return;
              // this capturing stuff needs to behave differently when we have dynamic imports. Why??
              const instrumentClasses = self.needsClassInstrumentation(id, source);
              if (instrumentClasses || self.needsScopeToBeCaptured(id, null, source)) {
                const sourceHash = string.hashCode(source); // why cant we use the original source here? because other plugins already scrambled the code...
                self.babel_captureScope(path, id, sourceHash, instrumentClasses);
              }
            }
          }
        };
      }

      const { code, map } = babel.transform(source, {
        sourceMaps: true,
        compact: true,
        comments: false,
        plugins: [inlinePlugin]
      });

      return { code, map };
    }

    let parsed = ast.parse(source);

    if (needsLoadInstrumentation) {
      parsed = this.instrumentDynamicLoads(parsed, id);
    }

    // Root modules (both single-entry ROOT_ID and multi-entry synthetic modules)
    // only need dynamic load instrumentation, not scope capturing
    if (id === ROOT_ID || id.startsWith('__rootModule__:')) {
      return ast.stringify(parsed);
    }

    const instrumentClasses = this.needsClassInstrumentation(id, source);
    if (this.needsScopeToBeCaptured(id, null, source) || instrumentClasses) {
      const sourceHash = string.hashCode(await this.resolver.load(id));
      parsed = await this.captureScope(parsed, id, sourceHash, instrumentClasses);
    }

    return ast.stringify(parsed);
  }

  /**
   * A custom transform() callback for RollupJS.
   * @param { string } source - The source code of a module.
   * @param { string } id - The id of the module to be transformed.
   */
  async transform (source, id) {
    if (id.startsWith('\0') || id.endsWith('.json') || this.excludedModules.find(m => id.startsWith(m))) {
      return source;
    }
    // We use the string 'projectAsset' there in regular code to enable correct reconciliation.
    const modulePath = id.replace(/\\/g, '/');
    if (!modulePath.includes('lively.ide/components/helpers.js')) {
      const projectAssetRegex = /projectAsset\('(?<assetName>[^']*)'(?:,\s*import\.meta\.url)?\)/g;
      const projectPath = modulePath.match(/^(.*\/local_projects\/([^/]+)\/)/);
      const currentlyTransformedProject = projectPath?.[2];

      if (projectPath) this.projectsInBundle.set(currentlyTransformedProject, this.resolver.ensureFileFormat(projectPath[1]));

      const assetNameRewriter = (match, assetName) => {
        const newName = currentlyTransformedProject + '__' + assetName;

        this.projectAssets.push({
          oldName: assetName,
          newName,
          project: currentlyTransformedProject
        });
        return `projectAsset(\'${newName}\')`;
      };

      source = source.replaceAll(projectAssetRegex, assetNameRewriter); // needs to be performed in a way to preserve sourcemap
    }

    source = this.rewriteExcludedDynamicImports(source);
    const needsLoadInstrumentation = this.needsDynamicLoadTransform(source);

    if (this.useSwc) {
      const swcTransform = await this.ensureSwcTransform();
      if (id === ROOT_ID || id.startsWith('__rootModule__:')) {
        if (!needsLoadInstrumentation) return source;
        // Only rewrite System.import() → import(), skip scope capture
        this.hasDynamicImports = true;
        return swcTransform.transformDynamicImportsOnly(source, { filename: id }).code;
      }
      const instrumentClasses = this.needsClassInstrumentation(id, source);
      const needsScopeCapture = this.needsScopeToBeCaptured(id, null, source) || instrumentClasses;
      if (!needsScopeCapture) {
        if (!needsLoadInstrumentation) return source;
        // Only rewrite System.import() → import(), skip scope capture
        this.hasDynamicImports = true;
        return swcTransform.transformDynamicImportsOnly(source, { filename: id }).code;
      }
      // Full SWC transform: DynamicImportTransform runs at step 5 (before
      // ScopeCapturingTransform at step 7), so System.import() is rewritten
      // before System references get captured as __varRecorder__.System.
      if (needsLoadInstrumentation) this.hasDynamicImports = true;
      const moduleHash = this.isResurrectionBuild ? string.hashCode(await this.resolver.load(id)) : undefined;
      const swcOptions = this.getSwcTransformOptions(id, source, { instrumentClasses, moduleHash, enableDynamicImportTransform: needsLoadInstrumentation });
      let { code, map } = await swcTransform.transformAsync(source, swcOptions);
      if (this.shouldCompareSwcForModule(id)) {
        if (!this._swcComparedModules) this._swcComparedModules = new Set();
        if (!this._swcComparedModules.has(id)) {
          this._swcComparedModules.add(id);
          const legacyResult = await this.transformWithLegacyPipeline(source, id, needsLoadInstrumentation);
          const legacyCode = typeof legacyResult === 'string' ? legacyResult : legacyResult.code;
          await this.writeSwcComparisonArtifacts(id, code, legacyCode || '');
        }
      }
      const invalidExports = this.getInvalidLocalExports(code);
      const sourceExports = this.getExportedNames(source);
      const transformedExports = this.getExportedNames(code);
      const missingExports = [...sourceExports].filter(name => !transformedExports.has(name));
      const skipMissingExportFallback = id.includes('dompurify@3.3.0/dist/purify.es.mjs');
      if (invalidExports.length > 0 || (missingExports.length > 0 && !skipMissingExportFallback)) {
        const diagnostics = [
          invalidExports.length > 0 ? `unresolved exports: ${invalidExports.join(', ')}` : '',
          missingExports.length > 0 ? `missing exports: ${missingExports.join(', ')}` : ''
        ].filter(Boolean).join('; ');
        throw new Error(`SWC transform produced mismatched exports for ${id}: ${diagnostics}`);
      }
      if (skipMissingExportFallback && missingExports.length > 0 && this.verbose) {
        console.warn(`\x1b[33m       [!] SWC export parity: ${id}; missing: ${missingExports.join(', ')} (keeping SWC output)\x1b[0m`);
      }
      return { code, map };
    }

    return await this.transformWithLegacyPipeline(source, id, needsLoadInstrumentation);
  }

  /**
   * A custom resolve() callback for RollupJS
   * @param { string } id - The module id to be resolved.
   * @param { string } importer - The module id that is importing said module.
   */
  resolveId (id, importer, isRequire = false) {
    const cacheKey = (isRequire ? 'require ' : '') + resolutionId(id, importer);
    if (this.resolved[cacheKey]) return this.resolved[cacheKey];
    if (id === ROOT_ID) return id;
    // Handle synthetic root modules for multi-entry builds
    if (id.startsWith('__rootModule__:')) return id;
    // Class instrumentation injects this dependency. Resolve it from the
    // freezer's installation rather than requiring every source package to
    // declare the compiler's runtime dependency.
    if (id === 'lively.classes/runtime.js') return this.resolver.resolveModuleId(id, undefined, this.getResolutionContext());
    // handle standalone
    if (!importer) return this.resolver.resolveModuleId(id, importer, this.getResolutionContext(), isRequire);

    const importingPackage = this.modulePackageFor(importer);
    // honor the systemjs options within the package config
    let { map: mapping, importMap } = importingPackage?.systemjs || {};
    if (!importMap && this.wasFetchedFromEsmCdn(importer)) {
      importMap = this.defaultImportMapForCdnImports();
    }

    const builtinRemapping = resolveEsmShNodeBuiltin(id, importer, importMap);
    if (builtinRemapping) {
      id = builtinRemapping;
    } else if (isCdnImport(id, importer, this.resolver)) {
      if (id.startsWith('.')) {
        id = resource(importer).parent().join(id).withRelativePartsResolved().url;
      } else if (id.startsWith('/')) {
        id = resource(importer).root().join(id).withRelativePartsResolved().url;
      }
    }

    if (mapping) {
      let remapped = mapping[id];
      if (remapped) {
        if (this.excludedModules.includes(id)) return id;
        const ctx = this.asBrowserModule ? '~node' : 'node';
        if (remapped[ctx]) remapped = remapped[ctx];
        if (typeof remapped === 'string') id = remapped;
      }
    }

    if (importMap) {
      this._defaultCdnImportMap = importMap;
      let remapped = resolveViaImportMap(id, importMap, this.resolver.ensureFileFormat(importer))
      if (remapped) id = remapped;
    }
    
    this.rememberModulePackage(id, importingPackage);

    let absolutePath;

    if (id.startsWith('.')) { // handle some kind of relative import
      try {
        absolutePath = this.resolveRelativeImport(importer, id, isRequire);
        if (this.belongsToExcludedPackage(absolutePath)) return null;
        return this.resolved[cacheKey] = absolutePath;
      } catch (err) {
        return null;
      }
    }

    // Resolve from the importing module so separate dependency instances stay separate.

    absolutePath = this.resolver.resolveModuleId(id, importer, this.getResolutionContext(), isRequire);
    if (this.belongsToExcludedPackage(absolutePath)) return id;
    return this.resolved[cacheKey] = absolutePath;
  }

  belongsToExcludedPackage (id) {
    if (id === null) return true;
    const pkg = this.resolver.resolvePackage(id, this.getResolutionContext());
    if (pkg && this.excludedModules.includes(pkg.name)) {
      return true;
    }
    return false;
  }

  /**
   * A custom resolveDynamicImport() which takes into account some of
   * the excluded modules.
   * @param { AstNode } node - The ast node that represents the dynamic import call site.
   * @param { string } importer - The id of the module where the dynamic import is triggered from.
   */
  resolveDynamicImport (node, importer) {
    if (typeof node !== 'string') return null;
    const id = node;
    const res = this.resolveId(id, importer);
    if (res && obj.isString(res)) {
      return {
        external: false,
        id: res
      };
    }
    return res;
  }

  /**
   * A custom load() for RollupJS. This handles the fetching of the source code
   * for a given module id.
   * @param { string } id - The module id to getch the source code for.
   * @returns { string } The source code.
   */

  async load(id) {
    return this.moduleSources[id] = await this.perform_load(id);
  }

  async perform_load (id) {
    if (this.excludedModules.find(m => id.startsWith(m))) {
      if (id === 'lively.ast') {
        return `
        let nodes = {}, query = {}, transform = {}, BaseVisitor = Object;
        export { nodes, query, transform, BaseVisitor };`;
      }
      if (id === 'lively.modules') {
        return `
        let scripting = {};
        export { scripting };`;
      }
      return '';
    }

    const resolvedBareId = this.resolveBareLoadId(id);
    if (resolvedBareId && resolvedBareId !== id) return this.perform_load(resolvedBareId);

    if (id === ROOT_ID) {
      const res = await this.getRootModule();
      return res;
    }

    // Handle entry-specific root modules for multi-entry builds
    // Format: __rootModule__:<hash>
    // Look up the actual entry path from the entryPaths mapping
    if (id.startsWith('__rootModule__:')) {
      const entryPath = this.entryPaths[id];
      if (!entryPath) {
        throw new Error(`No entry path found for root module ID: ${id}`);
      }
      const res = await this.getRootModuleForEntry(entryPath);
      return res;
    }
    const pkg = this.resolver.resolvePackage(id, this.getResolutionContext());
    if (pkg && this.excludedModules.includes(pkg.name) &&
        !id.endsWith('.json')) {
      return '';
    }

    let s = await this.resolver.load(id);
    if (id.endsWith('.json')) {
      return s;
    }
    s = fixSourceForBugsInGoogleClosure(id, s);

    return s;
  }

  async buildStart (plugin) {
    this.resolver.setStatus({ status: 'Transforming modules...' });
    await this.resolver.whenReady();
    // Only emit ROOT_ID chunk for single-entry builds with autoRun
    // For multi-entry builds, we use the actual entry points instead
    if (this.autoRun && this.rootModuleId) {
      plugin.emitFile({
        type: 'chunk',
        id: ROOT_ID
      });
    }
  }

  /**
   * Instruments code of a module such that the scope of the module
   * i.e. the class/function/variable definitions are captured and can
   * be accessed at runtime. This is essential to enable serialization
   * in bundles or allow resurrection builds that can be incrementally
   * enhanced dynamically later on.
   * @param { string } source - The source code of the module to be instrumented.
   * @param { string } id - The id of the module.
   * @returns { string } The instrumented source code.
   */
  async captureScope (parsed, id, hashCode, instrumentClasses) {
    let classRuntimeImport = '';
    const recorderName = '__varRecorder__';
    const declsAndRefs = ast.query.topLevelDeclsAndRefs(parsed);
    const exports = [];
    for (let exp of ast.query.exports(declsAndRefs.scope)) {
      if (exp.local && exp.exported !== 'default' && exp.exported !== exp.local) {
        // retrieve all the exports of the module
        exports.push(JSON.stringify('__rename__' + exp.local + '->' + exp.exported));
        continue;
      }
      if (exp.exported === '*') {
        // retrieve all the exports of the module
        exports.push(JSON.stringify('__reexport__' + this.normalizedId(await this.resolveId(exp.fromModule, id))));
        continue;
      }
      if (exp.exported === 'default') {
        exports.push(JSON.stringify('__default__' + exp.local)); // in order to capture this
      }
      exports.push(JSON.stringify(exp.exported));
    }
    const normalizedId = this.normalizedId(id);
    const localLivelyVar = declsAndRefs.declaredNames.includes('lively');
    const recorderString = this.captureModuleScope
      ? `${localLivelyVar ? GLOBAL_FETCH : ''} const ${recorderName} = (${localLivelyVar ? 'G.' : ''}lively.FreezerRuntime || ${localLivelyVar ? 'G.' : ''}lively.frozenModules).recorderFor(${JSON.stringify(normalizedId)}, __contextModule__);\n`
      : '';
    const moduleHash = `${recorderName}.__module_hash__ = ${hashCode};\n`;
    const moduleExports = `${recorderName}.__module_exports__ = ${recorderName}.__module_exports__ || [${exports.join(',')}];\n`;
    const captureObj = { name: recorderName, type: 'Identifier' };
    const tfm = fun.compose(rewriteToCaptureTopLevelVariables, ast.transform.objectSpreadTransform);
    const opts = this.getTransformOptions(this.resolver.resolveModuleId(id), parsed);
    const currentModuleAccessor = opts.classToFunction.currentModuleAccessor;

    if (instrumentClasses) {
      classRuntimeImport = `import { initializeClass as initializeES6ClassForLively } from "${this.isResurrectionBuild ? 'livelyClassesRuntime.js' : 'lively.classes/runtime.js'}";\n`;
    } else {
      opts.classToFunction = false;
    }

    let instrumented = parsed;
    if (this.isComponentModule(id)) {
      instrumented = ensureComponentDescriptors(parsed, normalizedId, recorderName);
    }

    let defaultExport = '';
    if (this.captureModuleScope) {
      instrumented = replaceExportedVarDeclarations(parsed, recorderName, normalizedId);
      if (this.isResurrectionBuild) {
        instrumented = await replaceImportedNamespaces(instrumented, id, this);
        instrumented = await replaceExportedNamespaces(instrumented, id, this);
      }
      instrumented = tfm(instrumented, captureObj, opts);
      instrumented = insertCapturesForExportedImports(instrumented, { captureObj });
      instrumented = insertCapturesForFunctionDeclarations(instrumented, {
        declarationWrapper: ast.nodes.member(captureObj, ast.nodes.literal(normalizedId + '__define__')),
        currentModuleAccessor
      });

      const imports = [];
      const toBeReplaced = [];

      ast.custom.forEachNode(instrumented, (n) => {
        if (n.type === 'ImportDeclaration') arr.pushIfNotIncluded(imports, n);
        if (n.type === 'ExportDefaultDeclaration') {
          let exp;
          switch (n.declaration.type) {
            case 'Literal':
              exp = Path('declaration.raw').get(n);
              break;
            case 'Identifier':
              exp = Path('declaration.name').get(n);
              break;
            case 'ClassDeclaration':
            case 'FunctionDeclaration':
              exp = Path('declaration.id.name').get(n);
              break;
          }
          if (exp) defaultExport = `${captureObj.name}.default = ${exp};\n`;
        }
      });
      for (const stmts of Object.values(arr.groupBy(imports, imp => imp.source.value))) {
        const toBeMerged = stmts.filter(stmt => stmt.specifiers.every(spec => spec.type === 'ImportSpecifier'));
        if (toBeMerged.length > 1) {
        // merge statements
        // fixme: if specifiers are not named, these can not be merged
        // fixme: properly handle default export
          const mergedSpecifiers = arr.uniqBy(
            toBeMerged.map(stmt => stmt.specifiers).flat(),
            (spec1, spec2) =>
              spec1.type === 'ImportSpecifier' &&
            spec2.type === 'ImportSpecifier' &&
            spec1.imported.name === spec2.imported.name &&
            spec1.local.name === spec2.local.name
          );
          toBeMerged[0].specifiers = mergedSpecifiers;
          toBeReplaced.push(...toBeMerged.slice(1).map(stmt => {
            stmt.body = [];
            stmt.type = 'Program';
            return stmt;
          }));
        }
      }
    }

    instrumented.body = [
      ...ast.parse(recorderString).body,
      ...ast.parse(this.isResurrectionBuild ? moduleHash + moduleExports : '').body,
      ...ast.parse(classRuntimeImport).body,
      ...instrumented.body,
      ...ast.parse(defaultExport).body
    ];

    return instrumented;
  }

  babel_captureScope (path, id, hashCode, instrumentClasses) {
    let classRuntimeImport = '';
    const recorderName = '__varRecorder__';

    const exports = [];
    const self = this;

    const scope = { resolvedRefMap: new Map(), decls: [] };

    Object.values(path.scope.bindings).map(binding => {
      let decl = binding.path.node;
      if (decl.type === 'ImportSpecifier' || decl.type === 'ImportDefaultSpecifier') decl = binding.path.parent;
      scope.decls.push([decl, binding.identifier]); // this data format is just weird af?
      binding.referencePaths.forEach(ref => {
        scope.resolvedRefMap.set(ref.node, { decl, declId: binding.identifier, ref });
      });
    });
    
    path.traverse({
      ExportDeclaration (path) {
        for (let exp of ast.query.handleExportStmt(path.node, scope)) {
          if (exp.local && exp.exported !== 'default' && exp.exported !== exp.local) {
            // retrieve all the exports of the module
            exports.push(JSON.stringify('__rename__' + exp.local + '->' + exp.exported));
            continue;
          }
          if (exp.exported === '*') {
            // retrieve all the exports of the module
            exports.push(JSON.stringify('__reexport__' + self.normalizedId(self.resolveId(exp.fromModule, id))));
            continue;
          }
          if (exp.exported === 'default' && exp.local) {
            exports.push(JSON.stringify('__default__' + exp.local)); // in order to capture this
          }
          exports.push(JSON.stringify(exp.exported));
        }
      }
    })
    
    const normalizedId = this.normalizedId(id);
    const localLivelyVar = Object.keys(path.scope.references).includes('lively');
    const recorderString = this.captureModuleScope
      ? `${localLivelyVar ? GLOBAL_FETCH : ''} const ${recorderName} = (${localLivelyVar ? 'G.' : ''}lively.FreezerRuntime || ${localLivelyVar ? 'G.' : ''}lively.frozenModules).recorderFor(${JSON.stringify(normalizedId)}, __contextModule__);\n`
      : '';
    const moduleHash = `${recorderName}.__module_hash__ = ${hashCode};\n`;
    const moduleExports = `${recorderName}.__module_exports__ = ${recorderName}.__module_exports__ || [${exports.join(',')}];\n`;
    const captureObj = t.Identifier(recorderName);
    const opts = this.getTransformOptions(this.resolver.resolveModuleId(id), path);
    const currentModuleAccessor = opts.classToFunction.currentModuleAccessor;

    if (instrumentClasses) {
      classRuntimeImport = `import { initializeClass as initializeES6ClassForLively } from "${this.isResurrectionBuild ? 'livelyClassesRuntime.js' : 'lively.classes/runtime.js'}";\n`;
    } else {
      opts.classToFunction = false;
    }

    if (this.isComponentModule(id)) {
      babel_ensureComponentDescriptors(path, normalizedId, { recorderName });
    }

    let defaultExport = '';
    if (this.captureModuleScope) {
      babel_replaceExportedVarDeclarations(path, normalizedId, { recorderName });
      if (this.isResurrectionBuild) {
        babel_replaceImportedNamespaces(path, id, this, opts);
        babel_replaceExportedNamespaces(path, id, this, opts);
      }
      path.scope.crawl();
      Object.assign(scope, getScopeFromPath(path));
      babel_rewriteToCaptureTopLevelVariables(path, {
        ...opts,
        scope,
        captureObj,
        // declarationWrapper: t.MemberExpression(captureObj, t.StringLiteral(normalizedId + '__define__'), true),
        currentModuleAccessor
      });

      const imports = [];
      const toBeReplaced = [];

      path.traverse({
        ImportDeclaration (path) {
          arr.pushIfNotIncluded(imports, path);
        },
        ExportDefaultDeclaration (path) {
          let exp;
          switch (path.get('declaration').type) {
            case 'Literal':
              exp = path.get('declaration.raw').node;
              break;
            case 'Identifier':
              exp = path.get('declaration.name').node;
              break;
            case 'ClassDeclaration':
            case 'FunctionDeclaration':
              exp = path.get('declaration.id.name').node;
              break;
          }
          if (exp) defaultExport = `${captureObj.name}.default = ${exp};\n`;
        }
      });

      for (const stmts of Object.values(arr.groupBy(imports, imp => imp.node.source.value))) {
        const toBeMerged = stmts.filter(stmt => stmt.get('specifiers').every(spec => spec.type === 'ImportSpecifier'));
        if (toBeMerged.length > 1) {
        // merge statements
        // fixme: if specifiers are not named, these can not be merged
        // fixme: properly handle default export
          const mergedSpecifiers = arr.uniqBy(
            toBeMerged.map(stmt => stmt.node.specifiers).flat(),
            (spec1, spec2) =>
              spec1.type === 'ImportSpecifier' &&
            spec2.type === 'ImportSpecifier' &&
            spec1.imported.name === spec2.imported.name &&
            spec1.local.name === spec2.local.name
          );
          toBeMerged[0].set('specifiers', mergedSpecifiers);
          toBeMerged.slice(1).map(stmt => {
            stmt.remove();
          });
        }
      }
    }
    
    path.unshiftContainer('body', [
      ...babel.parse(recorderString).program.body,
      ...babel.parse(this.isResurrectionBuild ? moduleHash + moduleExports : '').program.body,
      ...babel.parse(classRuntimeImport).program.body
    ]);

    path.pushContainer('body', babel.parse(defaultExport).program.body);
  }

  /**
   * Automatically generates a variable name from a module id.
   * This variable name can be used for storing the module scope
   * in the bundle source code.
   * @returns { string } The variable name.
   */
  deriveVarName (moduleId) { return string.camelize(arr.last(moduleId.replace(/\\/g, '/').split('/')).replace(/\.js|\.min/g, '').split('.').join('')); }

  /**
   * Generates the source code of a module that should be loaded as a global module.
   * Global modules are populating the global name space after they are executed.
   * This requires us to capture the sideeffects on the global scope in order to extract
   * the exports for the module scope.
   * @param { string } moduleId - The id of the module.
   */
  async wrapStandalone (moduleId) {
    moduleId = this.resolver.resolveModuleId(moduleId, undefined, this.getResolutionContext());
    const source = await resource(moduleId).read();
    const globalVarName = this.deriveVarName(moduleId);
    let code;
    if (this.resolver.detectFormat(moduleId) === 'global') {
      code = `var ${globalVarName} = (function() {
         var fetchGlobals = prepareGlobal(${JSON.stringify(moduleId)});
         ${source};
         return fetchGlobals();
      })();\n`;
    } else {
      code = `
      var ${globalVarName};
        (function(module /* exports, require */) {
         // optional parameters
         var exports = arguments.length > 0 && arguments[1] !== undefined ? arguments[1] : {};
         var require = arguments.length > 1 && arguments[2] !== undefined ? arguments[2] : function () {};
  
         // try to simulate node.js context
         var exec = function(exports, require) {
            ${source} 
         };
         exec(exports, require);
         if (typeof module.exports !== 'function' && Object.keys(module.exports).length === 0) Object.assign(module.exports, exports);
         if (typeof module.exports !== 'function' && Object.keys(module.exports).length === 0) {
            exec(); // try to run as global
         }
         ${globalVarName} = module.exports;
       })({exports: {}});\n`;
    }
    return { code, global: globalVarName };
  }

  async generateGlobals (systemJsEnabled = this.hasDynamicImports) {
    let code = await this.getRuntimeCode();
    let importMap = false;
    const globals = {};

    if (!systemJsEnabled) {
      code += `${this.asBrowserModule ? 'var fs = {};' : 'var fs = require("fs");'} var _missingExportShim = () => {}, show, System, require, timing, lively, Namespace, localStorage;`;
    }

    // this is no longer an issue due to removal of all non ESM modules from our system. Can be removed? Not entirely....
    for (const modId in this.globalModules) {
      const { code: newCode, global: newGlobal } = await this.wrapStandalone(modId);
      code += newCode;
      globals[modId] = newGlobal;
    }

    if (systemJsEnabled) {
      // we can use the stripped down https://raw.githubusercontent.com/systemjs/systemjs/master/dist/s.js
      // however that does not allow us to transition to the dynamic lively.modules system
      // so we can only utilize s.js in case we do not want to resurrect
      if (this.needsOldSystem) {
        code += await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/src/util/system.0.21.js'))).read();
      } else {
        code += await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/src/util/system.6.js'))).read();
      }
      // stub the globals
      code += `(${instrumentStaticSystemJS.toString()})(System);\n`;

      if (this.needsOldSystem) { // for the time being and where we are still tied to old SystemJS
        for (const id of this.excludedModules.concat(this.asBrowserModule ? ['fs', 'events'] : [])) {
          code += `System.set(${JSON.stringify(id)}, System.newModule({ default: {} }));\n`;
        }
      } else {
        // generate a import map
        importMap = '<script type="systemjs-importmap">\n{\n"imports": {\n';
        importMap += this.excludedModules
          .concat(this.asBrowserModule ? ['fs', 'events'] : [])
          .map(id => `${JSON.stringify(id)}: "./@empty.js"`).join(',\n');
        importMap += '\n  }\n}\n</script>';
      }
    } else {
      for (const id of this.excludedModules) {
        const varName = globals[id] = this.deriveVarName(id);
        code += `var ${varName} = {};\n`;
      }
    }

    return {
      code, globals, importMap
    };
  }

  async getRuntimeCode () {
    const includePolyfills = this.includePolyfills && this.asBrowserModule;
    let runtimeCode = await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/src/util/runtime.js'))).read();
    const regeneratorSource = await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/src/util/regenerator-runtime.js'))).read();
    const polyfills = includePolyfills ? await resource(this.resolver.ensureFileFormat(this.resolver.normalizeFileName('lively.freezer/deps/fetch.umd.js'))).read() : '';
    runtimeCode = `(${runtimeCode.slice(0, -1).replace('export ', '')})();\n`;
    if (!this.hasDynamicImports) {
      // If there are no dynamic imports, we compile without systemjs and
      // can stub it with our FreezerRuntime
      runtimeCode += SYSTEMJS_STUB;
    }
    if (this.isResurrectionBuild) {
      runtimeCode += 'lively.isResurrectionBuild = true;';
    }
    runtimeCode += regeneratorSource;
    runtimeCode += polyfills;
    return es5Transpilation(runtimeCode);
  }

  generateAssetPreloads () {
    return arr.compact(arr.uniq(this.customFontFiles.map(fontFile => {
      return `<link rel="preload" href="${joinPath('./assets', `${fontFile.name()}`)}" as="font">`;
    }))).join('\n');
  }

  async generateIndexHtml (importMap, modules) {
    return await generateLoadHtml({
      ...this.autoRun || {},
      head: (this.autoRun?.head || '') + this.generateAssetPreloads()
    }, importMap, this.resolver, modules, this.isResurrectionBuild);
  }

  async generateIndexHtmlForEntry (importMap, modules, entryFileName) {
    return await generateLoadHtmlForEntry({
      ...this.autoRun || {},
      head: (this.autoRun?.head || '') + this.generateAssetPreloads()
    }, importMap, this.resolver, modules, this.isResurrectionBuild, entryFileName);
  }

  async generateBundle (plugin, bundle, depsCode, importMap, opts) {
    const modules = Object.values(bundle);
    if (this.minify && opts.format !== 'esm' && !this.sourceMap) {
      this.resolver.setStatus({ status: 'Minifying chunks...' });

      if (this.useTerser || this.resolver.isBrowserResolver) {
        // Browser builds reuse the Node host for minification and compression.
        await Promise.all(modules.map(async (chunk, i) => {
          try {
            const { min: minifiedCode } = await compileOnServer(chunk.code, this.resolver, this.useTerser);
            chunk.code = minifiedCode.replace("'use strict';", '');
          } catch (err) {
            console.warn(`\x1b[33m       [!] Minification failed for chunk ${i}: ${err.message}\x1b[0m`);
          }
        }));
      } else {
        // In-process SWC minification — no subprocess, no temp files.
        // Use new Function() to hide from static import analysis (same pattern as ensureSwcTransform)
        const dynamicImport = new Function('specifier', 'return import(specifier)');
        const { swcMinify } = await dynamicImport('./bundler-swc.js');
        await Promise.all(modules.map(async (chunk, i) => {
          try {
            const { code: minified } = await swcMinify(chunk.code);
            chunk.code = minified.replace("'use strict';", '');
          } catch (err) {
            console.warn(`\x1b[33m       [!] Minification failed for chunk ${i}: ${err.message}\x1b[0m`);
          }
        }));
      }
    }

    if (this.isResurrectionBuild) {
      plugin.emitFile({
        type: 'asset',
        fileName: 'livelyClassesRuntime.js',
        source: await this.resolver.load(this.resolver.normalizeFileName('lively.classes/build/runtime.js'))
      });
    }

    if (this.compress) {
      // Parallelize compression - gzip and brotli for all chunks
      await Promise.all(modules.flatMap(chunk => [
        gzip(chunk.code).then(source => plugin.emitFile({
          type: 'asset',
          fileName: chunk.fileName + '.gz',
          source
        })),
        brotli(chunk.code).then(source => plugin.emitFile({
          type: 'asset',
          fileName: chunk.fileName + '.br',
          source
        }))
      ]));
    }

    const morphicUrl = this.resolver.ensureFileFormat(this.resolver.decanonicalizeFileName('lively.morphic').replace('index.js', ''));
    if (this.includeLivelyAssets) {
      const fontBundleDir = resource(config.css.fontBundle).parent();
      const fontFiles = await fontBundleDir.dirList();

      // Parallelize font file loading
      const fontPromises = fontFiles.map(async (file) => {
        file.beBinary();
        let source = await file.read();
        if (source instanceof ArrayBuffer) source = new Uint8Array(source);
        return {
          type: 'asset',
          fileName: joinPath(fontBundleDir.url.replace(morphicUrl, ''), file.name()),
          source
        };
      });

      const assetDir = resource(config.css.fontBundle).parent().parent();
      const morphicCSS = assetDir.join('morphic.css');
      morphicCSS.beBinary();

      // Load morphic.css in parallel with fonts
      const morphicCSSPromise = morphicCSS.read().then(source => {
        if (source instanceof ArrayBuffer) source = new Uint8Array(source);
        return {
          type: 'asset',
          fileName: joinPath(assetDir.url.replace(morphicUrl, ''), 'morphic.css'),
          source
        };
      });

      // Wait for all assets to load and emit them
      const allAssets = await Promise.all([...fontPromises, morphicCSSPromise]);
      allAssets.forEach(asset => plugin.emitFile(asset));
    }

    let bundledProjectCSS = '';
    let bundledProjectFontCSS = '';
    // In contrast to `assets`, we cannot tell which CSS and font files are actually used. We need to collect them for the project to be bundled and all its dependencies.

    // Process all projects in parallel
    const projectPromises = Array.from(this.projectsInBundle.values()).map(async (projectURL) => {
      const projectDir = resource(projectURL);
      const indexCSSFile = projectDir.join('index.css');
      const fontCSSFile = projectDir.join('fonts.css');

      // Load both CSS files in parallel
      const [indexCSSContents, fontCSSContents] = await Promise.all([
        indexCSSFile.read(),
        fontCSSFile.read().then(content => content.replaceAll(/\.\/assets\//g, './'))
      ]);

      const assetDir = projectDir.join('assets');
      let fontAssets = [];

      // Check if asset directory exists and load font files
      if (await assetDir.exists()) {
        const fontFiles = (await assetDir.dirList()).filter(f => f.url.includes('woff2'));

        // Parallelize font file reading
        fontAssets = await Promise.all(fontFiles.map(async (file) => {
          file.beBinary();
          let source = await file.read();
          if (source instanceof ArrayBuffer) source = new Uint8Array(source);
          return {
            file,
            asset: {
              type: 'asset',
              fileName: joinPath('assets', file.name()),
              source
            }
          };
        }));
      }

      return { indexCSSContents, fontCSSContents, fontAssets };
    });

    const projectResults = await Promise.all(projectPromises);

    // Concatenate CSS in order and emit font assets
    for (const { indexCSSContents, fontCSSContents, fontAssets } of projectResults) {
      bundledProjectCSS = indexCSSContents + '\n' + bundledProjectCSS;
      bundledProjectFontCSS = fontCSSContents + '\n' + bundledProjectFontCSS;

      fontAssets.forEach(({ file, asset }) => {
        this.customFontFiles.push(file);
        plugin.emitFile(asset);
      });
    }

    const bundledCSS = bundledProjectFontCSS + '\n' + bundledProjectCSS;
    plugin.emitFile({
      type: 'asset',
      fileName: joinPath('assets', 'bundle.css'),
      source: bundledCSS
    });

    // Parallelize project asset loading
    const assetPromises = this.projectAssets.map(async (asset) => {
      const file = resource(this.projectsInBundle.get(asset.project)).join('assets').join(`${asset.oldName}`);
      if (file.isDirectory()) return null;
      file.beBinary();
      let source = await file.read();
      if (source instanceof ArrayBuffer) source = new Uint8Array(source);
      return {
        type: 'asset',
        fileName: joinPath('assets', `${asset.newName}`),
        source
      };
    });

    const loadedAssets = await Promise.all(assetPromises);
    loadedAssets.forEach(asset => {
      if (asset) plugin.emitFile(asset);
    });
    // add the blank import file to make systemjs happy
    plugin.emitFile({
      type: 'asset',
      fileName: '@empty.js',
      source: ''
    });

    if (this.autoRun) {
      depsCode += `lively.FreezerRuntime.availableFonts = ${JSON.stringify(await this.resolver.availableFonts(bundledProjectFontCSS))}`;
      plugin.emitFile({
        type: 'asset',
        fileName: 'deps.js',
        source: depsCode
      });

      // For multi-entry builds, generate an index.html for each entry point
      const entryModules = modules.filter(m => m.isEntry);
      if (entryModules.length > 1) {
        // Generate separate HTML for each entry point
        for (const entryModule of entryModules) {
          plugin.emitFile({
            type: 'asset',
            fileName: `index-${entryModule.name}.html`,
            source: await this.generateIndexHtmlForEntry(importMap, modules, entryModule.fileName)
          });
        }
        // Also generate a default index.html pointing to the first entry
        plugin.emitFile({
          type: 'asset',
          fileName: 'index.html',
          source: await this.generateIndexHtmlForEntry(importMap, modules, entryModules[0].fileName)
        });
      } else {
        // Single entry point - original behavior
        plugin.emitFile({
          type: 'asset',
          fileName: 'index.html',
          source: await this.generateIndexHtml(importMap, modules)
        });
      }
    }

    this.resolver.finish();
  }
}
