import { arr, obj, graph, string } from 'lively.lang';
import { parse, parseFunction, parseMethod, escodegen, fuzzyParse, query, walk } from 'lively.ast';
import { computeRequireMap } from './dependencies.js';
import { moduleSourceChange } from './change.js';
import { scheduleModuleExportsChange, runScheduledExportChanges, updateModuleExport } from './import-export.js';
import { Package } from './packages/package.js';
import { isURL } from './url-helpers.js';
import { emit, subscribe } from 'lively.notifications';
import { defaultClassToFunctionConverterName } from 'lively.vm';
import { runtime as classRuntime } from 'lively.classes';
import { privateKeyName, bindsClassNameInBody } from 'lively.classes/class-to-function-transform.js';
import { ImportInjector, GlobalInjector, ImportRemover } from './import-modification.js';
import { _require, _resolve } from './nodejs.js';
import { classHolder } from './cycle-breaker.js';
import { regExpEscape } from 'lively.lang/string.js';
import { searchInSource } from './search.js';
import { declaringClassCell, defineBindingCell, defineLexicalCaptures } from './runtime-closure.js';

// Used by the recorder Proxy to detect native browser functions that need
// to be bound to the global object when stored in local variable slots.
const nativeCodeRe = /\[native code\]/;

export const detectModuleFormat = (function () {
  const esmFormatCommentRegExp = /['"]format (esm|es6)['"];/;
  const cjsFormatCommentRegExp = /['"]format cjs['"];/;
  // Stolen from SystemJS
  const esmRegEx = /(^\s*|[}\);\n]\s*)(import\s*(['"]|(\*\s*as\s+)?[^"'\(\)\n;]+\s+from\s*['"]|\{)|export\s*\*\s*(?:as\s+(?:[^"'\(\)\n;]+|["'][^"'\n]+["'])\s+)?from\s*["']|export\s*(\{|default|function|class|var|const|let|async\s+function))/;

  return (source, metadata) => {
    if (metadata && metadata.format) {
      if (metadata.format === 'es6') metadata.forma === 'esm';
      return metadata.format;
    }

    if (esmFormatCommentRegExp.test(source.slice(0, 5000)) ||
     !cjsFormatCommentRegExp.test(source.slice(0, 5000)) && esmRegEx.test(source)) { return 'esm'; }

    if (cjsFormatCommentRegExp.test(source.slice(0, 5000))) { return 'cjs'; }

    return 'global';
  };
})();

export default function module (System, moduleName, parent) {
  const sysEnv = System.get('@lively-env');
  const id = System.decanonicalize(moduleName, parent);
  return sysEnv.loadedModules[id] || (sysEnv.loadedModules[id] = new ModuleInterface(System, id)); // eslint-disable-line no-use-before-define
}

classHolder.module = module;

export function isModuleLoaded (System, name, isNormalized = false) {
  const sysEnv = System.get('@lively-env');
  const id = isNormalized ? name : System.normalizeSync(name);
  return id in sysEnv.loadedModules;
}

function getImportersOfModule (System, rec) {
  return Object.values(System.loads)
    .filter(r => !r.key.endsWith('.json'))
    .map(r => Object.values(r.depMap).find(url => url === rec.key) && ModuleInterface.sanitizeRecord(r, System))
    .filter(Boolean);
}

export async function doesModuleExist (System, name, isNormalized = false) {
  const id = isNormalized ? name : System.normalizeSync(name);
  if (isModuleLoaded(System, id, true)) return true;
  const p = Package.forModuleId(System, id);
  return !p || p.name === 'no group'/* FIXME */
    ? System.resource(id).exists()
    : await p.hasResource(id);
}

export async function updateBundledModules (system, modulesToUpdate) {
  const R = lively.FreezerRuntime || lively.frozenModules;
  const { oldSystem: S, registry } = R;
  for (let m of modulesToUpdate) {
    let mod = S['__lively.modules__loadedModules'][m];
    if (!mod) {
      S.delete(m);
      system.SUPPRESS_DEFINE_ERRORS = true;
      await S.import(m);
      mod = S['__lively.modules__loadedModules'][m] || module(S, m);
    }
    await mod.reload();
    system.SUPPRESS_DEFINE_ERRORS = false;
    // `mod` replaces the interface of the reload's evaluation (see explicitDebugging).
    const evaluated = S['__lively.modules__loadedModules'][m];
    if (evaluated && evaluated !== mod) evaluated._replaced = true;
    mod._replaced = false;
    S['__lively.modules__loadedModules'][m] = mod; // ensure module stays here even when the source and initialization are skipped.
  }
  // finally update the frozen records that require update
  for (let m in registry) {
    if (registry[m].updateRecord) {
      const realignedId = m.startsWith('esm://') ? m : string.joinPath(system.baseURL, m);
      const mod = module(system, realignedId);
      if (!mod._frozenModule) continue;
      system.set(realignedId, system.newModule(R.exportsOf(m)));
      mod._recorder = registry[m].recorder;
    }
  }
}

const globalProps = { initialized: false, descriptors: {} };

/** The property of a class method with the key node `key`; a private name `#m` is lowered to `_m`. */
function methodKey (key) {
  return privateKeyName(key) ?? key.name ?? key.value;
}

/** The child nodes of the syntax node `node`. */
function childNodes (node) {
  return Object.values(node).flatMap(value => Array.isArray(value) ? value : [value]).filter(child => typeof child?.type === 'string');
}

/** The class expression or declaration in `ast` that no other class of `ast` contains. */
function outermostClass (ast) {
  const nodes = [ast];
  for (const node of nodes) {
    if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') return node;
    nodes.push(...childNodes(node));
  }
}

// Nodes with variables of their own: functions and methods, blocks, loops, catch clauses, switches and class bodies.
const localScopeType = /Function|Method|Block|^For|^Catch|^Switch|^ClassBody$/;

/** Whether the node at `start`…`end` of `ast` lies in a node with variables of its own, see localScopeType. */
function inLocalScope (ast, start, end) {
  for (let node = ast; node;) {
    node = childNodes(node).find(child => child.start <= start && end <= child.end && (child.start !== start || child.end !== end));
    if (node && localScopeType.test(node.type)) return true;
  }
  return false;
}

// The syntax test of the debugger, loaded with it by ensureModuleDebugger.
let unsupportedDebuggerSyntax;

/**
 * The first construct of the method function `node`, parsed from its module source, that the debugger cannot run,
 * or undefined. The class system lowers `super` and private names, which the debugger then runs.
 */
function unsupportedMethodSyntax (node) {
  if (!unsupportedDebuggerSyntax) return undefined;
  const lowered = structuredClone(node);
  for (const nodes = [lowered]; nodes.length;) {
    const child = nodes.pop();
    if (child.type === 'Super') child.type = 'ThisExpression';
    if (child.type === 'PrivateIdentifier') child.type = 'Identifier';
    nodes.push(...childNodes(child));
  }
  return unsupportedDebuggerSyntax(lowered);
}

// Classes whose methods a module recorded for debugging where the class is defined, mapped to the evaluation id of
// that definition.
const debugRecordedDefinitions = new WeakMap();

// The class plans of interfaces that a reload replaced (see debugClassPlans), per recorder of their evaluation.
const detachedDebugClassPlans = new WeakMap();

// The exports that a module source declares, per top-level scope of the source (see sourceExports).
const exportsOfScopes = new WeakMap();

// The functions that the top-level declarations of a module source define, per top-level scope of the source.
const functionsOfScopes = new WeakMap();
const isFunctionExpression = node => node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
const managedPropertyAccessorSym = Symbol.for('lively-managed-property-accessor');
const managedPropertyOriginalSym = Symbol.for('lively-managed-property-original');
const nestedScopeNodeTypes = new Set([
  'FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration',
  'ClassExpression', 'ClassDeclaration', 'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod'
]);

function ownReturnStatements (node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'ReturnStatement') { out.push(node); return out; }
  if (nestedScopeNodeTypes.has(node.type)) return out;
  for (const child of childNodes(node)) ownReturnStatements(child, out);
  return out;
}

/**
 * Inspect `fnNode` for class/lexical references needed to record a managed-property accessor on toggle:
 * whether it uses `super`, references `className`, or (for an arrow) captures lexical `this`/`arguments`.
 */
function inspectManagedAccessor (fnNode, className) {
  let usesSuper = false, usesClassName = false, lexicalFlags = 0, usesArguments = false;
  const isArrow = fnNode.type === 'ArrowFunctionExpression';
  const walkAll = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Super') usesSuper = true;
    if (className && node.type === 'Identifier' && node.name === className) usesClassName = true;
    for (const child of childNodes(node)) {
      if (child.type === 'ClassExpression' || child.type === 'ClassDeclaration') continue;
      walkAll(child);
    }
  };
  walkAll(fnNode);
  if (isArrow) {
    const walkArrow = (node, parent) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'ThisExpression' || node.type === 'Super') lexicalFlags |= 1;
      if (node.type === 'Identifier' && node.name === 'arguments' &&
          !(parent?.type === 'MemberExpression' && !parent.computed && parent.property === node) &&
          !(parent?.type === 'Property' && !parent.computed && parent.key === node)) {
        usesArguments = true;
      }
      for (const child of childNodes(node)) {
        if (nestedScopeNodeTypes.has(child.type) && child.type !== 'ArrowFunctionExpression') continue;
        walkArrow(child, node);
      }
    };
    for (const child of childNodes(fnNode)) walkArrow(child, fnNode);
  }
  return { usesSuper, usesClassName, lexicalFlags, usesArguments };
}

/**
 * Map `propKey:get` / `propKey:set` to the inline accessor metadata inside a class's `static get properties ()`,
 * when that getter has a single return statement returning an object literal.
 */
function managedPropertyAccessorsOf (propsMethod, className) {
  const accessors = new Map();
  if (!propsMethod) return accessors;
  const isAcorn = propsMethod.type === 'MethodDefinition';
  const fn = isAcorn ? propsMethod.value : propsMethod;
  const body = fn?.body?.body;
  if (!Array.isArray(body)) return accessors;
  const returns = [];
  for (const stmt of body) ownReturnStatements(stmt, returns);
  if (returns.length !== 1 || returns[0].argument?.type !== 'ObjectExpression') return accessors;
  const singleReturn = body.length === 1 && body[0] === returns[0];
  let propsScope;
  if (!singleReturn && isAcorn) {
    try { propsScope = query.resolveReferences(query.scopes(fn)); } catch (error) { propsScope = null; }
  }
  const capturesLocal = fnNode => {
    if (singleReturn) return false;
    if (!propsScope) return true;
    for (const [ref, { decl }] of propsScope.resolvedRefMap) {
      if (ref.start < fnNode.start || ref.end > fnNode.end || !decl) continue;
      if (decl.start >= fn.start && decl.end <= fn.end &&
          !(decl.start >= fnNode.start && decl.end <= fnNode.end)) return true;
    }
    return false;
  };
  for (const prop of returns[0].argument.properties) {
    if (prop.computed || (prop.type !== 'Property' && prop.type !== 'ObjectProperty')) continue;
    if (prop.type === 'Property' && prop.kind !== 'init') continue;
    if (prop.value?.type !== 'ObjectExpression') continue;
    const propKey = prop.key.name ?? String(prop.key.value);
    for (const acc of prop.value.properties) {
      if (acc.computed) continue;
      let accKey, isMethod, start, end, fnNode;
      if (acc.type === 'Property' && acc.kind === 'init' && isFunctionExpression(acc.value)) {
        accKey = acc.key.name ?? String(acc.key.value);
        isMethod = !!acc.method;
        start = isMethod ? acc.start : acc.value.start;
        end = isMethod ? acc.end : acc.value.end;
        fnNode = acc.value;
      } else if (acc.type === 'ObjectMethod' && acc.kind === 'method') {
        accKey = acc.key.name ?? String(acc.key.value);
        isMethod = true;
        start = acc.start;
        end = acc.end;
        fnNode = acc;
      } else if (acc.type === 'ObjectProperty' && isFunctionExpression(acc.value)) {
        accKey = acc.key.name ?? String(acc.key.value);
        isMethod = false;
        start = acc.value.start;
        end = acc.value.end;
        fnNode = acc.value;
      } else continue;
      if (accKey !== 'get' && accKey !== 'set') continue;
      accessors.set(propKey + ':' + accKey, {
        propKey,
        kind: accKey,
        isMethod,
        isAcorn,
        start,
        end,
        unsupported: isAcorn ? unsupportedMethodSyntax(fnNode) : undefined,
        capturesLocal: capturesLocal(fnNode),
        ...inspectManagedAccessor(fnNode, className)
      });
    }
  }
  return accessors;
}
/**
 * The functions that the top-level declarations of the module source of `scope` (see sourceExports) write:
 * `functions` maps each variable declared with an arrow function or a function expression to that node, or to null
 * when the variable is declared more than once or assigned elsewhere in the source, and each function declaration
 * to null; `methods` maps each variable declared with an object literal to the `[key, kind]` of its methods,
 * accessors and function-valued properties with written keys.
 */
function topLevelFunctions (scope) {
  if (functionsOfScopes.has(scope)) return functionsOfScopes.get(scope);
  const functions = new Map(), methods = new Map(), assigned = new Set();
  const assign = target => { for (const { name } of query.helpers.declIds([target])) assigned.add(name); };
  try {
    walk.full(scope.node, node => {
      if (node.type === 'AssignmentExpression') assign(node.left);
      else if (node.type === 'UpdateExpression') assign(node.argument);
      else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left.type !== 'VariableDeclaration') assign(node.left);
    });
  } catch (error) { assigned.add(undefined); }
  const declare = (name, node) => functions.set(name, functions.has(name) || assigned.has(name) || assigned.has(undefined) ? null : node);
  for (const statement of scope.node.body) {
    const declaration = statement.type.startsWith('Export') && statement.declaration || statement;
    if (declaration.type === 'FunctionDeclaration' && declaration.id) declare(declaration.id.name, null);
    if (declaration.type !== 'VariableDeclaration') continue;
    for (const { id, init } of declaration.declarations) {
      if (id.type !== 'Identifier') continue;
      if (isFunctionExpression(init)) declare(id.name, init);
      else if (init?.type === 'ObjectExpression') {
        methods.set(id.name, init.properties.filter(property => property.type === 'Property' && !property.computed &&
          (property.kind !== 'init' || isFunctionExpression(property.value))).map(({ key, kind }) => [key.name ?? String(key.value), kind]));
      }
    }
  }
  const result = { functions, methods };
  functionsOfScopes.set(scope, result);
  return result;
}

const resolvedCompilerReferences = new Map();
/**
 * The compiled function `source` of `module`, in which the references to the variables of the compiled module code
 * that hold its recorder and its source reach them through the module in the recorder, as in the definitions that
 * assign module variables: the debugger resolves the recorder only as the object of a named member, such as
 * `__lvVarRecorder.x`. The recorder is the module's evaluation recorder (see evaluationRecorder). The source, the
 * module's evaluated source (see evaluatedSource), is read as the `moduleSource`
 * of the location of a definition; the closures that the compiled code records name it for the debugger, which reads
 * these records.
 */
function compilerReferencesResolved (source, { recorderName, sourceAccessorName }) {
  const names = [regExpEscape(recorderName) + '(?!\\s*\\.)', ...sourceAccessorName ? ['moduleSource:\\s*' + regExpEscape(sourceAccessorName)] : []];
  if (!new RegExp(names.join('|')).test(source)) return source;
  const key = recorderName + ' ' + sourceAccessorName + ' ' + source;
  if (resolvedCompilerReferences.has(key)) return resolvedCompilerReferences.get(key);
  const identifier = name => ({ type: 'Identifier', name });
  const member = (object, property) => ({ type: 'MemberExpression', computed: false, object, property: identifier(property) });
  const module = () => member(identifier(recorderName), '__currentLivelyModule');
  const call = name => ({ type: 'CallExpression', callee: member(module(), name), arguments: [] });
  const named = (node, key) => !node.computed && (node.type === 'MemberExpression' || key === 'key');
  let ast;
  try { ast = parseFunction(source); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    ast = parseMethod(source).value;
  }
  for (const nodes = [ast]; nodes.length;) {
    const node = nodes.pop();
    for (const [key, value] of Object.entries(node)) {
      const children = Array.isArray(value) ? value : [value];
      children.forEach((child, i) => {
        if (child?.type !== 'Identifier' || named(node, key)) return;
        const resolved = child.name === recorderName ? call('evaluationRecorder')
          : child.name === sourceAccessorName && node.type === 'Property' && node.key.name === 'moduleSource' ? call('evaluatedSource') : undefined;
        if (!resolved) return;
        if (Array.isArray(value)) value[i] = resolved; else node[key] = resolved;
      });
    }
    nodes.push(...childNodes(node));
  }
  const resolved = escodegen.generate(ast);
  if (resolvedCompilerReferences.size > 256) resolvedCompilerReferences.delete(resolvedCompilerReferences.keys().next().value);
  resolvedCompilerReferences.set(key, resolved);
  return resolved;
}

// ModuleInterface is primarily used to provide an API that integrates the System
// loader state with lively.modules extensions.
// It does not hold any mutable state.
class ModuleInterface {
  constructor (System, id) {
    // We assume module ids to be a URL with a scheme

    if (!isURL(id) && !/^@/.test(id)) { throw new Error(`ModuleInterface constructor called with ${id} that does not seem to be a fully normalized module id.`); }
    this.System = System;
    this.id = id;

    // Under what variable name the recorder becomes available during module
    // execution and eval
    this.recorderName = '__lvVarRecorder';
    this.sourceAccessorName = '__lvOriginalCode';
    this._recorder = null;

    // cached values
    this._source = null;
    this._ast = null;
    this._scope = null;
    this._observersOfTopLevelState = [];

    this._evaluationsInProgress = 0;
    this._doitsInProgress = 0;
    // The evaluations of the module's source that run and that await at its top level (see evaluateOwnSource).
    this._ownEvaluationsRunning = 0;
    this._ownEvaluationsAwaiting = 0;
    // The source of the module's last evaluation of its source (see evaluatedSource).
    this._evaluatedSource = null;
    this._evalId = 1;

    this.createdAt = this.lastModifiedAt = new Date();

    subscribe('lively.modules/modulechanged', data => {
      if (data.module === this.id) this.reset();
    });
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // properties
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  // returns Promise<string>
  fullName () { return this.id; }
  shortName () { return this.package() ? `${this.package().name}/${this.pathInPackage()}` : this.fullName(); }
  get isModule () { return true; }

  source () {
    // returns Promise<string>

    // rk 2016-06-24:
    // We should consider using lively.resource here. Unfortunately
    // System.fetch (at least with the current systemjs release) will not work in
    // all cases b/c modules once loaded by the loaded get cached and System.fetch
    // returns "" in those cases
    //
    // cs 2016-08-06:
    // Changed implementation, so it uses System.resource to be consistent
    // with module loading

    if (this.id === '@empty') return Promise.resolve('');

    if (this._source) return Promise.resolve(this._source);

    return this.System.resource(this.id).read()
      .then(source => this._source = source);
  }

  setSource (source) {
    /* rms 3.1.17: There appear to be situations where the module system tries to
       set the source to the transformed form instead of the original ES6 format.
       I have not traced down the reason for this, but this check will prevent that
       a module's transformed source will be set to its original source by scanning
       the source string for the recorder and sourceAccessor variables.      */
    if (this.sourceAccessorName && this.recorderName &&
      source.includes('var ' + this.recorderName) && source.includes('var ' + this.sourceAccessorName)) { return; }
    if (this._source === source) return;
    this.reset();
    this._source = source;
  }

  async ast () {
    if (this._ast) return this._ast;
    return this._ast = parse(await this.source());
  }

  async scope () {
    if (this._scope) return this._scope;
    const ast = await this.ast();
    return this._scope = query.topLevelDeclsAndRefs(ast).scope;
  }

  async resolvedScope () {
    return this._scope = query.resolveReferences(await this.scope());
  }

  metadata () {
    const load = this.System.REGISTER_INTERNAL?.records ? this.System.REGISTER_INTERNAL.records[this.id] : null;
    return load ? load.metadata : null;
  }

  environment () {
    const pkg = this.System.get('@lively-env').packageRegistry?.findPackageHavingURL(this.id) || this.package();
    let root = pkg && pkg.url + '/';
    if (pkg && !this.id.startsWith(root)) {
      const manifest = this.System.decanonicalize(pkg.url + '/package.json', this.id);
      root = this.System.resource(manifest).parent().url;
    }
    const path = root && this.id.startsWith(root) ? this.id.slice(root.length) : this.id;
    let environments = pkg?.lively?.environments || ['client', 'server'];
    // Reuse package module metadata; the most specific matching pattern wins.
    const meta = { ...pkg?.meta, ...pkg?.lively?.meta };
    const patterns = Object.keys(meta).filter(pattern => meta[pattern]?.environments &&
      new RegExp('^' + regExpEscape(pattern).replace(/\\\*/g, '.*') + '$').test(path))
      .sort((a, b) => a.replace(/\*/g, '').length - b.replace(/\*/g, '').length);
    for (const pattern of patterns) environments = meta[pattern].environments;
    environments = this.System.CONFIG.meta[this.id]?.environments || environments;
    const env = this.System.get('@system-env');
    const current = env.node && !env.browser && !env.nw ? 'server' : 'client';
    const supported = environments.includes(current);
    return {
      current, environments, supported,
      reason: supported ? null : `${pkg ? pkg.name + '/' + path : this.id} is ${environments.join('/')} only; it cannot run in the ${current} environment.`
    };
  }

  assertEnvironment () {
    const { supported, reason } = this.environment();
    if (!supported) throw new Error(reason);
  }

  addMetadata (addedMeta) {
    const { System, id } = this;
    const oldMeta = this.metadata();
    const meta = oldMeta ? Object.assign(oldMeta, addedMeta) : addedMeta;
    System.config({ meta: { [id]: meta } });
    return System.meta[id];
  }

  format (source = this._source) {
    // assume esm by default
    const meta = this.metadata();
    if (meta && meta.load && meta.load.format) return meta.load.format;
    if (source) return detectModuleFormat(source);
    return this._frozenModule ? 'esm' : 'global';
  }

  setFormat (format) {
    const meta = this.metadata();
    if (meta && meta.load.format) delete meta.load.format;
    return this.addMetadata({ format });
  }

  reset () {
    this._source = null;
    this._ast = null;
    this._scope = null;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // loading
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  get () {
    // opts = {format, instrument}
    const { id, System } = this;
    return System.get(id);
  }

  async load (opts) {
    // opts = {format, instrument}
    const { id, System } = this;
    this.assertEnvironment();
    opts && this.addMetadata(opts);
    return System.get(id) || await System.import(id);
  }

  isLoaded () { return !!this.System.get(this.id); }

  /**
   * Detach the module's environment from this interface, which a new interface of the module then replaces (see
   * module): its recorder and observers, and the source of its last evaluation with what the debugger read from it
   * (see evaluatedSource, sourceScope, debugClassPlan and define). The interface is marked as replaced (see
   * explicitDebugging). The subscription of the interface to lively.modules/modulechanged keeps the replaced interface
   * reachable. The code of the replaced evaluation keeps using its recorder, which the interface refers to weakly (see
   * detachedEvaluationRecorder).
   */
  unloadEnv () {
    if (this._recorder) this._detachedRecorder = new WeakRef(this._recorder);
    this._recorder = null;
    this._replaced = true;
    this._observersOfTopLevelState = [];
    this._evaluatedSource = this._sourceScope = this._debugClassPlans = this._evaluatedFunctions = null;
    // FIXME this shouldn't be necessary anymore....
    delete this.System.get('@lively-env').loadedModules[this.id];
  }

  unloadDeps (opts) {
    opts = obj.merge({ forgetDeps: true, forgetEnv: true }, opts);
    this.dependents().forEach(ea => {
      this.System.delete(ea.id);
      if (this.System.loads) delete this.System.loads[ea.id];
      if (opts.forgetEnv) ea.unloadEnv();
    });
  }

  async unload (opts) {
    opts = { reset: true, forgetDeps: true, forgetEnv: true, ...opts };
    const { System, id } = this;
    if (opts.reset) this.reset();
    if (opts.forgetDeps) this.unloadDeps(opts);
    this.System.delete(id);
    if (System.loads) {
      delete System.loads[id];
    }
    if (System.meta) { delete System.meta[id]; }
    const pending = System.get('@lively-env')?.pendingExportChanges;
    if (pending) delete pending[id];
    if (opts.forgetEnv) { this.unloadEnv(); }

    const cache = System._livelyModulesTranslationCache;
    if (cache) await cache.deleteCachedData(id);

    emit('lively.modules/moduleunloaded', { module: this.id }, Date.now(), this.System);
  }

  async reload (opts) {
    opts = obj.merge({ reloadDeps: true, resetEnv: true }, opts);
    let toBeReloaded = [this];
    if (opts.reloadDeps) toBeReloaded = this.dependents().concat(toBeReloaded);
    await this.unload({ forgetDeps: opts.reloadDeps, forgetEnv: opts.resetEnv });
    for (const ea of toBeReloaded) Object.assign(module(ea.System, ea.id),
      obj.select(ea, ['_debuggingEnabled', '_retainRuntimeClosures', '_embedOriginalCode']));
    await Promise.all(toBeReloaded.map(ea => ea.id !== this.id && ea.load()));
    await this.load();
  }

  getFrozenRecord () {
    // if we are not in fastLoad then return null;
    return typeof lively !== 'undefined' && lively.wasFastLoaded && (lively.FreezerRuntime || lively.frozenModules)?.registry[this.shortName()];
  }

  async refreshFrozenRecord (frozenRecord) {
    const livelyRecord = this.System.get('@lively-env').moduleEnv(this.id).recorder;
    const moduleExports = arr.compact((await this.exports()).map(m => {
      if (m.local && m.exported !== 'default' && m.local !== m.exported) {
        return '__rename__' + m.local + '->' + m.exported;
      } else if (m.exported === 'default') {
        return '__default__' + m.local;
      } else {
        return m.exported;
      }
    }));
    const newEntries = obj.select(livelyRecord, moduleExports.map(exp => {
      if (exp.startsWith('__default__')) return exp.replace('__default__', '');
      if (exp.startsWith('__rename__')) return exp.replace(/->.*/, '').replace('__rename__', '');
      return exp;
    }));
    frozenRecord.recorder.__module_exports__ = moduleExports;
    // also inject the new values into the record in order to update the bundle
    Object.assign(frozenRecord.recorder, newEntries);
    (lively.FreezerRuntime || lively.frozenModules).exportsOf(this.shortName());
  }

  async revive (autoReload = true) {
    if (!this._frozenModule) return []; // no need to do
    // prepare the already existing recorder obejct to contain the required callbacks
    // then just perform a plain reload
    await this.reload({ reloadDeps: false }); // this removes the module from the system for some reason
    const S = (lively.FreezerRuntime || lively.frozenModules).oldSystem;
    S.skipInstantiation = true;
    const frozenRecord = this.getFrozenRecord();
    await this.refreshFrozenRecord(frozenRecord);
    frozenRecord.isRevived = true;
    frozenRecord.recorder.__revived__ = true;
    // trigger the reload of the bundle for the snippet this recorder is located in
    // after that trigger the importer setters and then also reload these modules as well (within the bundle)
    // this process needs to be repeated for every time this module is updated, not just upon revival.
    if (autoReload && frozenRecord) await updateBundledModules(this.System, [frozenRecord.contextModule]);
    this._frozenModule = false;
    return [frozenRecord.contextModule];
  }

  async copyTo (newId) {
    const moduleRecord = this.System.get(this.id);
    const state = obj.select(this, [
      '_observersOfTopLevelState',
      '_scope',
      '_ast',
      '_source',
      '_recorder',
      'sourceAccessorName',
      'recorderName'
    ]);
    await this.System.resource(newId).write(await this.source());
    const {
      System,
      _recorder,
      _source,
      _ast,
      _scope,
      _observersOfTopLevelState
    } = this;
    const newM = module(System, newId);
    if (state._recorder) { state._recorder[newM.varDefinitionCallbackName] = state._recorder[this.varDefinitionCallbackName]; }
    Object.assign(newM, state);
    System.set(newId, System.newModule(moduleRecord));
    return newM;
  }

  async renameTo (newId, opts = {}) {
    const { unload = true, removeFile = true } = opts;
    const newM = await this.copyTo(newId);

    if (unload) { await this.unload({ reset: true, forgetDeps: false, forgetEnv: true }); }

    if (removeFile) { await this.System.resource(this.id).remove(); }

    return newM;
  }

  whenLoaded (cb) {
    if (this.isLoaded()) {
      try { cb(this); } catch (e) { console.error(e); }
      return;
    }
    this.System.get('@lively-env').onLoadCallbacks.push(
      { moduleName: this.id, resolved: true, callback: cb });
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // change
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  changeSourceAction (changeFunc) {
    return Promise.resolve(this.source())
      .then(oldSource => changeFunc(oldSource))
      .then(newSource => this.changeSource(newSource));
  }

  changeSource (newSource, options) {
    options = { doSave: true, doEval: true, ...options };
    if (options.doEval) this.assertEnvironment();
    const { System, id } = this; const format = this.format(newSource); let result;
    this.reset();
    this.lastModifiedAt = new Date();
    this.System._livelyModulesTranslationCache?.deleteCachedData(this.id);
    return Promise.all([
      options.doSave && this.System.resource(id).write(newSource),
      options.doEval && moduleSourceChange(
        System, id, newSource, format, options)
        .then(_result => result = _result)
        .then(async () => {
          const frozenRecord = this.getFrozenRecord();
          if (frozenRecord) {
            await this.refreshFrozenRecord(frozenRecord);
            await updateBundledModules(this.System, [frozenRecord.contextModule]);
          }
        })
    ]).then(() => result);
  }

  addDependencyToModuleRecord (dependency, setter = function () {}) {
    // `dependency is another module, setter is the function that gets
    // triggered when a dependency's binding changes so that "this" module is updated
    const record = this.record();
    const dependencyRecord = dependency.record();

    if (record && dependencyRecord) {
      // 1. update the record so that when its dependencies change and cause a
      // re-execute, the correct code (new version) is run
      let depIndex; const hasDepenency = record.dependencies.some((ea, i) => {
        if (!ea) return; depIndex = i; return ea && ea.name === dependency.id;
      });

      if (!hasDepenency) {
        record.deps.push(dependencyRecord.key);
      } else if (dependencyRecord !== record.dependencies[depIndex] /* happens when a dep is reloaded */) {
        record.deps.splice(depIndex, 1, dependencyRecord.key);
      }

      // setters are for updating module bindings, the position of the record
      // in dependencies should be the same as the position of the setter for that
      // dependency...
      if (!hasDepenency || !record.setters[depIndex]) {
        record.setters[hasDepenency ? depIndex : record.dependencies.length - 1] = setter;
      }

      // 2. update records of dependencies, so that they know about this module as an importer
      let impIndex; const hasImporter = dependencyRecord.importers.some((imp, i) => {
        if (!imp) return; impIndex = i; return imp && imp.name === this.id;
      });

      if (!hasImporter) record.depMap[dependencyRecord.name] = dependencyRecord.key;
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // dependencies
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  dependents () {
    // which modules (module ids) are (in)directly import module with id
    // Let's say you have
    // module1: export var x = 23;
    // module2: import {x} from "module1.js"; export var y = x + 1;
    // module3: import {y} from "module2.js"; export var z = y + 1;
    // `dependents` gives you an answer what modules are "stale" when you
    // change module1 = module2 + module3
    return graph.hull(graph.invert(computeRequireMap(this.System)), this.id)
      .map(mid => module(this.System, mid));
  }

  requirements () {
    // which modules (module ids) are (in)directly required by module with id
    // Let's say you have
    // module1: export var x = 23;
    // module2: import {x} from "module1.js"; export var y = x + 1;
    // module3: import {y} from "module2.js"; export var z = y + 1;
    // `module("./module3").requirements()` will report ./module2 and ./module1
    return graph.hull(computeRequireMap(this.System), this.id)
      .map(mid => module(this.System, mid));
  }

  directRequirements () {
    const dependencies = (this.record() || {}).dependencies || [];
    return arr.pluck(dependencies.filter(Boolean), 'name').map(id => module(this.System, id));
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // module environment
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  isMochaTest () {
    if (!this._source) { return false; }
    const scope = this._scope || (this._scope = query.topLevelDeclsAndRefs(fuzzyParse(this._source)).scope);
    const deps = query.imports(scope).map(imp => imp.fromModule);
    if (!deps.some(ea => ea.endsWith('mocha-es6') || ea.endsWith('mocha-es6/index.js'))) { return false; }
    return true;
  }

  /**
   * The source of the module's variables: the source of its last evaluation of its source (see evaluateOwnSource),
   * which defined them, or the source that the module read last while it has not evaluated one. A change of the
   * module's source (changeSource) evaluates it and then resets the source that `source()` reads, not this one.
   */
  evaluatedSource () {
    return this._evaluatedSource ?? this._source;
  }

  /**
   * The top-level scope of the module's evaluated source (see evaluatedSource and query.topLevelDeclsAndRefs of
   * lively.ast), read once per source.
   */
  sourceScope () {
    const source = this.evaluatedSource();
    if (this._sourceScope?.source !== source) this._sourceScope = { source, scope: query.topLevelDeclsAndRefs(fuzzyParse(source)).scope };
    return this._sourceScope.scope;
  }

  /** The exports that the module's evaluated source declares (see query.exports of lively.ast), read once per source. */
  sourceExports () {
    if (!this.evaluatedSource()) return [];
    const scope = this.sourceScope();
    if (!exportsOfScopes.has(scope)) exportsOfScopes.set(scope, query.exports(scope));
    return exportsOfScopes.get(scope);
  }

  // What variables to not transform during execution, i.e. what variables
  // should not be accessed as properties of recorder
  get dontTransform () {
    return [
      this.recorderName,
      this.sourceAccessorName,
      'global', 'self',
      '_moduleExport', '_moduleImport',
      'localStorage', // for Firefox, see fetch
      // doesn't like to be called as a method, i.e. __lvVarRecorder.fetch
      'prompt', 'alert', 'fetch', 'getComputedStyle',
      ...this.isMochaTest() ? [] : GlobalInjector.getGlobals(this._source)
    ].concat(query.knownGlobals);
  }

  // FIXME... better to make this read-only, currently needed for loading
  // global modules, from instrumentation.js
  set recorder (v) { return this._recorder = v; }

  get recorder () {
    if (this._recorder) return this._recorder;
    return this.prepareRecorder();
  }

  /**
   * The recorder of the code that the module's last evaluation compiled: the module's recorder or, for an interface
   * that a reload replaced, the recorder of its evaluation (see detachedEvaluationRecorder).
   */
  evaluationRecorder () {
    return this.detachedEvaluationRecorder() || this.recorder;
  }

  /**
   * For an interface that a reload replaced (see unloadEnv), the recorder that the code of its evaluation uses, while
   * that code holds it, also when the interface prepared a recorder of its own afterwards (see recorder). Undefined for
   * the interface that the module has.
   */
  detachedEvaluationRecorder () {
    const recorder = this._detachedRecorder?.deref();
    return recorder && this.System.get('@lively-env').loadedModules[this.id] !== this ? recorder : undefined;
  }

  prepareRecorder () {
    const S = this.System; const self = this;
    const existingRecord = this.getFrozenRecord();
    // check if there is a existing frozen module entry

    if (!globalProps.initialized) {
      globalProps.initialized = true;
      // Collect native functions that are own properties of the global object.
      // These need to be bound to the global when stored in recorder variable
      // slots, because calling them with a different `this` throws
      // "Illegal invocation". Prototype methods (e.g. Function.prototype.toString)
      // are NOT included — they need `this` to be the correct instance.
      globalProps.globalNativeFunctions = new WeakSet();
      for (const prop in S.global) {
        if (S.global.__lookupGetter__(prop) || prop === 'closed') {
          globalProps.descriptors[prop] = {
            configurable: true,
            get () { return S.global[prop]; },
            set (v) {
              // Once a value is explicitly assigned, replace the getter/setter
              // with a plain value property so subsequent access is fast.
              Object.defineProperty(this, prop, { value: v, configurable: true, writable: true });
            }
          };
        }
      }
      for (const prop of Object.getOwnPropertyNames(S.global)) {
        try {
          const val = S.global[prop];
          if (typeof val === 'function' && nativeCodeRe.test(Function.prototype.toString.call(val))) {
            globalProps.globalNativeFunctions.add(val);
          }
        } catch (e) { /* some properties may throw on access */ }
      }
    }

    const nodejsDescriptors = {};
    const env = S.get('@system-env');
    if (env.node && !env.browser && !env.nw) {
      // support for require
      const require = _require.bind(null, this);
      require.resolve = _resolve.bind(null, this);
      nodejsDescriptors.require = { configurable: true, writable: true, value: require };
      nodejsDescriptors.Buffer = {
        configurable: true,
        get: () => this._overriddenBuffer || Buffer,
        set: (buf) => this._overriddenBuffer = buf
      };
    }

    const recorderTarget = Object.create(S.global, {

      ...globalProps.descriptors,
      ...nodejsDescriptors,

      event: {
        configurable: true,
        writable: true,
        value: undefined
      },

      process: {
        configurable: true,
        writable: true,
        value: S.global.process
      },

      System: { configurable: true, writable: true, value: S },

      __currentLivelyModule: { value: self },

      [defaultClassToFunctionConverterName]: {
        configurable: true,
        writable: true,
        value: classRuntime.initializeClass
      },

      [this.varDefinitionCallbackName]: {
        value: (name, kind, value, recorder, meta) => {
          meta = meta || {};
          meta.kind = kind;
          return self.define(name, value, false/* signalChangeImmediately */, meta);
        }
      },

      _moduleExport: {
        value: (name, val) => {
          scheduleModuleExportsChange(S, self.id, name, val, true/* add export */);
        }
      },

      _moduleImport: {
        value: (depName, key) => {
          const depId = S.decanonicalize(depName, self.id);
          const depExports = S.get(depId);

          if (!depExports) {
            console.warn(`import of ${key} failed: ${depName} (tried as ${self.id}) is not loaded!`);
            return undefined;
          }

          self.addDependencyToModuleRecord(
            module(S, depId),
            // setter is only installed if there isn't a setter already. In
            // those cases we make sure that at least the module varRecorder gets
            // updated, which is good enough for "virtual modules"
            imports => Object.assign(self.recorder, imports)
          );

          if (key === undefined) return depExports;

          if (!Object.prototype.hasOwnProperty.call(depExports, key)) {
            self.warnAboutMissingImport(depId, key, depExports);
          }

          return depExports[key];
        }
      }
    });

    // Wrap the recorder in a Proxy that auto-binds native browser functions
    // when they are stored in local variable slots. Without this, patterns like
    //   var nextTick = queueMicrotask;  // becomes __lvVarRecorder.m = queueMicrotask
    //   nextTick(fn);                   // becomes __lvVarRecorder.m(fn) → Illegal invocation
    // fail because the native function receives the recorder as `this` instead
    // of `window`. The Proxy intercepts assignments and binds native functions
    // to the global object so they work correctly regardless of call site.
    // Bundle re-execution resets globalProps; existing recorders keep their lookup.
    const globalNativeFunctions = globalProps.globalNativeFunctions;
    this._recorder = new Proxy(recorderTarget, {
      set (target, prop, value) {
        // Only bind non-constructor native functions (no .prototype).
        // Constructors like Promise, Map, Array have static methods
        // (e.g. Promise.resolve) that are lost by .bind().
        if (typeof value === 'function' && !value.prototype && globalNativeFunctions.has(value)) {
          target[prop] = value.bind(S.global);
        } else {
          target[prop] = value;
        }
        return true;
      }
    });

    if (existingRecord) {
      Object.assign(this._recorder, obj.dissoc(existingRecord.recorder, ['__module_hash__']));
    }
    return this._recorder;
  }

  get varDefinitionCallbackName () { return 'defVar_' + this.id; }

  /**
   * The setting of setDebuggingEnabled that applies to the code of this interface's evaluation, undefined where none
   * does. The interface that the module has answers its own setting. An interface that a reload or an unload replaced
   * (see unloadEnv) answers the module's last setting through any of its interfaces, which later reloads and unloads
   * keep, so that the code of every earlier evaluation follows the toggle.
   */
  get explicitDebugging () {
    return this._replaced ? this.System.get('@lively-env').debuggingSettings[this.id] : this._debuggingEnabled;
  }

  // Each call of a wrapped function reads it; the interface that the module has reads its own field directly.
  get debuggingEnabled () {
    return (this._replaced ? this.explicitDebugging : this._debuggingEnabled) ?? this._automaticDebugging ?? false;
  }

  get retainRuntimeClosures () { return this._retainRuntimeClosures ?? false; }

  set retainRuntimeClosures (enabled) { this._retainRuntimeClosures = enabled; }

  get embedOriginalCode () {
    return this._embedOriginalCode ?? (this.debuggingEnabled || !/^esm:.*@jspm\/core@[^/]+\/nodelibs\//.test(this.id));
  }

  set embedOriginalCode (enabled) { this._embedOriginalCode = enabled; }

  async ensureModuleDebugger () {
    // Import in the implementation loader, not the module currently translating.
    unsupportedDebuggerSyntax ||= (await import('../../lively.context/lib/rewriter.js')).unsupportedSyntax;
    if (this.System.get('@lively-env').moduleDebugger) return;
    const { installModuleDebugger } = await import('../../lively.context/lib/module-debugger.js');
    installModuleDebugger(this.System);
  }

  /**
   * Enables (`true`) or disables debugging of the loaded module without evaluating it again. The setting is also the
   * module's last setting, which the code of its earlier evaluations follows, also after later reloads and unloads (see
   * explicitDebugging). On an interface that a reload or an unload replaced, it sets that last setting for the code of
   * every earlier evaluation and leaves the setting of the interface that the module has as it is. Enabling there wraps
   * none of the earlier code, whose recorder is gone, but records an anonymous default export of the current module
   * that is a function, an arrow function or a function expression and is not intercepted yet as code of the replaced
   * interface, which follows the last setting rather than the setting of the interface that the module has: it stops,
   * also at exceptions, even while that interface reads false. Enabling records for debugging, as compiled code for
   * debugging records them, the classes and functions that the module's evaluation of its source created for its class
   * and function declarations, for its default export and for its top-level variables declared with an arrow function
   * or a function expression that only their declaration assigns. Other functions of its top-level declarations, such
   * as the methods of object literals or the functions that a workspace doit or other code outside the module assigned,
   * run natively and are named in one warning.
   */
  async setDebuggingEnabled (enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean debugger interception setting');
    if (!enabled) {
      this._debuggingEnabled = this.System.get('@lively-env').debuggingSettings[this.id] = false;
      return this.debuggingEnabled;
    }
    await this.ensureModuleDebugger();
    const source = this.evaluatedSource() ?? await this.source();
    // Every class and function is read, and its methods checked to be redefinable, before the first one changes.
    const changes = [], exports = this.record()?.exports ?? {}, native = [];
    const { functions, methods } = source ? topLevelFunctions(this.sourceScope()) : { functions: new Map(), methods: new Map() };
    const intercepted = value => typeof value === 'function' && !!value[Symbol.for('lively-debug-interception')];
    for (const [name, value] of Object.entries(this.recorder)) {
      if (typeof value !== 'function') continue;
      let meta = value[Symbol.for('lively-object-meta')];
      // SWC compiles `export default function f` without the location of `f`; its exporting declaration gives it while
      // that export holds the same function. An assignment to `f` from outside the module, such as a workspace doit,
      // updates only an export named `f`.
      const declaration = !meta && this.sourceExports().find(({ local, type, exported }) =>
        local === name && exported !== name && type === 'function' && exports[exported] === value)?.decl;
      if (declaration) meta = { start: declaration.start, end: declaration.end, moduleSource: source };
      // The function of a variable's declaration, which the module stored when it evaluated that source.
      const node = !meta && functions.get(name);
      if (node && this._evaluatedFunctions?.get(value) === name) meta = { start: node.start, end: node.end, moduleSource: source };
      if (!meta || meta.moduleSource !== source) {
        if (functions.has(name) && !intercepted(value)) native.push(name);
        continue;
      }
      if (meta.kind === 'class' || value[Symbol.for('__LivelyClassName__')]) {
        const unrecorded = new Set();
        changes.push(...this.debugClassChanges(value, meta, undefined, unrecorded));
        if (unrecorded.size) native.push(name + '.' + (unrecorded.size > 1 ? '{' + [...unrecorded].sort().join(', ') + '}' : [...unrecorded][0]));
      }
      else {
        changes.push(() => {
          const bindings = value[Symbol.for('lively-debug-bindings')];
          if (bindings && !bindings[Symbol.for('lively-debug-module')]) Object.defineProperty(bindings, Symbol.for('lively-debug-module'), {value: this});
          // A function compiled without debugging is recorded as a compilation for debugging records it: the
          // debugger reaches the module's variables through the recorder and the module through its bindings.
          const wrapped = bindings ? this.System.get('@lively-env').moduleDebugger.wrapFunction(value, this)
            : this.recordDebugClosure(value, {}, meta.start, meta.end, meta.moduleSource, name);
          this.define(name, wrapped, true, {...meta, kind: 'var'});
        });
      }
    }
    for (const [name, properties] of methods) {
      const object = this.recorder[name];
      if (!object || typeof object !== 'object') continue;
      const keys = new Set(properties.filter(([key, kind]) => {
        const func = Object.getOwnPropertyDescriptor(object, key)?.[kind === 'init' ? 'value' : kind];
        return typeof func === 'function' && !intercepted(func);
      }).map(([key]) => key));
      if (keys.size) native.push(name + '.' + (keys.size > 1 ? '{' + [...keys].join(', ') + '}' : [...keys][0]));
    }
    this._debuggingEnabled = this.System.get('@lively-env').debuggingSettings[this.id] = true;
    for (const change of changes) change();
    this.scheduleDebuggedExports();
    runScheduledExportChanges(this.System, this.id);
    if (native.length) {
      console.warn(`[lively.modules] Functions of ${this.id} that the module toggle does not record run without ` +
        `debugger interception until the module is reloaded: ${native.sort().join(', ')}`);
    }
    return this.debuggingEnabled;
  }

  /**
   * Records the methods of `klass` for debugging (see debugClassChanges). `bindings`, which a module compiled for
   * debugging passes where the class is defined, are the binding cells of the variables around the class that its
   * methods use, or null when the debugger cannot reach one of them. They name the module interface of the evaluation
   * that defines the class, which records its methods with the variables of that evaluation; the class system passes
   * the interface that the module has, another one for code from before a reload.
   */
  recordDebugClass (klass, meta, bindings) {
    const evaluating = bindings?.[Symbol.for('lively-debug-module')];
    if (evaluating && evaluating !== this) return evaluating.recordDebugClass(klass, meta, bindings);
    if (bindings !== undefined) debugRecordedDefinitions.set(klass, meta?.evalId);
    for (const change of this.debugClassChanges(klass, meta, bindings)) change();
  }

  /**
   * The class that `meta` locates in its module source, parsed with lively.ast or, for syntax
   * such as JSX, with the parser of the module's transpiler. Undefined for source that neither
   * parser reads.
   */
  classNodeOfSource ({ moduleSource, start, end }) {
    // In parentheses, the located source parses as an expression: a class declaration, an
    // anonymous class or a variable declarator such as `A = class {}`.
    return outermostClass(this.parseForDebugging('(' + moduleSource.slice(start, end) + ')') || {});
  }

  /** `source` parsed with lively.ast or, for syntax such as JSX, with the parser of the module's transpiler. */
  parseForDebugging (source) {
    try { return parse(source); } catch (error) {
      try {
        const Transpiler = this.System.get(this.System.transpiler).default;
        return new Transpiler(this.System, this.id, {}).parse(source);
      } catch (error) { return undefined; }
    }
  }

  /**
   * The class that `meta` locates in its module source, read once per location of a module source: its node (see
   * classNodeOfSource), its name, and for each method its node, its property, the construct of its source that the
   * debugger cannot run, if any, and the private names of the class other than its own, which its source can use.
   */
  debugClassPlan (meta) {
    const { moduleSource, start } = meta;
    const { plans } = this.debugClassPlans(moduleSource), key = start + ':' + meta.end;
    if (plans.has(key)) return plans.get(key);
    const classNode = this.classNodeOfSource(meta), offset = start - 1, members = classNode?.body.body || [];
    const methods = members.filter(method => ['MethodDefinition', 'ClassMethod', 'ClassPrivateMethod'].includes(method.type));
    const privateNames = new Set(members.flatMap(member => member.key?.type === 'PrivateIdentifier' ? [member.key.name] : []));
    const planMethods = methods.map(method => ({
      method,
      computed: method.computed && (method.static ? 'static ' : '') + '[' + moduleSource.slice(offset + method.key.start, offset + method.key.end) + ']',
      key: method.kind === 'constructor' ? Symbol.for('lively-instance-initialize') : !method.computed && methodKey(method.key),
      kind: method.kind === 'get' || method.kind === 'set' ? method.kind : 'value',
      // A method that only the transpiler reads, such as one with JSX, is compiled from its compiled source.
      unsupported: method.type === 'MethodDefinition' ? unsupportedMethodSyntax(method.value) : undefined,
      privateNames: [...privateNames].filter(name => method.key.type !== 'PrivateIdentifier' || name !== method.key.name)
    }));
    const propsEntry = planMethods.find(({ method, computed, key, kind }) =>
      method.static && !computed && kind === 'get' && key === 'properties');
    const plan = {
      classNode,
      name: classNode?.id?.name,
      privateNames: [...privateNames],
      methods: planMethods,
      managedAccessors: managedPropertyAccessorsOf(propsEntry?.method, classNode?.id?.name)
    };
    plans.set(key, plan);
    return plan;
  }

  /**
   * The classes of `moduleSource` that debugClassPlan read, and the syntax tree that usesLocalVariables parsed from it.
   * An interface that a reload replaced keeps them for the code of its evaluation while that code holds its recorder
   * (see detachedEvaluationRecorder).
   */
  debugClassPlans (moduleSource) {
    const detached = this.detachedEvaluationRecorder();
    let state = detached ? detachedDebugClassPlans.get(detached) : this._debugClassPlans;
    if (state?.moduleSource !== moduleSource) {
      state = {moduleSource, plans: new Map()};
      if (detached) detachedDebugClassPlans.set(detached, state); else this._debugClassPlans = state;
    }
    return state;
  }

  /**
   * Whether the methods of the class that `meta` locates use a variable of a block or a function around the class,
   * whose cells only a compilation for debugging creates. For a module source that only the module's transpiler
   * reads, whether the class lies in a block or a function.
   */
  usesLocalVariables (meta) {
    const state = this.debugClassPlans(meta.moduleSource), { start, end } = meta;
    if (!('ast' in state)) {
      try {
        state.ast = parse(state.moduleSource);
        state.scope = query.resolveReferences(query.scopes(state.ast));
      } catch (error) { state.ast = this.parseForDebugging(state.moduleSource); }
    }
    if (!state.ast) return false;
    if (!state.scope) return inLocalScope(state.ast, start, end);
    for (const [ref, { decl }] of state.scope.resolvedRefMap) {
      if (ref.start < start || ref.end > end || !decl || decl.start >= start && decl.end <= end) continue;
      if (inLocalScope(state.ast, decl.start, decl.end)) return true;
    }
    return false;
  }

  /**
   * Reads the methods of `klass` from its declaration in the module source and answers
   * functions that record each method for debugging, with the binding cells `bindings` (see
   * recordDebugClass). Without them, a class whose methods use variables of a block or a function
   * around it (see usesLocalVariables) runs without debugger interception and warns, as does a
   * class whose source cannot be read. So do a method with a computed key, a method with syntax
   * that the debugger cannot run, and a method whose property cannot be redefined, such as the
   * methods of a frozen prototype. A recorded method, and a definition of a class that the module
   * recorded with its bindings, keep their recording; a function that other code installed in place
   * of a method runs as it is. The definitions of a class by one evaluation of its module warn once.
   */
  debugClassChanges (klass, meta, bindings, unrecorded) {
    if (!meta?.moduleSource) return [];
    if (bindings === undefined && debugRecordedDefinitions.has(klass) && debugRecordedDefinitions.get(klass) === meta.evalId) return [];
    const source = meta.moduleSource, plan = this.debugClassPlan(meta), offset = meta.start - 1;
    const name = plan.name || (bindsClassNameInBody(klass.name) ? klass.name : '<anonymous>');
    const changes = [], fixed = new Set(), computed = [], warnings = [];
    if (!plan.classNode) {
      warnings.push([`[lively.modules] Cannot read the class ${name} in ${this.id}; it runs without debugger interception`]);
    } else if (bindings === null) {
      warnings.push([`[lively.modules] The class ${name} in ${this.id} uses a variable around it that the debugger ` +
        'cannot reach; it runs without debugger interception']);
    } else if (bindings === undefined && this.usesLocalVariables(meta)) {
      warnings.push([`[lively.modules] The class ${name} in ${this.id} uses variables of a block or a function around ` +
        'it; it runs without debugger interception until the module is reloaded']);
    }
    const classCells = {...bindings, __lively_class__: declaringClassCell(klass)};
    // Methods refer to their class by its name, as the methods of a native class do.
    if (plan.name && !Object.hasOwn(classCells, plan.name) && this.evaluationRecorder()[plan.name] !== klass) classCells[plan.name] = declaringClassCell(klass);
    for (const { method, computed: computedKey, key, kind, unsupported, privateNames } of warnings.length ? [] : plan.methods) {
      // The source does not name the property of a computed key.
      if (computedKey) { computed.push(computedKey); continue; }
      const holder = method.static ? klass : klass.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(holder, key);
      if (!descriptor) continue;
      if (!descriptor.configurable) { fixed.add(String(key)); continue; }
      const func = descriptor[kind];
      if (typeof func !== 'function' || func[Symbol.for('lively-debug-interception')] || func[Symbol.for('lively-class-member')] !== klass) continue;
      if (unsupported) {
        warnings.push([`Could not enable Lively debugger for ${String(key)} in ${this.id}; running natively`,
          new Error(`The Lively debugger cannot run ${unsupported} syntax`)]);
        continue;
      }
      // The debugger runs a method from its source as written, which it lowers as the class system does (see
      // lively-object-meta), and one that only the transpiler reads from its compiled source.
      const [property, value] = method.type === 'MethodDefinition' ? ['lively-debug-private-names', privateNames]
        : ['lively-debug-function-source', compilerReferencesResolved(func.toString(), this)];
      changes.push(() => {
        if (method.kind === 'constructor') Object.defineProperty(func, Symbol.for('lively-debug-constructor'), {value: klass, configurable: true});
        Object.defineProperty(func, Symbol.for(property), {value, configurable: true});
        // The getter and the setter of a property change it one after the other.
        const current = Object.getOwnPropertyDescriptor(holder, key);
        current[kind] = this.recordDebugClosure(func, classCells, offset + method.start, offset + method.end, source, String(key));
        Object.defineProperty(holder, key, current);
      });
    }
    // Wrap inline managed-property accessors on classes compiled without debugging (e.g. module toggle).
    if (bindings === undefined && !warnings.length && klass.prototype) {
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(klass.prototype))) {
        for (const kind of ['get', 'set']) {
          const installed = descriptor[kind];
          const constrained = installed?.[managedPropertyOriginalSym];
          const func = constrained || installed;
          const ma = typeof func === 'function' && func[managedPropertyAccessorSym];
          if (!ma || ma.key !== key || ma.kind !== kind || func[Symbol.for('lively-debug-interception')]) continue;
          const owner = ma.owner;
          let targetPlan, targetOffset;
          if (owner === klass) {
            targetPlan = plan;
            targetOffset = offset;
          } else {
            const ownerMeta = owner?.[Symbol.for('lively-object-meta')];
            if (!ownerMeta || ownerMeta.moduleSource !== source) continue;
            targetPlan = this.debugClassPlan(ownerMeta);
            targetOffset = ownerMeta.start - 1;
          }
          const canUpdate = constrained
            ? !!Object.getOwnPropertyDescriptor(installed, managedPropertyOriginalSym)?.writable
            : descriptor.configurable;
          if (!canUpdate) {
            if (owner === klass) fixed.add(key);
            continue;
          }
          const entry = targetPlan.managedAccessors?.get(key + ':' + kind);
          if (!entry || entry.capturesLocal || entry.usesArguments) {
            if (owner === klass && unrecorded) unrecorded.add(key);
            continue;
          }
          if (entry.unsupported) {
            if (owner === klass) {
              warnings.push([`Could not enable Lively debugger for ${key} in ${this.id}; running natively`,
                new Error(`The Lively debugger cannot run ${entry.unsupported} syntax`)]);
            }
            continue;
          }
          changes.push(() => {
            if (entry.isAcorn && targetPlan.privateNames.length) {
              Object.defineProperty(func, Symbol.for('lively-debug-private-names'), {value: targetPlan.privateNames, configurable: true});
            } else if (!entry.isAcorn) {
              Object.defineProperty(func, Symbol.for('lively-debug-function-source'), {value: compilerReferencesResolved(func.toString(), this), configurable: true});
            }
            const cells = {};
            if (entry.usesSuper) cells.__lively_class__ = declaringClassCell(owner);
            if (entry.usesClassName && targetPlan.name && this.evaluationRecorder()[targetPlan.name] !== owner) {
              cells[targetPlan.name] = declaringClassCell(owner);
            }
            const start = targetOffset + entry.start, end = targetOffset + entry.end;
            const wrapped = entry.isMethod
              ? this.recordDebugMethod(func, cells, start, end, source, kind)
              : this.recordDebugClosure(func, cells, start, end, source, kind, entry.lexicalFlags & 1 ? owner : undefined, undefined, undefined, false, entry.lexicalFlags);
            if (constrained) {
              installed[managedPropertyOriginalSym] = wrapped;
            } else {
              const current = Object.getOwnPropertyDescriptor(klass.prototype, key);
              current[kind] = wrapped;
              Object.defineProperty(klass.prototype, key, current);
            }
          });
        }
      }
    }
    if (fixed.size) {
      warnings.push([`[lively.modules] Methods of the class ${name} in ${this.id} that cannot be redefined run ` +
        `without debugger interception: ${[...fixed].join(', ')}`]);
    }
    if (computed.length) {
      warnings.push([`[lively.modules] Methods of the class ${name} in ${this.id} with computed keys run ` +
        `without debugger interception: ${computed.join(', ')}`]);
    }
    if (warnings.length && !(plan.warned && plan.warnedEvalId === meta.evalId)) {
      Object.assign(plan, {warned: true, warnedEvalId: meta.evalId});
      for (const warning of warnings) console.warn(...warning);
    }
    return changes;
  }

  /**
   * Whether the debugger runs the object method `name` that `moduleSource` writes at `start`…`end`. A method with
   * syntax that the debugger cannot run, see unsupportedMethodSyntax, runs natively and warns. A method that
   * only the transpiler reads, such as one with JSX, is compiled from its compiled source.
   */
  debugsObjectMethod (name, moduleSource, start, end) {
    let method;
    try { [method] = parse('({' + moduleSource.slice(start, end) + '})').body[0].expression.properties; } catch (error) { return true; }
    const unsupported = unsupportedMethodSyntax(method.value);
    if (unsupported) {
      console.warn(`Could not enable Lively debugger for ${name || '<anonymous>'} in ${this.id}; running natively`,
        new Error(`The Lively debugger cannot run ${unsupported} syntax`));
    }
    return !unsupported;
  }

  debugPropertyKey(value) { return Reflect.ownKeys({[value]: null})[0]; }

  recordDebugAccessors(object, accessors) {
    for (const [key, kind, func] of accessors) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor || typeof descriptor[kind] !== 'function') continue;
      Object.defineProperty(func, 'name', {value: descriptor[kind].name, configurable: true});
      descriptor[kind] = func;
      Object.defineProperty(object, key, descriptor);
    }
    return object;
  }

  /**
   * Records the object method `func` like recordDebugClosure. The debugger runs it from its source as written (see
   * lively-object-meta), and from its compiled source when lively.ast cannot read the written one as a method.
   */
  recordDebugMethod(func, cells, start, end, moduleSource, ...args) {
    const key = Symbol.for('lively-debug-function-source'), mod = this;
    Object.defineProperty(func, key, {configurable: true, get () {
      let source;
      try { parseMethod(moduleSource.slice(start, end)); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        source = compilerReferencesResolved(func.toString(), mod);
      }
      Object.defineProperty(func, key, {value: source, configurable: true});
      return source;
    }});
    return this.recordDebugClosure(func, cells, start, end, moduleSource, ...args);
  }

  recordDebugClosure(func, cells, start, end, moduleSource, name, lexicalThis, lexicalArguments, declaringClass, moduleBinding = false, lexicalFlags = 0) {
    if (!func.name && name) Object.defineProperty(func, 'name', {value: name, configurable: true});
    if (declaringClass) {
      Object.defineProperty(func, Symbol.for('lively-debug-function-source'), {value: func.toString(), configurable: true});
      cells.__lively_class__ = declaringClassCell(declaringClass);
    }
    // The module variables of `func` are those of the evaluation that creates it, also after a reload replaced this
    // interface: the recorder of that evaluation (see evaluationRecorder) and, for the debugger, its module source.
    const mod = this, recorder = this.evaluationRecorder();
    Object.defineProperties(func, {
      [Symbol.for('lively-local-closure')]: {value: !moduleBinding, configurable: true},
      [Symbol.for('lively-debug-bindings')]: {configurable: true, get() {
        const bindings = {};
        for (const [name, cell] of Object.entries(cells)) defineBindingCell(bindings, name, cell, {checked: false, configurable: true});
        Object.defineProperty(bindings, Symbol.for('lively-debug-binding-cells'), {value: cells, configurable: true});
        Object.defineProperty(bindings, '__lvVarRecorder', {value: recorder});
        Object.defineProperty(bindings, Symbol.for('lively-debug-module-source'), {value: moduleSource});
        if (mod.debuggingEnabled) Object.defineProperty(bindings, Symbol.for('lively-debug-module'), {value: mod});
        Object.defineProperty(func, Symbol.for('lively-debug-bindings'), {value: bindings, configurable: true});
        return bindings;
      }},
      [Symbol.for('lively-object-meta')]: {value: {start, end, moduleSource}, configurable: true},
      [Symbol.for('lively-module-meta')]: {configurable: true, get() {
        const pkg = mod.package();
        const meta = {package: pkg ? {name: pkg.name, version: pkg.version} : {}, pathInPackage: mod.pathInPackage()};
        Object.defineProperty(func, Symbol.for('lively-module-meta'), {value: meta, configurable: true});
        return meta;
      }}
    });
    defineLexicalCaptures(func, {this: lexicalFlags & 1, arguments: lexicalFlags & 2}, lexicalThis, lexicalArguments);
    if (this.retainRuntimeClosures && Object.keys(cells).length) Object.defineProperty(func, Symbol.for('lively-serialize-closure'), {
      configurable: true,
      value(pool, snapshots, path) {
        const serialize = System.global.__serializeDebugClosure;
        if (!serialize) throw new Error('Load lively.context before saving a retained runtime closure');
        return serialize(this, pool, snapshots, path);
      }
    });
    return this.debuggingEnabled && this.System.get('@lively-env').moduleDebugger
      ? this.System.get('@lively-env').moduleDebugger.wrapFunction(func, this) : func;
  }

  define (varName, value, exportImmediately = true, meta) {
    const { System, id } = this;

    System.debug && console.log(`[lively.modules] ${this.shortName()} defines ${varName}`);

    value = this.storeVariable(varName, value, meta);

    // exports update
    if (!meta?.exportConflict) {
      scheduleModuleExportsChange(
        System, id, varName, value, false/* force adding export */);
    }

    // system event
    this.notifyTopLevelObservers(varName);

    // immediately update exports (recursivly) when flagged or when the module
    // is not currently executing. During module execution we wait until the
    // entire module is done to avoid triggering the expensive update process
    // multiple times
    // ...whether or not this is in accordance with an upcoming es6 module spec
    // I don't know...
    exportImmediately = exportImmediately || !this.isEvalutionInProgress();
    if (exportImmediately) { runScheduledExportChanges(System, id); }

    return value;
  }

  /**
   * Store `value` as the variable `varName` in the evaluation recorder (see evaluationRecorder), with the source and
   * module meta of a function or a class that `meta` defines, recorded for debugging where the module debugs it.
   * Answers the stored value. On an interface that a reload replaced, the assignments of the code of its evaluation
   * reach the recorder of that code.
   */
  storeVariable (varName, value, meta) {
    // attaching source info to runtime objects
    const recorder = this.evaluationRecorder();
    const metaSym = Symbol.for('lively-object-meta');
    const moduleSym = Symbol.for('lively-module-meta');

    if (typeof value === 'function' && meta &&
     (meta.kind === 'function' || meta.kind === 'class')) {
      value[metaSym] = meta;
    }

    if (value && value[metaSym] && !value[moduleSym]) {
      const pathInPackage = this.pathInPackage();
      const p = this.package();
      value[moduleSym] = {
        package: p ? { name: p.name, version: p.version } : {},
        pathInPackage
      };
    }

    if (this.debuggingEnabled && typeof value === 'function' && meta?.kind === 'function') {
      // Top-level functions use the same binding/source annotations as retained
      // closures; module references remain live through the existing recorder.
      value = this.recordDebugClosure(value, {}, meta.start, meta.end, meta.moduleSource, varName);
    }
    if (this.debuggingEnabled && typeof value === 'function' && meta?.kind === 'class') this.recordDebugClass(value, meta);

    if (typeof value === 'function') delete value[Symbol.for('lively-local-closure')];
    // The functions without definition meta that the module's evaluation of its own source stores first under a
    // variable, such as the arrow functions of its variable declarations, which the module toggle records (see
    // setDebuggingEnabled). Functions that a doit stores are left out.
    if (typeof value === 'function' && !value[metaSym] && this.isEvaluatingOwnSource()) {
      const evaluated = this._evaluatedFunctions ||= new WeakMap();
      if (!evaluated.has(value)) evaluated.set(value, varName);
    }

    // storing local module state
    recorder[varName] = value;
    return value;
  }

  /**
   * Assign `value` to the top-level variable `varName` from code that the module does not compile, such as the code
   * that the debugger runs, with the effects of an assignment of the module's compiled code (see define); only the
   * assignment of an exported variable updates its importers. `exportConflict`: the module exports another variable
   * under the name `varName`.
   */
  assignVariable (varName, value, exportConflict = false) {
    const record = this.record(), exported = !exportConflict && !!record && varName in record.exports;
    // While the module evaluates, its export changes wait until the evaluation ends (see define).
    if (exported && this.isEvalutionInProgress() || this.System.get('@lively-env').pendingExportChanges[this.id]) {
      return this.define(varName, value, false, { kind: 'assignment', exportConflict });
    }
    value = this.storeVariable(varName, value);
    if (exported) updateModuleExport(this, varName, value);
    this.notifyTopLevelObservers(varName);
    return value;
  }

  /**
   * Schedules the exports of the module's functions under other names than their variables, such as `export default f`
   * and `export { f as g }`, to be the functions that the variables hold for debugging (see storeVariable); the
   * module's compiled code exports the functions as it declares them. The anonymous default export of a function
   * declaration, an arrow function or a function expression, which no variable holds, is recorded for debugging as
   * its export (`export default function () {}`, `export default () => {}`).
   */
  scheduleDebuggedExports () {
    const record = this.record(), { moduleDebugger, pendingExportChanges } = this.System.get('@lively-env');
    if (!record || !moduleDebugger) return;
    const pending = pendingExportChanges[this.id] || {};
    const intercepted = value => typeof value === 'function' && !!value[Symbol.for('lively-debug-interception')];
    for (const { local, exported, fromModule, type, decl } of this.sourceExports()) {
      const isPending = Object.hasOwn(pending, exported);
      if (fromModule || !isPending && !Object.hasOwn(record.exports, exported)) continue;
      const current = isPending ? pending[exported] : record.exports[exported];
      let value = local ? this.recorder[local] : current;
      if (!local && (type === 'function' || isFunctionExpression(decl)) && typeof value === 'function' && !intercepted(value)) {
        value = this.recordDebugClosure(value, {}, decl.start, decl.end, this.evaluatedSource(), 'default', undefined, undefined, undefined, true);
      }
      if (value !== current && intercepted(value)) scheduleModuleExportsChange(this.System, this.id, exported, value, true);
    }
  }

  undefine (varName) { delete this.recorder[varName]; }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // observing top level state
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  subscribeToToplevelDefinitionChanges (func) {
    this._observersOfTopLevelState.push(func);
    return func;
  }

  notifyTopLevelObservers (key) {
    const ignored = [
      'createOrExtendES6ClassForLively',
      'lively.capturing-declaration-wrapper'];
    const rec = this.evaluationRecorder();
    if (ignored.includes(key)) return;
    this._observersOfTopLevelState.forEach(fn => fn(key, rec[key]));
  }

  unsubscribeFromToplevelDefinitionChanges (funcOrName) {
    this._observersOfTopLevelState = typeof funcOrName === 'string'
      ? this._observersOfTopLevelState.filter(ea => ea.name !== funcOrName)
      : this._observersOfTopLevelState.filter(ea => ea !== funcOrName);
  }

  // evaluationStart/End are also compiled into instrumented module code so are
  // also activated during module executions. `doit`: the evaluation runs other source
  // in the module, such as a workspace doit (see runEval of lively.vm).
  evaluationStart ({ doit = false } = {}) {
    this.assertEnvironment();
    this.ensureRecord();
    this._evaluationsInProgress++;
    if (doit) this._doitsInProgress++;
  }

  evaluationEnd ({ doit = false } = {}) {
    this._evaluationsInProgress--;
    if (doit) this._doitsInProgress--;
    if (this.debuggingEnabled) this.scheduleDebuggedExports();
    runScheduledExportChanges(this.System, this.id);
  }

  nextEvalId () { return this._evalId++; }

  isEvalutionInProgress () {
    return this._evaluationsInProgress > 0;
  }

  /**
   * Runs `execute`, the function of the module's registration that evaluates its compiled source, and answers its
   * result. The evaluation runs until `execute` returns or throws; where the module awaits at its top level, it then
   * awaits until the promise that `execute` answers settles. The evaluationEnd that the compiled source calls at its
   * end does not run where its top-level code throws. The source that the module read to compile it (see
   * customTranslate) becomes the module's evaluated source (see evaluatedSource).
   */
  evaluateOwnSource (execute) {
    this._evaluatedSource = this._source;
    this._ownEvaluationsRunning++;
    const evalsBefore = this._evaluationsInProgress;
    let result;
    try {
      result = execute();
    } catch (err) {
      this._evaluationsInProgress = evalsBefore;
      throw err;
    } finally {
      this._ownEvaluationsRunning--;
    }
    if (typeof result?.then !== 'function') return result;
    const entered = Math.max(0, this._evaluationsInProgress - evalsBefore);
    this._ownEvaluationsAwaiting++;
    return Promise.resolve(result).then(
      val => { this._ownEvaluationsAwaiting--; return val; },
      err => {
        this._ownEvaluationsAwaiting--;
        this._evaluationsInProgress = Math.max(0, this._evaluationsInProgress - entered);
        throw err;
      }
    );
  }

  /**
   * Whether the running code is the module's evaluation of its own source (see evaluateOwnSource): an evaluation runs,
   * or one awaits at the module's top level while no doit runs in the module (see evaluationStart), whose code could
   * run in the meantime.
   */
  isEvaluatingOwnSource () {
    return this._ownEvaluationsRunning > 0 || (this._ownEvaluationsAwaiting > 0 && this._doitsInProgress === 0);
  }

  env () { return this; }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // package related
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  package () {
    return Package.forModule(this.System, this);
  }

  pathInPackage () {
    const p = this.package();
    return p && this.id.indexOf(p.address) === 0
      ? this.id.slice(p.address.length).replace(/^\//, '')
      : this.id;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // imports and exports
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  async imports () { return query.imports(await this.scope()); }
  async exports () { return query.exports(await this.scope()).filter(exp => exp.local !== '__esModule'); }

  warnAboutMissingImport (depId, key, depExports) {
    if (depId === '@empty') return;
    const available = Object.keys(depExports).filter(name => name !== '__esModule');
    let hint = '';
    if (key !== 'default' && depExports.default != null &&
        Object.prototype.hasOwnProperty.call(depExports.default, key)) {
      const property = /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      hint = ` The default export has that property: import pkg from ${JSON.stringify(depId)} and use pkg${property}.`;
    }
    console.warn(`Import of ${key} from ${depId} in ${this.id} failed: no such export. Available exports: ${available.join(', ') || '(none)'}.${hint}`);
  }

  async warnAboutMissingImports () {
    for (const { imported, fromModule } of await this.imports()) {
      if (!imported || imported === '*') continue;
      const depId = this.System.decanonicalize(fromModule, this.id);
      const depExports = this.System.get(depId);
      if (depExports && !Object.prototype.hasOwnProperty.call(depExports, imported)) {
        this.warnAboutMissingImport(depId, imported, depExports);
      }
    }
  }

  async addImports (specs) {
    let source = await this.source();

    for (const spec of specs) {
      const fromModule = module(this.System, spec.from || spec.moduleId);
      const fromPackage = fromModule.package();
      const importData = {
        exported: spec.exported || spec.local,
        moduleId: fromModule.id,
        packageName: fromPackage.name,
        packageURL: fromPackage.url,
        pathInPackage: fromModule.pathInPackage()
      };
      const alias = spec.local;
      ({ newSource: source } = ImportInjector.run(
        this.System, this.id, this.package(), source, importData, alias));
    }

    await this.changeSource(source);
  }

  async addGlobalDeclaration (varNamesToDeclareAsGlobal) {
    const source = await this.source();
    const { status, newSource } = GlobalInjector.run(source, varNamesToDeclareAsGlobal);
    const changed = status === 'modified';
    if (changed) await this.changeSource(newSource);
    return changed;
  }

  async removeImports (specs) {
    if (!specs.length) return;
    const oldSource = await this.source();
    const { source, removedImports } = await ImportRemover.removeImports(oldSource, specs);
    await this.changeSource(source);
    removedImports.forEach(ea => delete this.recorder[ea.local]);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // bindings
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  async _localDeclForRefAt (pos) {
    const scope = await this.resolvedScope();
    const ref = query.refWithDeclAt(pos, scope);
    return ref && { decl: ref.decl, id: ref.declId, declModule: this };
  }

  async _localDeclForName (nameOfRef) {
    const scope = await this.resolvedScope(); let found;
    for (const ref of scope.resolvedRefMap.values()) {
      const { ref: { name } } = ref;
      if (nameOfRef === name) { found = ref; break; }
    }
    return found && { decl: found.decl, id: found.declId, declModule: this };
  }

  async _importForNSRefAt (pos) {
    // if pos points to "x" of a property "m.x" with an import * as "m"
    // then this returns [<importStmt>, <m>, "x"]
    const scope = await this.resolvedScope();
    const ast = scope.node;
    const nodes = query.nodesAtIndex(ast, pos);
    if (nodes.length < 2) return [null, null];
    const id = nodes[nodes.length - 1];
    const member = nodes[nodes.length - 2];

    if (id.type !== 'Identifier' ||
     member.type !== 'MemberExpression' ||
     member.computed ||
     member.object.type !== 'Identifier') { return [null, null]; }

    const { decl } = scope.resolvedRefMap.get(member.object) || {};

    if (!decl || decl.type !== 'ImportDeclaration') { return [null, null]; }

    const name = member.object.name;
    const spec = decl.specifiers.find(s => s.local.name === name);

    return spec.type !== 'ImportNamespaceSpecifier'
      ? [null, null]
      : [decl, spec.local, id.name];
  }

  async _resolveImportedDecl (decl) {
    if (!decl) return [];
    const { name } = decl.id;
    const imports = await this.imports();
    const im = imports.find(i => i.local === name);
    if (im) {
      const imM = module(this.System, im.fromModule, this.id);
      return [decl].concat(await imM.bindingPathForExport(im.imported));
    }
    return [decl];
  }

  async bindingPathFor (nameOfRef) {
    const decl = await this._localDeclForName(nameOfRef);
    if (decl) return await this._resolveImportedDecl(decl);
  }

  async bindingPathForExport (name) {
    await this.resolvedScope();
    const exports = await this.exports();
    const ex = exports.find(e => e.exported === name);
    if (ex.fromModule) {
      const imM = module(this.System, ex.fromModule, this.id);
      const decl = { decl: ex.node, id: ex.declId };
      decl.declModule = this;
      return [decl].concat(await imM.bindingPathForExport(ex.imported));
    } else {
      return this._resolveImportedDecl({
        decl: ex.decl,
        id: ex.declId,
        declModule: ex && ex.decl ? this : null
      });
    }
  }

  async bindingPathForRefAt (pos) {
    const decl = await this._localDeclForRefAt(pos);
    if (decl) return await this._resolveImportedDecl(decl);

    const [imDecl, id, name] = await this._importForNSRefAt(pos);
    if (!imDecl) return [];
    const imM = module(this.System, imDecl.source.value, this.id);
    return [{ decl: imDecl, declModule: this, id }].concat(await imM.bindingPathForExport(name));
  }

  async definitionForRefAt (pos) {
    const path = await this.bindingPathForRefAt(pos);
    return path.length < 1 ? null : path[path.length - 1].decl;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // module records
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  static sanitizeRecord (rec, System) {
    if (!rec) return;
    if (rec.name && rec.exports && rec.setters) return rec; // already sanitized
    rec.name = rec.key;
    if (!rec.hasOwnProperty('__lively_modules__')) { rec.__lively_modules__ = { evalOnlyExport: {} }; }
    if (!rec.hasOwnProperty('exports')) rec.exports = System.REGISTER_INTERNAL.records[rec.key]?.linkRecord?.moduleObj || {};
    if (!rec.hasOwnProperty('setters')) rec.setters = System.REGISTER_INTERNAL.records[rec.key]?.linkRecord?.setters || [];
    if (!rec.hasOwnProperty('importers')) {
      Object.defineProperty(rec, 'importers', {
        get: function () {
          return getImportersOfModule(System, rec);
        }
      });
    }
    if (!rec.hasOwnProperty('dependencies')) {
      Object.defineProperty(rec, 'dependencies', {
        get: function () {
          return rec.deps?.map(dep => ModuleInterface.sanitizeRecord(System.loads[rec.depMap[dep]], System)) || []; // also ensure that the record is present
        }
      });
    }
    return rec;
  }

  ensureRecord (create = false) {
    const existing = this.record();
    if (existing) {
      if (create && !this.System.get(this.id)) {
        this.System.set(this.id, this.System.newModule(existing.exports));
      }
      return existing;
    }
    if (!create) return null;
    const { System, id } = this;
    const loads = System.loads || (System.loads = {});
    const rec = loads[id] = {
      key: id,
      deps: [],
      dynamicDeps: [],
      depMap: {}
    };
    ModuleInterface.sanitizeRecord(rec, System);
    if (!System.get(id)) System.set(id, System.newModule(rec.exports));
    return rec;
  }

  record () {
    const rec = this.System.loads?.[this.id];
    if (!rec) return null;
    ModuleInterface.sanitizeRecord(rec, this.System);
    return rec;
  }

  updateRecord (doFunc) {
    const record = this.record();
    if (!record) throw new Error(`es6 environment global of ${this.id}: module not loaded, cannot get export object!`);
    record.locked = true;
    try {
      return doFunc(record);
    } finally { record.locked = false; }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // search
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  async search (searchStr, options) {
    options = { excludedModules: [], ...options };

    if (options.excludedModules.some(ex => {
      if (typeof ex === 'string') return ex === this.id;
      if (ex instanceof RegExp) return ex.test(this.id);
      if (typeof ex === 'function') return ex(this.id);
      return false;
    })) return [];

    const matches = searchInSource(await this.source(), searchStr, options);
    if (!matches.length) return [];
    const p = this.package();
    const shared = {
      moduleId: this.id,
      packageName: p ? p.name : undefined,
      pathInPackage: p ? this.pathInPackage() : this.id,
      isLoaded: this.isLoaded()
    };
    return matches.map(match => ({ ...shared, ...match }));
  }

  toString () { return `module(${this.id})`; }
}

// update pre-bootstrap modules
/*

var mods = System.get("@lively-env").loadedModules;
Object.keys(mods).forEach(id => {
  if (mods[id].constructor === ModuleInterface) return;
  mods[id] = Object.assign(new ModuleInterface(mods[id].System, mods[id].id), mods[id]);
});

*/
