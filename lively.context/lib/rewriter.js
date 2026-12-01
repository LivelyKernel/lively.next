/*global module,LivelyDebuggingASTRegistry*/
import { parse, walk, custom, query, escodegen, withMozillaAstDo } from "lively.ast";
import { obj, arr } from "lively.lang";
import { lexicalCaptures, lexicalDeclarations, freeIdentifiers, annexBFunctions, markStrictFunctions } from "./lexical-captures.js";

const debuggerState = globalThis[Symbol.for('lively-debugger-state')] ||= {};
export let LivelyDebuggingASTRegistry = debuggerState.astRegistry ||= {};

let _currentASTRegistry = (function() {
    return typeof LivelyDebuggingASTRegistry !== 'undefined' ? LivelyDebuggingASTRegistry : {};
})()

function getCurrentASTRegistry() {
    if (debuggerState.astRegistry) return debuggerState.astRegistry;
    return {};
}

function setCurrentASTRegistry(astRegistry) {
    return _currentASTRegistry = debuggerState.astRegistry = astRegistry;
}

function rewrite(node, astRegistry, namespace) {
    var r = new Rewriter(astRegistry, namespace);
    return r.rewrite(node);
}

function rewriteFunction(node, astRegistry, namespace, outerScopeName, outerBindings = []) {
    var r = new Rewriter(astRegistry, namespace);
    r.outerScopeName = outerScopeName;
    r.outerBindings = outerBindings;
    return r.rewriteFunction(node);
}

export {
  getCurrentASTRegistry, _currentASTRegistry, setCurrentASTRegistry, rewrite, rewriteFunction
}

const runtimeRootKey = Symbol('runtime AST root');
// The names whose reads stay plain: the global constants and the function's own arguments, which every function has,
// and eval, which only a plain name calls directly.
const plainNames = new Set(['undefined', 'NaN', 'Infinity', 'arguments', 'eval']);
const functionExpressionTypes = ['FunctionExpression', 'ArrowFunctionExpression'];
const loopStatementTypes = ['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'];

/**
 * What a return, break or continue in `node` targets or leaves on its way (see completedTryStatements): a function, a
 * loop, a switch, a labeled statement, or nothing.
 */
function jumpTarget(node) {
  if (node.type.includes('Function')) return 'function';
  if (loopStatementTypes.includes(node.type)) return {loop: true};
  if (node.type === 'SwitchStatement') return {switch: true};
  if (node.type === 'LabeledStatement') return {label: node.label.name};
}

/** Run `body` while `target` (see jumpTarget) is the innermost jump target of `rewriter`; a function starts with none. */
function withJumpTarget(rewriter, target, body) {
  const outer = rewriter.jumpTargets || [];
  if (target) rewriter.jumpTargets = target === 'function' ? [] : [...outer, target];
  try { return body(); } finally { rewriter.jumpTargets = outer; }
}

/**
 * The keys of the completion records of the try statements whose finally blocks a return, or a break or continue
 * (`kind`) to `label`, passes before it reaches its target (see visitTryStatement of RewriteVisitor).
 */
function completedTryStatements(rewriter, kind, label) {
  const keys = [], targets = rewriter.jumpTargets || [];
  for (let i = targets.length - 1; i >= 0; i--) {
    const target = targets[i];
    if (kind !== 'return' && (label ? target.label === label : target.loop || kind === 'break' && target.switch)) break;
    if (target.finally) keys.push(target.finally);
  }
  return keys;
}

/** The call that records `completion` (source) with `value` for the finally blocks of `keys` (see __lvCompletion). */
function completionRecord(keys, completion, value) {
  const call = parse('__lvCompletion(__lvComputed, ' + JSON.stringify(keys) + ', ' + completion + ')').body[0].expression;
  if (value) call.arguments.push(value);
  return call;
}

/** The break or continue (`kind`) `jump` to `label`, after it records its completion for the finally blocks it passes. */
function recordedJump(rewriter, jump, kind, label) {
  const keys = completedTryStatements(rewriter, kind, label);
  if (!keys.length) return jump;
  const completion = '({' + (kind === 'break' ? 'breaking' : 'continuing') + ': ' + (label ? JSON.stringify(label) : 'true') + '})';
  return {type: 'BlockStatement', body: [{type: 'ExpressionStatement', expression: completionRecord(keys, completion)}, jump]};
}
const iteratorFrameVisitor = {ForOfStatement(_node, state) { state.found = true; }};
const iteratorFrameWalker = walk.make({Function() {}}, custom.visitors.stopAtFunctions);

// Syntax that both the rewriter and the interpreter run as JavaScript does.
const supportedSyntax = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'BlockStatement',
    'ExpressionStatement', 'EmptyStatement', 'DebuggerStatement', 'WithStatement', 'ReturnStatement', 'LabeledStatement',
    'BreakStatement', 'ContinueStatement', 'IfStatement', 'SwitchStatement', 'SwitchCase', 'ThrowStatement', 'TryStatement',
    'CatchClause', 'WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'VariableDeclaration',
    'VariableDeclarator', 'Identifier', 'Literal', 'ThisExpression', 'ArrayExpression', 'ObjectExpression', 'Property',
    'SpreadElement', 'RestElement', 'SequenceExpression', 'UnaryExpression', 'BinaryExpression', 'AssignmentExpression',
    'UpdateExpression', 'LogicalExpression', 'ConditionalExpression', 'CallExpression', 'NewExpression', 'MemberExpression',
    'ChainExpression', 'YieldExpression', 'AwaitExpression', 'TemplateLiteral', 'TemplateElement', 'TaggedTemplateExpression',
    'ObjectPattern', 'ArrayPattern', 'AssignmentPattern']);

/**
 * The first construct of the function `node` that the debugger cannot run, or undefined: class syntax, `super`,
 * `import.meta`, a direct eval, which reads and assigns local variables, and a sloppy function whose `arguments`
 * alias its parameters (see aliasesArguments). Functions that contain one run natively.
 */
export function unsupportedSyntax(node) {
    let found;
    withMozillaAstDo(node, null, (next, child) => {
        if (found) return;
        if (child.type === 'MetaProperty' ? child.meta.name !== 'new' : !supportedSyntax.has(child.type)) {
            found = child.type === 'MetaProperty' ? child.meta.name + '.' + child.property.name : child.type;
        } else if (child.type === 'CallExpression' && child.callee.type === 'Identifier' && child.callee.name === 'eval') found = 'direct eval';
        else if (aliasesArguments(child)) found = 'arguments aliasing parameters';
        else next();
    });
    return found;
}

/**
 * Whether `node` is a sloppy function with simple parameters that uses the elements of `arguments` and assigns a
 * parameter or a member of `arguments`: JavaScript keeps both the same, while the debugger keeps the parameters in
 * its scopes. Reading `arguments.length` does not depend on them.
 */
function aliasesArguments(node) {
    if (node.type !== 'FunctionExpression' && node.type !== 'FunctionDeclaration' || !node.params.every(param => param.type === 'Identifier') ||
        node.body.body.some(statement => statement.directive === 'use strict')) return false;
    const params = new Set(node.params.map(param => param.name)), isArguments = target => target?.type === 'Identifier' && target.name === 'arguments';
    const assignsParameter = target => query.helpers.declIds([target]).some(id => params.has(id.name));
    let usesArguments = false, assigns = false;
    withMozillaAstDo(node.body, null, (next, child) => {
        if (child.type === 'FunctionExpression' || child.type === 'FunctionDeclaration') return;
        if (child.type === 'MemberExpression' && isArguments(child.object) && !child.computed && child.property.name === 'length') return;
        if (isArguments(child)) usesArguments = true;
        const target = child.type === 'AssignmentExpression' ? child.left : child.type === 'UpdateExpression' ? child.argument
            : child.type === 'UnaryExpression' && child.operator === 'delete' ? child.argument
            : ['ForInStatement', 'ForOfStatement'].includes(child.type) ? child.left : null;
        if (target && (target.type === 'MemberExpression' ? isArguments(target.object) : assignsParameter(target))) assigns = true;
        next();
    });
    return usesArguments && assigns;
}

/**
 * The shape of the destructuring pattern `node` for __lvPatternValue (exception.js): the element shapes of an array
 * pattern; for an object pattern with nested patterns or a rest element, its properties with nested patterns by key,
 * each with its ast index and the shape of its pattern, and the ast index of its rest element; or 0 for a pattern
 * that needs no wrapping. A nested pattern under a computed key is not recorded.
 */
function patternShape(node) {
    if (node.type === 'AssignmentPattern') return patternShape(node.left);
    if (node.type === 'ArrayPattern') {
        const elements = node.elements.map(element => element && element.type !== 'RestElement' ? patternShape(element) : 0);
        return elements.some(Boolean) ? elements : [];
    }
    if (node.type !== 'ObjectPattern') return 0;
    const properties = {}, rest = node.properties.find(prop => prop.type === 'RestElement');
    for (const prop of node.properties) {
        const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
        if (prop.type === 'Property' && !prop.computed && ['ObjectPattern', 'ArrayPattern'].includes(target.type))
            properties[prop.key.type === 'Identifier' ? prop.key.name : prop.key.value] = [prop.astIndex, patternShape(target)];
    }
    return Object.keys(properties).length || rest ? {properties, rest: rest?.astIndex} : 0;
}

/** Whether the parameters of the function `node` are identifiers and a rest identifier, without default values or patterns. */
function hasSimpleParams(node) {
    return node.params.every(param => param.type === 'Identifier' || param.type === 'RestElement' && param.argument.type === 'Identifier');
}

/**
 * Whether the finally block `block` can end with a return, a labeled break or continue, or a break or continue of a
 * loop or switch around the try statement: such an end replaces an exception that reaches the block.
 */
export function completesAbruptly(block) {
  let found = false;
  const visit = (node, inLoop, inSwitch) => {
    if (found || !node || typeof node.type !== 'string' || /Function|Class/.test(node.type)) return;
    if (node.type === 'ReturnStatement' || node.type === 'BreakStatement' && (node.label || !inLoop && !inSwitch) ||
        node.type === 'ContinueStatement' && (node.label || !inLoop)) return found = true;
    const loop = inLoop || loopStatementTypes.includes(node.type), switches = inSwitch || node.type === 'SwitchStatement';
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, loop, switches));
      else if (value && typeof value.type === 'string') visit(value, loop, switches);
    }
  };
  visit(block, false, false);
  return found;
}

/** Whether evaluating the rewritten `node` assigns `__lvLastNode`; closures that it creates do not run. */
function recordsProgress(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && node.left.name === '__lvLastNode') return true;
    if (functionExpressionTypes.includes(node.type)) return false;
    return Object.values(node).some(value => Array.isArray(value) ? value.some(recordsProgress) : !!value?.type && recordsProgress(value));
}

/**
 * Name the anonymous functions in `node` as JavaScript does: the function value of an object literal property
 * after its key, the initializer of a variable, the value assigned to a variable and the default value of a
 * binding after that variable.
 */
export function inferFunctionNames(node) {
    const name = (value, inferred) => {
        if (value && functionExpressionTypes.includes(value.type) && !value.id) value.inferredName = inferred;
    };
    withMozillaAstDo(node, null, (next, child) => {
        if (child.type === 'Property' && functionExpressionTypes.includes(child.value.type) && !child.value.id) {
            const key = child.key, symbol = key.type === 'MemberExpression' && !key.computed && key.object.name === 'Symbol';
            const name = !child.computed ? key.name ?? String(key.value) : symbol ? '[Symbol.' + key.property.name + ']' : undefined;
            if (name !== undefined) {
                child.value.inferredName = child.kind === 'init' ? name : child.kind + ' ' + name;
                if (!child.computed && (child.kind === 'get' || child.kind === 'set')) Object.assign(child.value, {accessorKind: child.kind, accessorKey: name});
            }
            // The source of a method or accessor starts at its property, with its kind and key.
            if (child.method || child.kind !== 'init') {
                if (typeof child.source === 'string') child.value.methodSource = child.source;
                if (typeof child.start === 'number') child.value.methodStart = child.start;
            }
        }
        if (child.type === 'VariableDeclarator' && child.id.type === 'Identifier') name(child.init, child.id.name);
        if (child.type === 'AssignmentExpression' && child.left.type === 'Identifier' && ['=', '&&=', '||=', '??='].includes(child.operator))
            name(child.right, child.left.name);
        if (child.type === 'AssignmentPattern' && child.left.type === 'Identifier') name(child.right, child.left.name);
        next();
    });
    return node;
}

/** Whether the function `node` is a generator or contains a for…of loop, which only the interpreter can suspend. */
export function requiresIteratorFrame(node) {
    if (!node) return false;
    if (node.generator) return true;
    const state = {found: false};
    walk.simple(node.body, iteratorFrameVisitor, iteratorFrameWalker, state);
    return state.found;
}

/** Whether the function `node` contains a node of one of `types` in its own body, or with `nested` also in nested functions. */
export function containsSyntax(node, types, nested = false) {
    let found = false;
    withMozillaAstDo(node.body, null, (next, child) => {
        if (found) return;
        if (types.includes(child.type)) found = true;
        else if (nested || !functionExpressionTypes.includes(child.type) && child.type !== 'FunctionDeclaration') next();
    });
    return found;
}

/**
 * Whether a call of the function `node` runs natively: it is a generator or contains a for…of loop, and has no
 * debugger statement of its own. Only frames that stop need the interpreter.
 */
export function runsNatively(node) {
    return requiresIteratorFrame(node) && !containsSyntax(node, ['DebuggerStatement']);
}

export class Rewriter {

  constructor(astRegistry, namespace)  {
      // scopes is used for keeping track of local vars and computationProgress state
      // while rewriting. Whenever a local var or an intermediate computation result
      // is encoutered we store it in the scope. Then, when we create the actual
      // "scope wrapper" where the stack reification state gets initialized we use
      // this information to create the necessary declarations
      this.scopes = [];
      // module('StackReification').load();

      // Right now astRegistry is where the original ASTs for each
      // scope/function are stored
      // FIXME we need a more consistent storage/interface that might be integrated
      // with the source control?
      this.astRegistry = astRegistry || {};

      this.namespace = namespace;
      if (this.astRegistry[this.namespace] == undefined)
          this.astRegistry[this.namespace] = [];

      this.astIndex = 0;
  }

  createVisitor(registryIndex) {
      return new RewriteVisitor(registryIndex);
  }

  newNode(type, node) {
      node.type = type;
      node.start = 0;
      node.end = 0;
      return node;
  }

  newVariable(name, value) {
      if (value == '{}') {
          value = this.newNode('ObjectExpression', { properties: [] });
      } else if (obj.isArray(value)) {
          value = this.newNode('ArrayExpression', {
              elements: value.map(function(val) {
                  if (obj.isNumber(val)) {
                      return this.newNode('Literal', { value: val });
                  } else if (obj.isString(val)) {
                      return this.newNode('Identifier', { name: val });
                  } else {
                      throw new Error('Cannot interpret value in array.');
                  }
              }, this)
          }, this);
      } else if (obj.isObject(value) && (value.type != null)) {
          // expected to be valid Parser API object
      } else
          throw new Error('Cannot interpret value for newVariable: ' + value + '!');

      return this.newNode('VariableDeclarator', {
          id: this.newNode('Identifier', { name: name }),
          init: value
      });
  }

  newMemberExp(str) {
      var parts = str.split('.');
      parts = parts.map(function(part) {
          return this.newNode('Identifier', { name: part });
      }, this);
      var newNode = this.newNode.bind(this);
      return parts.reduce(function(object, property) {
          return newNode('MemberExpression', {
              object: object,
              property: property
          });
      });
  }

  wrapArgsAndDecls(args, decls) {
      if ((!args || !args.length) && (!decls || !decls.length)) return '{}';
      var wArgs = args ? args.flatMap(function(ea) {
              const key = this.newNode('Literal', {value: ea.name});
              // The parameters of a function with default values or patterns stay its native bindings, which
              // the closures of its default values share: the scope reads and assigns them through accessors.
              // A var of the body with the name of such a parameter is a binding of the body, which starts
              // with the value of the parameter.
              if (args.native && decls?.varNames?.has(ea.name)) return [{key, type: 'Property', kind: 'init', value: {...ea}}];
              if (args.native) return [
                  {type: 'Property', kind: 'get', key, value: parse('(function () { return ' + ea.name + '; })').body[0].expression},
                  {type: 'Property', kind: 'set', key: {...key}, value: parse('(function (__lvValue) { ' + ea.name + ' = __lvValue; })').body[0].expression}];
              return [{key, type: "Property", kind: 'init', value: ea}];
          }, this) : [],
          wDecls = decls || [];
      return this.newNode('ObjectExpression', {properties: wArgs.concat(wDecls)});
  }

  enterScope(additionals) {
      additionals = additionals || {};
      return this.scopes.push(obj.extend(additionals, {localVars: [], computationProgress: []}));
  }

  exitScope() {
      this.scopes.pop();
  }

  lastFunctionScopeId() {
      return this.scopes.map(function(scope) {
          return !!(scope.isWithScope || scope.isCatchScope || scope.isBlockScope);
      }).lastIndexOf(false);
  }

  registerVars(varIdentifiers) {
      if (!this.scopes.length) return undefined;
      var scope = arr.last(this.scopes),
          that = this;
      return query.helpers.declIds(varIdentifiers.map(node => node.type ? node : {...node, type: 'Identifier'})).reduce(function(res, varIdentifier) {
          var varName = varIdentifier.name;
          if (scope.localVars.indexOf(varName) == -1) {
              scope.localVars.push(varName);
          }
          res.push(that.newNode('Identifier', { name: varName, astIndex: varIdentifier.astIndex }));
          return res;
      }, []);
  }

  registerDeclarations(ast, visitor, fn = ast) {
      if (!this.scopes.length) return;
      var scope = arr.last(this.scopes), that = this, decls = {}, varNames = new Set();
      const body = ast.type === 'BlockStatement' || ast.type === 'Program' ? ast : ast.body;
      scope.functionBody = body;
      const annexB = scope.annexBFunctions = annexBFunctions(fn === body && body.type === 'BlockStatement' ? {params: [], body} : fn);
      const directDeclarations = new Set(body.body);
      const declarations = lexicalDeclarations(body.body);
      this.registerVars(declarations.map(([name]) => ({ name })));
      let hasLexicalScopes = declarations.length > 0;
      custom.matchNodes(ast, {
          // A catch clause has a scope of its own, as a block with declarations.
          'CatchClause': function(node, state, depth, type) { if (node.type == type) hasLexicalScopes = true; },
          'VariableDeclaration': function(node, state, depth, type) {
              if (node.type != type) return; // skip Expression, Statement, etc.
              if (node.kind !== 'var') { hasLexicalScopes = true; return; }
              query.helpers.declIds(node.declarations.map(n => n.id)).forEach(function(id) {
                  varNames.add(id.name);
                  // only if it has not been defined before (as variable or argument!)
                  if ((scope.localVars.indexOf(id.name) == -1) && (id.name != 'arguments')) {
                      state[id.name] = {
                          key: that.newNode('Literal', {value: id.name}),
                          type: "Property",
                          kind: 'init',
                          value: that.newNode('Identifier', {name: 'undefined'})
                      };
                      scope.localVars.push(id.name);
                  }
              });
          },
          'FunctionDeclaration': function(node, state, depth, type) {
              if (node.type != type) return; // skip Expression, Statement, etc.
              // A function declaration of a nested block or switch is bound in the scope of that block. Sloppy code
              // also binds it as a variable of the function, undefined until the declaration is evaluated.
              if (!directDeclarations.has(node)) {
                  hasLexicalScopes = true;
                  if (annexB.has(node) && !state[node.id.name] && scope.localVars.indexOf(node.id.name) == -1) {
                      state[node.id.name] = {key: that.newNode('Literal', {value: node.id.name}), type: 'Property', kind: 'init',
                          value: that.newNode('Identifier', {name: 'undefined'})};
                      scope.localVars.push(node.id.name);
                  }
                  return;
              }
              state[node.id.name] = node; // rewrite is done below (to know all local vars first)
              if (scope.localVars.indexOf(node.id.name) == -1)
                  scope.localVars.push(node.id.name);
          }
      }, decls, { visitors: custom.visitors.stopAtFunctions });

      const result = Object.getOwnPropertyNames(decls).map(function(decl) {
          var node = decls[decl];
          if (node.type == 'FunctionDeclaration') {
              node = {
                  key: that.newNode('Literal', {value: node.id.name}),
                  type: "Property",
                  kind: 'init',
                  value: that.rewriteFunctionDeclaration(node, visitor.registryIndex)
              }
          }
          return node;
      });
      result.lexicalDeclarations = declarations;
      result.varNames = varNames;
      result.hasLexicalScopes = hasLexicalScopes;
      result.hasBindingPatterns = body.body.some(node => node.type === 'VariableDeclaration' && node.kind !== 'var' && node.declarations.some(decl => decl.id.type !== 'Identifier'));
      return result;
  }

  /**
   * The variables that rewritten code declares at the start of a function at `level`: the computed values of the frame
   * (`__lvComputed`), the node it evaluates last (`__lvLastNode`), whether a stop keeps its finally blocks dormant
   * (`__lvSuspended`), its frame state (`__<level>`), which the closures of its function declarations refer to, and the
   * scope of its parameters and declarations (`_<level>`). Names that start with `__lv`, as those of the runtime helpers
   * do, leave the parameters of the function, which the scope reads, and `arguments` their values.
   */
  createPreamble(args, decls, level) {
      // The scope chain of a nested function continues with the chain of the block or catch clause around it.
      var lastFnLevel = this.closureScopeLevel();
      let mapping = this.wrapArgsAndDecls(args, decls);
      if (decls && decls.lexicalDeclarations && decls.lexicalDeclarations.length) {
          mapping = this.newNode('MemberExpression', {
              object: this.newNode('CallExpression', {
                  callee: this.newNode('Identifier', {name: '__createLexicalScope'}),
                  arguments: [this.newNode('Literal', {value: null}), this.newNode('Identifier', {name: '__lvComputed'}),
                      this.newNode('Identifier', {name: 'undefined'}), parse(JSON.stringify(decls.lexicalDeclarations)).body[0].expression,
                      typeof mapping === 'string' ? parse('(' + mapping + ')').body[0].expression : mapping]
              }), property: this.newNode('Literal', {value: 1}), computed: true
          });
      }
      return [
          this.newNode('VariableDeclaration', {
              kind: 'var',
              declarations: [
                  this.newVariable('__lvComputed', '{}'),
                  this.newVariable('__lvLastNode', this.newNode('Identifier', {name: 'undefined'})),
                  this.newVariable('__lvSuspended', this.newNode('Literal', {value: false})),
                  this.newVariable('__' + level, []),
                  this.newVariable('_' + level, mapping),
                  ...(decls?.hasBindingPatterns ? [this.newVariable('_initialize_' + level, this.newNode('CallExpression', {
                      callee: this.newNode('Identifier', {name: '__initializationTarget'}),
                      arguments: [this.newNode('Identifier', {name: '_' + level})]
                  }))] : []),
              ]
          }),
          this.newNode('ExpressionStatement', {
              expression: this.newNode('CallExpression', {
                  callee: this.newNode('MemberExpression', {
                      object: this.newNode('Identifier', { name: '__' + level }),
                      property: this.newNode('Identifier', { name: 'push' }),
                      computed: false
                  }),
                  arguments: [
                      this.newNode('Identifier', { name: '__lvComputed' }),
                      this.newNode('Identifier', { name: '_' + level }),
                      this.newNode('Identifier', { name: lastFnLevel < 0 ? (this.outerScopeName || '__lvGlobal') : '__' + lastFnLevel })
                  ]
              })
          })
      ];
  }

  registerAST(node) {
      const entries = this.astRegistry[this.namespace];
      if (this.namespace !== '[runtime]') return entries.push(node) - 1;
      this.runtimeRoot ||= node;
      if (node !== this.runtimeRoot) Object.defineProperty(node, runtimeRootKey, {value: this.runtimeRoot, configurable: true});
      let index = entries.findIndex(entry => !entry);
      if (index < 0) index = entries.length;
      const ref = new WeakRef(node);
      Object.defineProperty(entries, index, {enumerable: true, configurable: true, get() { return ref.deref(); }});
      return index;
  }

  /** `let __L = __createLexicalScope(parent, __lvComputed, astIndex, declarations); let _L = __L[1];` */
  lexicalScopeSetup(level, parent, astIndex, declarations) {
      return parse('let __' + level + ' = __createLexicalScope(' + parent + ', __lvComputed, ' + astIndex + ', ' + JSON.stringify(declarations) + '); let _' + level + ' = __' + level + '[1];').body;
  }

  /** `try { block } catch (error) { throw __captureLexicalScope(error, __root, __level); }` */
  lexicalScopeGuard(block, root, level, error = '__scopeError') {
      const guard = parse('try {} catch (' + error + ') { throw __captureLexicalScope(' + error + ', __' + root + ', __' + level + '); }').body[0];
      guard.block = block;
      return guard;
  }

  createCatchForUnwind(node, originalFunctionIdx, level) {
      return this.newNode('TryStatement', {
          block: this.newNode('BlockStatement', {body: node.body, astIndex: node.astIndex}),
          handler: this.newNode('CatchClause', {guard: null,
              param: this.newNode('Identifier', {name: 'e'}),
              body: this.newNode('BlockStatement', {body: [
                  this.newNode('VariableDeclaration', {
                      kind: 'var',
                      declarations: [
                          this.newVariable('ex', this.newNode('ConditionalExpression', {
                              test: parse('e && e.isUnwindException').body[0].expression,
                              consequent: this.newNode('Identifier', {name: 'e'}),
                              alternate: this.newNode('NewExpression', {
                                  arguments: [this.newNode('Identifier', {name: 'e'})],
                                  callee: this.newMemberExp('__lvGlobal.UnwindException')
                              })
                          }))]
                      }),
                  this.newNode('ExpressionStatement', {
                      expression: this.newNode('CallExpression', {
                          callee: this.newMemberExp('ex.storeFrameInfo'),
                          arguments: [
                              this.newNode('Identifier', {name: 'this'}),
                              this.newNode('Identifier', {name: 'arguments'}),
                              this.newNode('Identifier', {name: '__' + level}),
                              this.newNode('Identifier', {name: "__lvLastNode"}),
                              this.newNode('Literal', {value: this.namespace}),
                              this.newNode('Literal', {value: originalFunctionIdx}),
                              ...(['FunctionDeclaration', 'FunctionExpression'].includes(this.astRegistry[this.namespace][originalFunctionIdx].type)
                                  ? [this.newNode('MetaProperty', {meta: this.newNode('Identifier', {name: 'new'}), property: this.newNode('Identifier', {name: 'target'})})] : [])]
                      })
                  }),
                  this.newNode('ThrowStatement', {argument: this.newNode('Identifier', {name: 'ex'})})
              ]}),
          }),
          guardedHandlers: [], finalizer: null
      });
  }

  createCatchScope(catchVar) {
      var scopeIdx = this.scopes.length - 1;
      return this.newNode('VariableDeclaration', {
          kind: 'let',
          declarations: [
              this.newVariable('_' + scopeIdx, this.newNode('ObjectExpression', {
                  properties: [{
                      type: "Property",
                      key: this.newNode('Literal', {value: catchVar}),
                      kind: 'init', value: this.newNode('ConditionalExpression', {
                          test: parse(catchVar + ' && ' + catchVar + '.isUnwindException').body[0].expression,
                          consequent: parse(catchVar + '.release()').body[0].expression,
                          alternate: this.newNode('Identifier', {name: catchVar})
                      })
                  }]
              }))
          ]
      });
  }

  /**
   * The body of the rewritten function `node`: the directives of its body, such as 'use strict', stay directives in
   * front of the generated try statement that wraps the `rewritten` statements. A directive keeps its text as written
   * (the `directive` of its node): only the text use strict without escapes makes code strict.
   */
  functionBody(node, rewritten, args, decls) {
      if (args && !hasSimpleParams(node)) args.native = true;
      const statements = node.body.type === 'BlockStatement' ? node.body.body : [];
      let count = 0;
      while (count < statements.length && statements[count].directive !== undefined) count++;
      rewritten.body.splice(0, count);
      const directives = statements.slice(0, count).map(statement => this.newNode('ExpressionStatement', {directive: statement.directive,
          expression: this.newNode('Literal', {value: statement.directive})}));
      // The body starts by registering the closures that the default values of its parameters created with its frame state.
      const closures = hasSimpleParams(node) ? [] : this.parameterClosures(node);
      if (closures.length) {
          const captures = closures.map(closure => lexicalCaptures(closure.right)), lexical = [];
          if (captures.some(capture => capture.this)) lexical.push('this: this');
          if (captures.some(capture => capture.arguments)) lexical.push('arguments: typeof arguments === "undefined" ? undefined : arguments');
          rewritten.body.unshift(...parse('__lvParameterClosures(__' + this.scopes.length + ', [' + closures.map(closure => closure.left.name).join(', ') +
              ']' + (lexical.length ? ', {' + lexical.join(', ') + '}' : '') + ');').body);
      }
      return this.newNode('BlockStatement', {body: [...directives, this.wrapSequence(rewritten, args, decls, node.registryId)]});
  }

  wrapSequence(node, args, decls, originalFunctionIdx) {
      var level = this.scopes.length;
      Array.prototype.unshift.apply(node.body, this.createPreamble(args, decls, level));
      const wrapped = this.createCatchForUnwind(node, originalFunctionIdx, level);
      if (decls && decls.hasLexicalScopes) {
          const call = wrapped.handler.body.body[1].expression;
          call.arguments[2] = parse('__scopeForUnwind(ex.error, __' + level + ')').body[0].expression;
      }
      return wrapped;
  }

  wrapVar(name) {
      var scopeRef, withScopes = [], that = this;
      for (var i = this.scopes.length - 1; i >= 0; i--) {
          if (this.scopes[i].localVars.includes(name)) {
              scopeRef = this.newNode('Identifier', { name: '_' + i });
              break;
          } else if (this.scopes[i].isWithScope)
              withScopes.push(i);
      }

      if (scopeRef === undefined && this.outerBindings && this.outerBindings.includes(name)) {
          scopeRef = this.newNode('MemberExpression', {
              object: this.newNode('Identifier', { name: this.outerScopeName }),
              property: this.newNode('Literal', { value: 1 }),
              computed: true
          });
      }

      var result = this.newNode('Identifier', { name: name });
      if ((scopeRef === undefined) && (withScopes.length > 0)) {
          // mr 2014-02-05: the reference is a global one - should throw error?
          scopeRef = this.newNode('ObjectExpression', { properties: [{
              type: "Property",
              kind: 'init',
              key: this.newNode('Literal', { value: name }),
              value: this.newNode('Identifier', { name: name })
          }]}); // { name: name }
      }
      if (scopeRef !== undefined) {
          result = this.newNode('MemberExpression', {
              property: result,
              computed: false
          });
      }

      if (withScopes.length > 0) {
          result.object = withScopes.reverse().reduce(function(alternate, idx) {
              // (name in _xx ? _xx : ...)
              return that.newNode('ConditionalExpression', {
                  test: that.newNode('BinaryExpression', {
                      operator: 'in',
                      left: that.newNode('Literal', { value: name }),
                      right: that.newNode('Identifier', { name: '_' + idx })
                  }),
                  consequent: that.newNode('Identifier', { name: '_' + idx }),
                  alternate: alternate
              });
          }, scopeRef);
      } else
          result.object = scopeRef;
      return result;
  }

  isWrappedVar(node) {
      return node.type == 'MemberExpression' && node.object.type == 'Identifier' &&
             node.object.name[0] == '_' && !isNaN(node.object.name.substr(1)) ||
          node.type == 'MemberExpression' && node.object.type == 'MemberExpression' &&
          node.object.object.name === this.outerScopeName;
  }

  /**
   * The rewritten `value` that the destructuring `pattern` takes apart: a pattern with array patterns iterates it
   * natively, and an object pattern records the values of its nested patterns and the copy of its rest element
   * (`__lvPatternValue(value, shape, __lvComputed)`, see nativeIteration in exception.js).
   */
  patternValue(pattern, value) {
      const shape = patternShape(pattern);
      if (!shape) return value;
      return this.newNode('CallExpression', {callee: this.newNode('Identifier', {name: '__lvPatternValue'}),
          arguments: [value, parse('(' + JSON.stringify(shape) + ')').body[0].expression, this.newNode('Identifier', {name: '__lvComputed'})]});
  }

  /** The level of the innermost scope chain (`__N`) of the current scopes: a block or catch scope, or the function. */
  closureScopeLevel() {
      const scopeIdx = this.scopes.length - 1;
      return scopeIdx >= 0 && this.scopes[scopeIdx].isBlockScope ? scopeIdx : this.lastFunctionScopeId();
  }

  wrapClosure(node, namespace, idx) {
      var scopeIdx = this.scopes.length - 1,
          scopeIdentifier = scopeIdx < 0 ?
              this.newNode('Literal', {value: null}) :
              this.newNode('Identifier', { name: '__' + this.closureScopeLevel() });
      return this.newNode('CallExpression', {
          callee: this.newNode('Identifier', {name: '__createClosure'}),
          arguments: [
              this.newNode('Literal', {value: namespace}),
              this.newNode('Literal', {value: idx}),
              scopeIdentifier,
              node
          ]
      });
  }

  wrapIteratorClosure(node) {
      node.iteratorFrame = true;
      return this.wrapClosure({type: 'FunctionExpression', id: node.id, params: [], body: {type: 'BlockStatement', body: []}}, this.namespace, node.registryId);
  }

  /**
   * The closure of a nested function `node` that is a generator or contains a for…of loop: it runs natively and
   * reads and assigns the variables of the frames around it, unless a debugger or with statement in it needs the
   * interpreter (then the interpreted closure).
   */
  wrapIteratorFunction(node) {
      if (containsSyntax(node, ['DebuggerStatement', 'WithStatement'], true)) return this.wrapIteratorClosure(node);
      node.nativeClosure = true;
      const func = this.nativeCode(structuredClone(node));
      func.type = func.type === 'FunctionDeclaration' ? 'FunctionExpression' : func.type;
      const closure = this.wrapClosure(func, this.namespace, node.registryId);
      closure.callee.name = '__lvNativeClosure';
      return closure;
  }

  /**
   * The parameters of the function `node`, which run natively before its body: their default values and computed
   * keys read and assign the variables of the frames around the function, not the declarations of its body. Their
   * calls run past their stops (`__lvParameter(() => value)`, see nativeParameters in exception.js): the frame of
   * the function does not exist yet.
   */
  nativeParams(node) {
      if (hasSimpleParams(node)) return structuredClone(node.params);
      this.parameterClosures(node);
      const params = structuredClone(node.params);
      const type = node.type === 'ArrowFunctionExpression' ? node.type : 'FunctionExpression';
      const result = this.nativeCode({type, id: node.type === 'FunctionExpression' ? node.id : null, params, body: this.newNode('BlockStatement', {body: []})}).params;
      // A function, class, literal or name that initializes a parameter calls nothing and keeps the name it receives.
      // A function of parameterClosures is recorded as such (`__lvParameterClosure(namespace, idx, f)`).
      const calls = value => !['FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression', 'Literal', 'Identifier'].includes(value.type);
      const call = (name, args) => this.newNode('CallExpression', {callee: this.newNode('Identifier', {name}), arguments: args});
      const initialize = value => value.registryId !== undefined
          ? call('__lvParameterClosure', [this.newNode('Literal', {value: this.namespace}), this.newNode('Literal', {value: value.registryId}), value])
          : calls(value) ? call('__lvParameter', [this.newNode('ArrowFunctionExpression', {params: [], body: value, expression: true})]) : value;
      for (const param of result) withMozillaAstDo(param, null, (next, child) => {
          if (functionExpressionTypes.includes(child.type)) return;
          if (child.type === 'AssignmentPattern') child.right = initialize(child.right);
          if (child.type === 'Property' && child.computed) child.key = initialize(child.key);
          next();
      });
      return result;
  }

  /**
   * The default values of the parameters of the function `node` that are function expressions, as in `g = () => a`,
   * registered as functions of `node`: such a closure is saved with the frame of `node` (see __lvParameterClosures
   * in exception.js).
   */
  parameterClosures(node) {
      const closures = [];
      for (const param of node.params) withMozillaAstDo(param, null, (next, child) => {
          if (functionExpressionTypes.includes(child.type)) return;
          if (child.type === 'AssignmentPattern' && child.left.type === 'Identifier' && functionExpressionTypes.includes(child.right.type)) {
              child.right.registryId ??= this.registerAST(child.right);
              child.right._parentEntry = node.registryId;
              closures.push(child);
          }
          next();
      });
      return closures;
  }

  /**
   * The function `func` with the references to variables outside of it replaced by the scope objects of the frames
   * that hold them, as the rewriter resolves them where `func` occurs. Its code runs natively.
   */
  nativeCode(func) {
      const replaced = new Set();
      for (const id of freeIdentifiers(func)) {
          const reference = this.wrapVar(id.name);
          if (reference.type !== 'MemberExpression') continue;
          for (const key of Object.keys(id)) delete id[key];
          Object.assign(id, reference);
          replaced.add(id);
      }
      withMozillaAstDo(func, null, (next, child) => {
          if (child.type === 'Property' && (replaced.has(child.value) || replaced.has(child.value.left))) child.shorthand = false;
          // A declared binding cannot be deleted.
          if (child.type === 'UnaryExpression' && child.operator === 'delete' && replaced.has(child.argument))
              Object.assign(child, {type: 'Literal', value: false, operator: undefined, argument: undefined});
          // A function called by its name receives no receiver, rather than the scope object that holds it.
          for (const key of ['callee', 'tag']) if (replaced.has(child[key])) child[key] = this.newNode('SequenceExpression', {
              expressions: [this.newNode('Literal', {value: 0}), child[key]]});
          next();
      });
      return func;
  }

  simpleStoreComputationResult(node, astIndex) {
      return this.newNode('AssignmentExpression', {
          operator: '=',
          left: this.computationReference(astIndex),
          right: node,
          astIndex: astIndex,
          _prefixResult: true
      });
  }

  storeComputationResult(node, start, end, astIndex, postfix) {
      postfix = !!postfix;
      if (this.scopes.length == 0) return node;
      var pos = (node.start || start || 0) + '-' + (node.end || end || 0);
      arr.last(this.scopes).computationProgress.push(pos);

      if (postfix) {
          // __lvComputed[astIndex] = XX, __lvLastNode = astIndex, __lvComputed[astIndex]
          return this.newNode('SequenceExpression', {
              expressions: [
                  this.simpleStoreComputationResult(node, astIndex),
                  this.lastNodeExpression(astIndex),
                  this.computationReference(astIndex)
              ],
              _prefixResult: !postfix
          });
      } else {
          // __lvComputed[__lvLastNode = astIndex] = XX
          return this.newNode('AssignmentExpression', {
              operator: '=',
              left: this.computationReference(this.lastNodeExpression(astIndex)),
              right: node,
              _prefixResult: !postfix
          });
      }
  }

  isStoredComputationResult(node) {
      return this.isPrefixStored(node) || this.isPostfixStored(node);
  }

  isPrefixStored(node) {
      return node._prefixResult === true;
  }

  isPostfixStored(node) {
      return node._prefixResult === false;
  }

  inlineAdvancePC(node, astIndex) {
      return this.newNode('SequenceExpression', {
          expressions: [
              this.lastNodeExpression(astIndex),
              node
          ]
      });
  }

  /**
   * The rewritten `node`, whose value it records at `valueIndex`, followed by `pendingIndex` as the pending node, the
   * node whose operation on the value can throw, such as a destructuring or a spread:
   * `(__lvComputed[valueIndex] = node, __lvLastNode = pendingIndex, __lvComputed[valueIndex])`.
   */
  pendingAfter(node, valueIndex, pendingIndex) {
      const stored = this.storeComputationResult(node, node.start, node.end, valueIndex, true);
      if (stored !== node) stored.expressions[1] = this.lastNodeExpression(pendingIndex);
      return stored;
  }

  lastNodeExpression(astIndex) {
      return this.newNode('AssignmentExpression', {
          operator: '=',
          left: this.newNode('Identifier', {name: '__lvLastNode'}),
          right: this.newNode('Literal', {value: astIndex}),
          astIndex: astIndex
      });
  }

  computationReference(astIndexOrNode) {
      return this.newNode('MemberExpression', {
          object: this.newNode('Identifier', { name: '__lvComputed' }),
          property: isNaN(astIndexOrNode) ?
              astIndexOrNode : this.newNode('Literal', { value: astIndexOrNode }),
          computed: true
      });
  }

  rewrite(node) {
      this.enterScope();
      markStrictFunctions(node);
      custom.addAstIndex(node);
      // FIXME: make astRegistry automatically use right namespace
      node.registryId = this.registerAST(node);
      if (node.type == 'FunctionDeclaration')
          var args = this.registerVars(node.params); // arguments
      var rewriteVisitor = this.createVisitor(node.registryId),
          decls = this.registerDeclarations(node, rewriteVisitor), // locals
          rewritten = rewriteVisitor.accept(node, this);
      this.exitScope();
      var wrapped = this.wrapSequence(rewritten, args, decls, node.registryId);
      return this.newNode('Program', {body: [wrapped]});
  }

  rewriteFunction(node) {
      const unsupported = unsupportedSyntax(node);
      if (unsupported) throw new Error('The Lively debugger cannot run ' + unsupported + ' syntax');
      if (node.type !== "FunctionExpression" && node.type !== 'ArrowFunctionExpression')
          throw new Error('The Lively debugger rewrites function and arrow function expressions, not ' + node.type);
      inferFunctionNames(node);
      markStrictFunctions(node);
      if (!node.id) node.id = this.newNode("Identifier", {name: ""});
      // The function that the caller runs is interpreted when it needs an iterator frame; nested ones may run natively.
      this.rootFunction = node;

      custom.addAstIndex(node);
      // FIXME: make astRegistry automatically use right namespace
      node.registryId = this.registerAST(node);
      var rewriteVisitor = this.createVisitor(node.registryId),
          rewritten = rewriteVisitor.accept(node, this);
      return rewritten.right.arguments[3];
  }

  rewriteFunctionDeclaration(node, originalRegistryIndex) {
      // FIXME: make astRegistry automatically use right namespace
      node.registryId = this.registerAST(node);
      node._parentEntry = originalRegistryIndex;
      if (requiresIteratorFrame(node)) return this.wrapIteratorFunction(node);
      if (node.id.name.substr(0, 12) == '_NO_REWRITE_') {
          var astCopy = custom.copy(node);
          astCopy.type = 'FunctionExpression';
          return astCopy;
      }

      this.enterScope();
      var args = this.registerVars(node.params), // arguments
          rewriteVisitor = this.createVisitor(originalRegistryIndex),
          decls = this.registerDeclarations(node.body, rewriteVisitor, node), // locals
          rewritten = withJumpTarget(this, 'function', () => rewriteVisitor.accept(node.body, this));
      this.exitScope();
      var wrapped = this.wrapClosure({
          start: node.start, end: node.end, type: 'FunctionExpression',
          body: this.functionBody(node, rewritten, args, decls),
          id: node.id || null, params: this.nativeParams(node)
      }, this.namespace, node.registryId);
      return wrapped;
  }

};

export class RecordingRewriter extends Rewriter {

  constructor(astRegistry, namespace, recordingFunction)  {
      super(astRegistry, namespace);
      this.recordingFunction = recordingFunction || "__recordComputationStep";
      this.parsedRecordingFunction = parse(this.recordingFunction).body[0].expression;
  }

  createVisitor(registryIndex) {
      return new RecordingVisitor(registryIndex);
  }

  rewrite(node) {
      this.enterScope();
      custom.addAstIndex(node);
      // FIXME: make astRegistry automatically use right namespace
      node.registryId = this.registerAST(node);
      if (node.type == 'FunctionDeclaration')
          var args = this.registerVars(node.params); // arguments
      var recordingVisitor = this.createVisitor(node.registryId),
          decls = this.registerDeclarations(node, recordingVisitor), // locals
          rewritten = recordingVisitor.accept(node, this);
      this.exitScope();
      var wrapped = this.wrapSequence(rewritten, args, decls, node.registryId);
      return this.newNode('Program', {body: [wrapped]});
  }

  wrapSequence(node, args, decls, originalFunctionIdx) {
      var level = this.scopes.length;
      Array.prototype.unshift.apply(node.body, this.createPreamble(args, decls, level));
      return node;
      // return this.createCatchForUnwind(node, originalFunctionIdx, level);
  }

  recordExpression(node, optLevel, optAstIndex) {
      var level = typeof optLevel === 'number' ? optLevel : this.scopes.length-1;
      var astIndexNode = optAstIndex ?
          this.newNode('Literal', {value: optAstIndex}) :
          this.newNode('Identifier', {name: "__lvLastNode"});

      // FIXME... this gets incorrect once we enter new scopes!....!
      var originalFunctionIdx = this.astRegistry[this.namespace].length-1;
      return this.newNode("CallExpression", {
          arguments: [
              node,
              this.newNode('Identifier', {name: '__' + level}),
              astIndexNode,
              this.newNode('Literal', {value: this.namespace}),
              this.newNode('Literal', {value: originalFunctionIdx})
          ],
          callee: this.parsedRecordingFunction,
          _prefixResult: node._prefixResult,
          _isRecordedExpression: true
      });
  }

  storeComputationResult($super, node, start, end, astIndex, postfix) {
      // show("%s %s %s", escodegen.generate(node), postfix, (new Error()).stack);
      if (node._isRecordedExpression) return node; // already recorded
      if (node.type === "Literal"
          || node.type === "ObjectExpression"
          || node.type === "ArrayExpression") return node;
      return this.recordExpression($super(node, start, end, astIndex, postfix), null, astIndex);
  }

  createPreamble(args, decls, level) {
      var lastFnLevel = this.lastFunctionScopeId();
      decls = decls || [];
      decls.unshift({
          key: this.newNode('Literal', {value: "this"}),
          type: "Property", kind: 'init', value: this.newNode('Identifier', {name: 'this'})
      });
      return [
          this.newNode('VariableDeclaration', {
              kind: 'var',
              declarations: [
                  this.newVariable('__lvComputed', '{}'),
                  this.newVariable('__lvLastNode', this.newNode('Identifier', {name: 'undefined'})),
                  this.newVariable('__lvSuspended', this.newNode('Literal', {value: false})),
                  this.newVariable('__' + level, []),
                  this.newVariable('_' + level, this.wrapArgsAndDecls(args, decls)),
              ]
          }),
          this.newNode('ExpressionStatement', {
              expression: this.newNode('CallExpression', {
                  callee: this.newNode('MemberExpression', {
                      object: this.newNode('Identifier', { name: '__' + level }),
                      property: this.newNode('Identifier', { name: 'push' }),
                      computed: false
                  }),
                  arguments: [
                      this.newNode('Identifier', { name: '__lvComputed' }),
                      this.newNode('Identifier', { name: '_' + level }),
                      this.newNode('Identifier', { name: lastFnLevel < 0 ? (this.outerScopeName || '__lvGlobal') : '__' + lastFnLevel })
                  ]
              })
          })
      ].concat(args ? args.map(function(ea) {
              return this.newNode(
                  'ExpressionStatement', {
                      expression: this.recordExpression(
                          this.newNode('Identifier', {name: ea.name}),
                          lastFnLevel+1, ea.astIndex)
                  });
          }, this) : []);
  }

  rewriteFunctionDeclaration(node, originalRegistryIndex) {
      // FIXME: make astRegistry automatically use right namespace
      node.registryId = this.registerAST(node);
      node._parentEntry = originalRegistryIndex;
      if (node.id.name.substr(0, 12) == '_NO_REWRITE_') {
          var astCopy = custom.copy(node);
          astCopy.type = 'FunctionExpression';
          return astCopy;
      }

      this.enterScope();
      var args = this.registerVars(node.params), // arguments
          rewriteVisitor = this.createVisitor(originalRegistryIndex),
          decls = this.registerDeclarations(node.body, rewriteVisitor), // locals
          rewritten = withJumpTarget(this, 'function', () => rewriteVisitor.accept(node.body, this));
      this.exitScope();
      var wrapped = this.wrapClosure({
          start: node.start, end: node.end, type: 'FunctionExpression',
          body: this.wrapSequence(rewritten, args, decls, node.registryId),
          id: node.id || null, params: structuredClone(node.params)
      }, this.namespace, node.registryId);
      return wrapped;
  }
};

// This code was generated with:
// MozillaAST.createVisitorCode({openWindow: true, asLivelyClass: true, parameters: ["state"], useReturn: true, name: "Visitor"});
export class BaseVisitor {
  accept(node, state) {
      if (!this['visit' + node.type]) {
        throw new Error("Visitor " + this + " cannot deal with node of type " + node.type);
      }
      return node ? this['visit' + node.type](node, state) : null;
  }

  visitProgram(node, state) {
      node.body = node.body.map(function(ea) {
          // ea is of type Statement
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitFunction(node, state) {
      if (node.id) {
          // id is a node of type Identifier
          node.id = this.accept(node.id, state);
      }

      node.params = node.params.map(function(ea) {
          // ea is of type Pattern
          return this.accept(ea, state);
      }, this);

      if (node.defaults) {
          node.defaults = node.defaults.map(function(ea) {
              // ea is of type Expression
              return this.accept(ea, state);
          }, this);
      }

      if (node.rest) {
          // rest is a node of type Identifier
          node.rest = this.accept(node.rest, state);
      }

      // body is a node of type BlockStatement
      node.body = this.accept(node.body, state);

      // node.generator has a specific type that is boolean
      if (node.generator) {/*do stuff*/}

      // node.expression has a specific type that is boolean
      if (node.expression) {/*do stuff*/}
      return node;
  }

  visitStatement(node, state) {
      return node;
  }

  visitEmptyStatement(node, state) {
      return node;
  }

  visitBlockStatement(node, state) {
      node.body = node.body.map(function(ea) {
          // ea is of type Statement
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitExpressionStatement(node, state) {
      // expression is a node of type Expression
      node.expression = this.accept(node.expression, state);
      return node;
  }

  visitIfStatement(node, state) {
      // test is a node of type Expression
      node.test = this.accept(node.test, state);

      // consequent is a node of type Statement
      node.consequent = this.accept(node.consequent, state);

      if (node.alternate) {
          // alternate is a node of type Statement
          node.alternate = this.accept(node.alternate, state);
      }
      return node;
  }

  visitLabeledStatement(node, state) {
      // label is a node of type Identifier
      node.label = this.accept(node.label, state);

      // body is a node of type Statement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitBreakStatement(node, state) {
      if (node.label) {
          // label is a node of type Identifier
          node.label = this.accept(node.label, state);
      }
      return node;
  }

  visitContinueStatement(node, state) {
      if (node.label) {
          // label is a node of type Identifier
          node.label = this.accept(node.label, state);
      }
      return node;
  }

  visitWithStatement(node, state) {
      // object is a node of type Expression
      node.object = this.accept(node.object, state);

      // body is a node of type Statement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitSwitchStatement(node, state) {
      // discriminant is a node of type Expression
      node.discriminant = this.accept(node.discriminant, state);

      node.cases = node.cases.map(function(ea) {
          // ea is of type SwitchCase
          return this.accept(ea, state);
      }, this);

      // node.lexical has a specific type that is boolean
      if (node.lexical) {/*do stuff*/}
      return node;
  }

  visitReturnStatement(node, state) {
      if (node.argument) {
          // argument is a node of type Expression
          node.argument = this.accept(node.argument, state);
      }
      return node;
  }

  visitThrowStatement(node, state) {
      // argument is a node of type Expression
      node.argument = this.accept(node.argument, state);
      return node;
  }

  visitTryStatement(node, state) {
      // block is a node of type BlockStatement
      node.block = this.accept(node.block, state);

      if (node.handler) {
          // handler is a node of type CatchClause
          node.handler = this.accept(node.handler, state);
      }

      node.guardedHandlers = node.guardedHandlers && node.guardedHandlers.map(function(ea) {
          // ea is of type CatchClause
          return this.accept(ea, state);
      }, this);

      if (node.finalizer) {
          // finalizer is a node of type BlockStatement
          node.finalizer = this.accept(node.finalizer, state);
      }
      return node;
  }

  visitWhileStatement(node, state) {
      // test is a node of type Expression
      node.test = this.accept(node.test, state);

      // body is a node of type Statement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitDoWhileStatement(node, state) {
      // body is a node of type Statement
      node.body = this.accept(node.body, state);

      // test is a node of type Expression
      node.test = this.accept(node.test, state);
      return node;
  }

  visitForStatement(node, state) {
      if (node.init) {
          // init is a node of type VariableDeclaration
          node.init = this.accept(node.init, state);
      }

      if (node.test) {
          // test is a node of type Expression
          node.test = this.accept(node.test, state);
      }

      if (node.update) {
          // update is a node of type Expression
          node.update = this.accept(node.update, state);
      }

      // body is a node of type Statement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitForInStatement(node, state) {
      // left is a node of type VariableDeclaration
      node.left = this.accept(node.left, state);

      // right is a node of type Expression
      node.right = this.accept(node.right, state);

      // body is a node of type Statement
      node.body = this.accept(node.body, state);

      // node.each has a specific type that is boolean
      if (node.each) {/*do stuff*/}
      return node;
  }

  visitForOfStatement(node, state) {
      // left is a node of type VariableDeclaration
      node.left = this.accept(node.left, state);

      // right is a node of type Expression
      node.right = this.accept(node.right, state);

      // body is a node of type Statement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitLetStatement(node, state) {
      node.head = node.head.map(function(ea) {
          // ea.id is of type node
          ea.id = this.accept(ea.id, state);
          if (ea.init) {
              // ea.init can be of type node
              ea.init = this.accept(ea.init, state);
          }
          return ea;
      }, this);

      // body is a node of type Statement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitDeclaration(node, state) {
      return node;
  }

  visitFunctionDeclaration(node, state) {
      // id is a node of type Identifier
      node.id = this.accept(node.id, state);

      node.params = node.params.map(function(ea) {
          // ea is of type Pattern
          return this.accept(ea, state);
      }, this);

      if (node.defaults) {
          node.defaults = node.defaults.map(function(ea) {
              // ea is of type Expression
              return this.accept(ea, state);
          }, this);
      }

      if (node.rest) {
          // rest is a node of type Identifier
          node.rest = this.accept(node.rest, state);
      }

      // body is a node of type BlockStatement
      node.body = this.accept(node.body, state);

      // node.generator has a specific type that is boolean
      if (node.generator) {/*do stuff*/}

      // node.expression has a specific type that is boolean
      if (node.expression) {/*do stuff*/}
      return node;
  }

  visitVariableDeclaration(node, depth, state, path) {
    var retVal;
    node.declarations.forEach(function(ea, i) {
      // ea is of type VariableDeclarator
      retVal = this.accept(ea, state);
    }, this);

    // node.kind is "var" or "let" or "const"
    return retVal;
  }

  visitVariableDeclarator(node, state) {
      // id is a node of type Pattern
      node.id = this.accept(node.id, state);

      if (node.init) {
          // init is a node of type Expression
          node.init = this.accept(node.init, state);
      }
      return node;
  }

  visitExpression(node, state) {
      return node;
  }

  visitThisExpression(node, state) {
      return node;
  }

  visitMetaProperty(node, state) {
      return node;
  }

  visitArrayExpression(node, state) {
      node.elements = node.elements.map(function(ea) {
          if (ea) {
              // ea can be of type Expression or
              return this.accept(ea, state);
          }
      }, this);
      return node;
  }

  visitArrowFunctionExpression(node, state) {
      node.params = node.params.map(function(ea) {
          // ea is of type Pattern
          return this.accept(ea, state);
      }, this);

      if (node.defaults) {
          node.defaults = node.defaults.map(function(ea) {
              // ea is of type Expression
              return this.accept(ea, state);
          }, this);
      }

      if (node.rest) {
          // rest is a node of type Identifier
          node.rest = this.accept(node.rest, state);
      }

      // body is a node of type BlockStatement
      node.body = this.accept(node.body, state);

      // node.generator has a specific type that is boolean
      if (node.generator) {/*do stuff*/}

      // node.expression has a specific type that is boolean
      if (node.expression) {/*do stuff*/}
      return node;
  }

  visitArrowExpression(node, state) {
    return this.visitArrowFunctionExpression(node,state);
  }

  visitSequenceExpression(node, state) {
      node.expressions = node.expressions.map(function(ea) {
          // ea is of type Expression
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitUnaryExpression(node, state) {
      // node.operator is an UnaryOperator enum:
      // "-" | "+" | "!" | "~" | "typeof" | "void" | "delete"

      // node.prefix has a specific type that is boolean
      if (node.prefix) {/*do stuff*/}

      // argument is a node of type Expression
      node.argument = this.accept(node.argument, state);
      return node;
  }

  visitBinaryExpression(node, state) {
      // node.operator is an BinaryOperator enum:
      // "==" | "!=" | "===" | "!==" | | "<" | "<=" | ">" | ">=" | | "<<" | ">>" | ">>>" | | "+" | "-" | "*" | "/" | "%" | | "|" | "^" | "&" | "in" | | "instanceof" | ".."

      // left is a node of type Expression
      node.left = this.accept(node.left, state);

      // right is a node of type Expression
      node.right = this.accept(node.right, state);
      return node;
  }

  visitAssignmentExpression(node, state) {
      // node.operator is an AssignmentOperator enum:
      // "=" | "+=" | "-=" | "*=" | "/=" | "%=" | | "<<=" | ">>=" | ">>>=" | | "|=" | "^=" | "&="

      // left is a node of type Pattern
      node.left = this.accept(node.left, state);

      // right is a node of type Expression
      node.right = this.accept(node.right, state);
      return node;
  }

  visitUpdateExpression(node, state) {
      // node.operator is an UpdateOperator enum:
      // "++" | "--"

      // argument is a node of type Expression
      node.argument = this.accept(node.argument, state);

      // node.prefix has a specific type that is boolean
      if (node.prefix) {/*do stuff*/}
      return node;
  }

  visitLogicalExpression(node, state) {
      // node.operator is an LogicalOperator enum:
      // "||" | "&&"

      // left is a node of type Expression
      node.left = this.accept(node.left, state);

      // right is a node of type Expression
      node.right = this.accept(node.right, state);
      return node;
  }

  visitConditionalExpression(node, state) {
      // test is a node of type Expression
      node.test = this.accept(node.test, state);

      // alternate is a node of type Expression
      node.alternate = this.accept(node.alternate, state);

      // consequent is a node of type Expression
      node.consequent = this.accept(node.consequent, state);
      return node;
  }

  visitNewExpression(node, state) {
      // callee is a node of type Expression
      node.callee = this.accept(node.callee, state);

      node.arguments = node.arguments.map(function(ea) {
          // ea is of type Expression
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitCallExpression(node, state) {
      // callee is a node of type Expression
      node.callee = this.accept(node.callee, state);

      node.arguments = node.arguments.map(function(ea) {
          // ea is of type Expression
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitMemberExpression(node, state) {
      // object is a node of type Expression
      node.object = this.accept(node.object, state);

      // property is a node of type Identifier
      node.property = this.accept(node.property, state);

      // node.computed has a specific type that is boolean
      if (node.computed) {/*do stuff*/}
      return node;
  }

  visitYieldExpression(node, state) {
      if (node.argument) {
          // argument is a node of type Expression
          node.argument = this.accept(node.argument, state);
      }
      return node;
  }

  visitComprehensionExpression(node, state) {
      // body is a node of type Expression
      node.body = this.accept(node.body, state);

      node.blocks = node.blocks.map(function(ea) {
          // ea is of type ComprehensionBlock
          return this.accept(ea, state);
      }, this);

      if (node.filter) {
          // filter is a node of type Expression
          node.filter = this.accept(node.filter, state);
      }
      return node;
  }

  visitGeneratorExpression(node, state) {
      // body is a node of type Expression
      node.body = this.accept(node.body, state);

      node.blocks = node.blocks.map(function(ea) {
          // ea is of type ComprehensionBlock
          return this.accept(ea, state);
      }, this);

      if (node.filter) {
          // filter is a node of type Expression
          node.filter = this.accept(node.filter, state);
      }
      return node;
  }

  visitLetExpression(node, state) {
      node.head = node.head.map(function(ea) {
          // ea.id is of type node
          ea.id = this.accept(ea.id, state);
          if (ea.init) {
              // ea.init can be of type node
              ea.init = this.accept(ea.init, state);
          }
          return ea;
      }, this);

      // body is a node of type Expression
      node.body = this.accept(node.body, state);
      return node;
  }

  visitPattern(node, state) {
      return node;
  }

  visitObjectPattern(node, state) {
      node.properties = node.properties.map(function(ea) {
          // ea.key is of type node
          ea.key = this.accept(ea.key, state);
          // ea.value is of type node
          ea.value = this.accept(ea.value, state);
          return ea;
      }, this);
      return node;
  }

  visitArrayPattern(node, state) {
      node.elements = node.elements.map(function(ea) {
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitSwitchCase(node, state) {
      if (node.test) {
          // test is a node of type Expression
          node.test = this.accept(node.test, state);
      }

      node.consequent = node.consequent.map(function(ea) {
          // ea is of type Statement
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitCatchClause(node, state) {
      // param is a node of type Pattern
      node.param = this.accept(node.param, state);

      if (node.guard) {
          // guard is a node of type Expression
          node.guard = this.accept(node.guard, state);
      }

      // body is a node of type BlockStatement
      node.body = this.accept(node.body, state);
      return node;
  }

  visitComprehensionBlock(node, state) {
      // left is a node of type Pattern
      node.left = this.accept(node.left, state);

      // right is a node of type Expression
      node.right = this.accept(node.right, state);

      // node.each has a specific type that is boolean
      if (node.each) {/*do stuff*/}
      return node;
  }

  visitComprehensionIf(node, state) {
      // test is a node of type Expression
      node.test = this.accept(node.test, state);
      return node;
  }

  visitIdentifier(node, state) {
      // node.name has a specific type that is string
      return node;
  }

  visitLiteral(node, state) {
      if (node.value) {
          // node.value has a specific type that is string or boolean or number or RegExp
      }
      return node;
  }

  visitClassDeclaration(node, state) {
      // id is a node of type Identifier
      node.id = this.accept(node.id, state);

      if (node.superClass) {
          // superClass is a node of type Identifier
          node.superClass = this.accept(node.superClass, state);
      }

      // body is a node of type ClassBody
      node.body = this.accept(node.body, state);
      return node;
  }

  visitClassBody(node, state) {
      node.body = node.body.map(function(ea) {
          // ea is of type MethodDefinition
          return this.accept(ea, state);
      }, this);
      return node;
  }

  visitMethodDefinition(node, state) {
      // node.static has a specific type that is boolean
      if (node.static) {/*do stuff*/}

      // node.computed has a specific type that is boolean
      if (node.computed) {/*do stuff*/}

      // node.kind is ""

      // key is a node of type Identifier
      node.key = this.accept(node.key, state);

      // value is a node of type FunctionExpression
      node.value = this.accept(node.value, state);
      return node;
  }

  visitJSXIdentifier(node, state) {
      return node;
  }

  visitJSXMemberExpression(node, state) {
      // object is a node of type JSXMemberExpression
      node.object = this.accept(node.object, state);

      // property is a node of type JSXIdentifier
      node.property = this.accept(node.property, state);
      return node;
  }

  visitJSXNamespacedName(node, state) {
      // namespace is a node of type JSXIdentifier
      node.namespace = this.accept(node.namespace, state);

      // name is a node of type JSXIdentifier
      node.name = this.accept(node.name, state);
      return node;
  }

  visitJSXEmptyExpression(node, state) {
      return node;
  }

  visitJSXBoundaryElement(node, state) {
      // name is a node of type JSXIdentifier
      node.name = this.accept(node.name, state);
      return node;
  }

  visitJSXOpeningElement(node, state) {
      node.attributes = node.attributes.map(function(ea) {
          // ea is of type JSXAttribute or JSXSpreadAttribute
          return this.accept(ea, state);
      }, this);

      // node.selfClosing has a specific type that is boolean
      if (node.selfClosing) {/*do stuff*/}
      return node;
  }

  visitJSXClosingElement(node, state) {
      return node;
  }

  visitJSXAttribute(node, state) {
      // name is a node of type JSXIdentifier
      node.name = this.accept(node.name, state);

      if (node.value) {
          // value is a node of type Literal
          node.value = this.accept(node.value, state);
      }
      return node;
  }

  visitSpreadElement(node, state) {
      // argument is a node of type Expression
      node.argument = this.accept(node.argument, state);
      return node;
  }

  visitJSXSpreadAttribute(node, state) {
      return node;
  }

  visitJSXElement(node, state) {
      // openingElement is a node of type JSXOpeningElement
      node.openingElement = this.accept(node.openingElement, state);

      node.children = node.children.map(function(ea) {
          // ea is of type Literal or JSXExpressionContainer or JSXElement
          return this.accept(ea, state);
      }, this);

      if (node.closingElement) {
          // closingElement is a node of type JSXClosingElement
          node.closingElement = this.accept(node.closingElement, state);
      }
      return node;
  }

};

//lang['class'].create(Rewriting.BaseVisitor, "Rewriting.RewriteVisitor",
export class RewriteVisitor extends BaseVisitor {

  constructor(registryIndex) {
      this.registryIndex = registryIndex;
  }

  /** Rewrite `node`; a function expression stays an expression wherever it occurs. */
  accept(node, rewriter) {
      return withJumpTarget(rewriter, jumpTarget(node), () => {
          const result = super.accept(node, rewriter);
          return result.type === 'ExpressionStatement' && functionExpressionTypes.includes(node.type) ? result.expression : result;
      });
  }

  visitSpreadElement(n, rewriter) {
      const value = this.accept(n.argument, rewriter);
      return {...n, argument: value.type === 'ExpressionStatement' ? value.expression : value};
  }

  /**
   * The optional chain `n` lowered link by link. With `deleting`, `n` is the operand of delete, which deletes its
   * last member unless the chain short-circuits and is true then. With `calling`, `n` ends with a member that a
   * call calls: its value is the pair [object, member], or undefined when the chain short-circuits.
   */
  visitChainExpression(n, rewriter, deleting = false, calling = false) {
      const sequence = expressions => rewriter.newNode('SequenceExpression', {expressions});
      const missing = rewriter.newNode('UnaryExpression', {operator: 'void', prefix: true, argument: rewriter.newNode('Literal', {value: 0})});
      const optional = (node, ref, result) => node.optional ? rewriter.newNode('ConditionalExpression', {
          test: rewriter.newNode('LogicalExpression', {operator: '||',
              left: rewriter.newNode('BinaryExpression', {operator: '===', left: ref, right: rewriter.newNode('Literal', {value: null})}),
              right: rewriter.newNode('BinaryExpression', {operator: '===', left: ref, right: missing})}),
          consequent: missing, alternate: result
      }) : result;
      // Lower each link around the rest of the chain so a skipped link skips keys,
      // arguments and later links. Keep original node indices for continuation resume.
      const chain = (node, next) => {
          if (node.type === 'MemberExpression') return chain(node.object, value => {
              const ref = rewriter.computationReference(node.object.astIndex);
              const target = {...node, optional: false, object: ref,
                  property: node.computed ? this.patternExpression(node.property, rewriter) : node.property};
              const member = deleting && node === n.expression
                  ? rewriter.newNode('UnaryExpression', {operator: 'delete', prefix: true, argument: target})
                  : rewriter.storeComputationResult(target, node.start, node.end, node.astIndex);
              return sequence([rewriter.storeComputationResult(value, node.object.start, node.object.end, node.object.astIndex, true),
                  optional(node, ref, next(member, ref))]);
          });
          // A member at the end of an optional chain in parentheses, like (o?.f), is called with its object. An optional
          // call continues the chain in parentheses, which short-circuits the same; another call starts this chain.
          const chainedMember = node.type === 'CallExpression' && node.callee.type === 'ChainExpression' && node.callee.expression.type === 'MemberExpression';
          if (chainedMember && !node.optional) return next(this.patternExpression(node, rewriter));
          if (node.type === 'CallExpression') return chain(chainedMember ? node.callee.expression : node.callee, (value, receiver) => {
              const ref = rewriter.computationReference(node.callee.astIndex);
              const call = this.visitCallExpression({...node, optional: false, calleeText: this.calleeText(node.callee),
                  callee: rewriter.newNode('MemberExpression', {object: ref, computed: false, property: rewriter.newNode('Identifier', {name: 'call'})}),
                  arguments: [receiver || rewriter.newNode('UnaryExpression', {operator: 'void', prefix: true, argument: rewriter.newNode('Literal', {value: 0})}),
                      ...node.arguments]
              }, rewriter);
              return sequence([rewriter.storeComputationResult(value, node.callee.start, node.callee.end, node.callee.astIndex, true),
                  optional(node, ref, next(call))]);
          });
          return next(this.patternExpression(node, rewriter));
      };
      const lowered = chain(n.expression, calling ? (member, object) => rewriter.newNode('ArrayExpression', {elements: [object, member]}) : result => result);
      return deleting ? rewriter.newNode('BinaryExpression', {operator: '!==', left: lowered, right: rewriter.newNode('Literal', {value: false})}) : lowered;
  }

  visitTemplateLiteral(n, rewriter) {
      // A substitution converts its value with toString: a resumed frame keeps the converted result.
      const result = {...n, expressions: n.expressions.map(expr => this.patternExpression(expr, rewriter))};
      return n.expressions.length ? rewriter.simpleStoreComputationResult(result, n.astIndex) : result;
  }

  visitForOfStatement(n, rewriter) {
      if (n.await) throw new Error('Async iteration requires an async iterator continuation');
      const declaration = n.left.type === 'VariableDeclaration' ? n.left : null;
      const left = declaration ? declaration.declarations[0].id : n.left;
      const lexical = declaration && declaration.kind !== 'var';
      const root = rewriter.lastFunctionScopeId(), parent = rewriter.scopes.length - 1;
      const right = this.accept(n.right, rewriter);
      if (lexical) {
          rewriter.enterScope();
          const scope = rewriter.scopes[rewriter.scopes.length - 1];
          scope.isBlockScope = true;
          rewriter.registerVars([left]);
      }
      const level = rewriter.scopes.length - 1;
      const valueName = '__forValue_' + n.astIndex;
      const target = this.target(left, rewriter);
      const body = this.accept(n.body, rewriter);
      const setup = lexical ? rewriter.lexicalScopeSetup(level, '__' + parent, n.astIndex, [[left.name, declaration.kind]]) : [];
      const initialize = lexical ? rewriter.newNode('CallExpression', {
          callee: {type: 'Identifier', name: '__initializeBinding'},
          arguments: [target.object, {type: 'Literal', value: left.name}, {type: 'Identifier', name: valueName}]
      }) : {type: 'AssignmentExpression', operator: '=', left: target, right: {type: 'Identifier', name: valueName}};
      const loop = parse('for (var ' + valueName + ' of []) { try {} catch (__forError) { __forError = __forError.isUnwindException ? __forError : new __lvGlobal.UnwindException(__forError); const __iterator = __lvComputed[' + JSON.stringify('__forOf_' + n.astIndex) + ']; __iterator.suspended = true; (__forError.iteratorsToClose || (__forError.iteratorsToClose = [])).push(__iterator); throw __forError; } }').body[0];
      loop.right = rewriter.newNode('CallExpression', {
          callee: {type: 'Identifier', name: '__forOf'},
          arguments: [right, {type: 'Identifier', name: '__lvComputed'}, {type: 'Literal', value: n.astIndex}]
      });
      const guarded = loop.body.body[0];
      guarded.block.body = [{type: 'ExpressionStatement', expression: initialize}, body];
      if (lexical) {
          guarded.handler.body.body.splice(1, 0, parse('__captureLexicalScope(__forError, __' + root + ', __' + level + ');').body[0]);
          rewriter.exitScope();
      }
      loop.body.body = [...setup, guarded];
      return {...loop, astIndex: n.astIndex};
  }

  visitAwaitExpression(n, rewriter) {
      rewriter.scopes[rewriter.lastFunctionScopeId()].hasAwait = true;
      return rewriter.newNode('CallExpression', {
          callee: rewriter.newNode('Identifier', {name: '__awaitValue'}),
          arguments: [this.accept(n.argument, rewriter), parse('(__lvSuspended = true, ' + n.astIndex + ')').body[0].expression],
          astIndex: n.astIndex
      });
  }

  visitProgram(n, rewriter) {
      return {
          start: n.start, end: n.end, type: 'Program',
          body: n.body.map(function(node) {
              // node is of type Statement
              return this.accept(node, rewriter);
          }, this),
          astIndex: n.astIndex
      };
  }        

  visitBlockStatement(n, rewriter) {
      const scope = arr.last(rewriter.scopes);
      const declarations = scope.functionBody === n ? [] : lexicalDeclarations(n.body);
      const functions = scope.functionBody === n ? [] : n.body.filter(node => node.type === 'FunctionDeclaration');
      const lexical = declarations.length || functions.length;
      const root = rewriter.lastFunctionScopeId();
      let level;
      if (lexical) {
          level = rewriter.enterScope({isBlockScope: true}) - 1;
          rewriter.registerVars(declarations.map(([name]) => ({name})).concat(functions.map(node => node.id)));
      }
      const result = {
          start: n.start, end: n.end, type: 'BlockStatement',
          body: n.body.map(function(node) {
              // node is of type Statement
              return this.accept(node, rewriter);
          }, this),
          astIndex: n.astIndex
      };
      if (!lexical) return result;
      const parent = '__' + (level - 1);
      // With scopes store their environment in the function's frame chain.
      const parentScope = rewriter.scopes[level - 1];
      const parentRef = parentScope.isWithScope ? '__' + root : parent;
      const preamble = rewriter.lexicalScopeSetup(level, parentRef, n.astIndex, declarations);
      if (n.body.some(node => node.type === 'VariableDeclaration' && node.kind !== 'var' && node.declarations.some(decl => decl.id.type !== 'Identifier')))
          preamble.push(...parse('let _initialize_' + level + ' = __initializationTarget(_' + level + ');').body);
      const initializers = this.functionInitializers(functions, rewriter);
      rewriter.exitScope();
      return {...result, body: [...preamble, ...initializers, rewriter.lexicalScopeGuard({...result}, root, level)]};
  }

  /** Statements that bind the function declarations `nodes` of a block in its scope at its start. */
  functionInitializers(nodes, rewriter) {
      return nodes.map(node => rewriter.newNode('ExpressionStatement', {
          expression: rewriter.newNode('AssignmentExpression', {operator: '=', left: rewriter.wrapVar(node.id.name),
              right: rewriter.rewriteFunctionDeclaration(node, this.registryIndex)})
      }));
  }

  visitSequenceExpression(n, rewriter) {
      return {
          start: n.start, end: n.end, type: 'SequenceExpression',
          expressions: n.expressions.map(function(node) {
              // node is of type Expression
              return this.accept(node, rewriter);
          }, this),
          astIndex: n.astIndex
      };
  }

  visitExpressionStatement(n, rewriter) {
      // expression is a node of type Expression
      var expr = this.accept(n.expression, rewriter);
      if (expr.type == 'ExpressionStatement')
          expr = expr.expression; // unwrap
      return {
          start: n.start, end: n.end, type: 'ExpressionStatement',
          expression: expr, astIndex: n.astIndex
      };
  }

  visitReturnStatement(n, rewriter) {
      // argument is a node of type Expression
      var arg = n.argument ?
          this.accept(n.argument, rewriter) : null;
      if (arg && arg.type == 'ExpressionStatement')
          arg = arg.expression; // unwrap
      const keys = completedTryStatements(rewriter, 'return');
      if (keys.length) arg = completionRecord(keys, '({returning: true})', arg);
      return {
          start: n.start, end: n.end, type: 'ReturnStatement',
          argument: arg, astIndex: n.astIndex
      };
  }

  visitForStatement(n, rewriter) {
      if (n.init && n.init.type === 'VariableDeclaration' && n.init.kind !== 'var') {
          const root = rewriter.lastFunctionScopeId(), parentLevel = rewriter.scopes.length - 1;
          const parent = rewriter.scopes[parentLevel].isBlockScope ? parentLevel : root;
          const level = rewriter.enterScope({isBlockScope: true}) - 1;
          const declarations = lexicalDeclarations([n.init]);
          rewriter.registerVars(n.init.declarations.map(decl => decl.id));
          const init = this.accept(n.init, rewriter);
          const test = n.test && this.accept(n.test, rewriter);
          const update = n.update && this.accept(n.update, rewriter);
          const body = this.accept(n.body, rewriter);
          // The native loop keeps a scope per iteration in __<level>. Its head runs inside the guard of its body, which
          // records that scope also when the frame unwinds from the init, the test or the update: the first iteration
          // runs the init, each further one copies the scope and runs the update, and each one then runs the test,
          // which can end the loop.
          const loop = parse('for (let __' + level + ' = __createLexicalScope(__' + parent + ', __lvComputed, ' + n.astIndex + ', ' + JSON.stringify(declarations) + '), _' + level + ' = __' + level + '[1], __lvNextIteration = false; ;) ' +
              '{ if (__lvNextIteration) { __' + level + ' = __cloneLexicalScope(__' + level + '); _' + level + ' = __' + level + '[1]; } else __lvNextIteration = true; }').body[0];
          if (n.init.declarations.some(decl => decl.id.type !== 'Identifier')) loop.init.declarations.splice(2, 0,
              rewriter.newVariable('_initialize_' + level, parse('__initializationTarget(_' + level + ')').body[0].expression));
          const head = loop.body.body[0];
          if (update) head.consequent.body.push(rewriter.newNode('ExpressionStatement', {expression: update}));
          head.alternate = rewriter.newNode('BlockStatement', {body: [head.alternate, init]});
          const exit = test && rewriter.newNode('IfStatement', {
              test: rewriter.newNode('UnaryExpression', {operator: '!', prefix: true, argument: test}),
              consequent: rewriter.newNode('BreakStatement', {label: null}), alternate: null});
          loop.body = rewriter.newNode('BlockStatement', {body: [rewriter.lexicalScopeGuard(
              rewriter.newNode('BlockStatement', {body: [head, ...(exit ? [exit] : []), body]}), root, level)]});
          loop.astIndex = n.astIndex;
          rewriter.exitScope();
          return loop;
      }
      // init is a node of type VariableDeclaration or Expression or null
      var init = n.init ? this.accept(n.init, rewriter) : null;
      if (init && init.type == 'ExpressionStatement') {
          init.expression.astIndex = init.astIndex;
          init = init.expression;
      }
      return {
          start: n.start, end: n.end, type: 'ForStatement', astIndex: n.astIndex,
          init: init,
          // test is a node of type Expression
          test: n.test ? this.accept(n.test, rewriter) : null,
          // update is a node of type Expression
          update: n.update ? this.accept(n.update, rewriter) : null,
          // body is a node of type Statement
          body: this.accept(n.body, rewriter)
      };
  }

  visitForInStatement(n, rewriter) {
      // left is a node of type VariableDeclaration
      // right is a node of type Expression
      // body is a node of type Statement
      // n.each has a specific type that is boolean
      // The loop visits the keys that __forIn collects from the object, which is evaluated once. Both engines
      // record the keys with the index of the current one under __forInKeys_<astIndex>.
      const lexical = n.left.type === 'VariableDeclaration' && n.left.kind !== 'var';
      const root = rewriter.lastFunctionScopeId(), parent = rewriter.scopes.length - 1;
      const right = this.accept(n.right, rewriter);
      if (lexical) { rewriter.enterScope({isBlockScope: true}); rewriter.registerVars(n.left.declarations.map(decl => decl.id)); }
      const level = rewriter.scopes.length - 1;
      const iteration = '__forIn_' + n.astIndex, key = iteration + '.keys[' + iteration + '.index]';
      let body = this.accept(n.body, rewriter);
      if (body.type !== 'BlockStatement') body = rewriter.newNode('BlockStatement', {body: [body]});
      if (lexical) {
          const declarations = lexicalDeclarations([n.left]);
          body = {type: 'BlockStatement', body: [...rewriter.lexicalScopeSetup(level, '__' + parent, n.astIndex, declarations),
              ...parse('__initializeBinding(_' + level + ', ' + JSON.stringify(declarations[0][0]) + ', ' + key + ');').body,
              rewriter.lexicalScopeGuard(body, root, level, '__forError')]};
          rewriter.exitScope();
      } else {
          const target = this.target(n.left.type === 'VariableDeclaration' ? n.left.declarations[0].id : n.left, rewriter);
          body.body.unshift(rewriter.newNode('ExpressionStatement', {expression: rewriter.newNode('AssignmentExpression', {
              operator: '=', left: target, right: parse(key).body[0].expression})}));
      }
      const loop = parse('for (var ' + iteration + ' = __forIn(null, __lvComputed, ' + n.astIndex + '); __forInNext(' + iteration + ');) {}').body[0];
      loop.init.declarations[0].init.arguments[0] = right;
      return {...loop, body, start: n.start, end: n.end, astIndex: n.astIndex};
  }

  visitDoWhileStatement(n, rewriter) {
      // body is a node of type Statement
      // test is a node of type Expression
      return {
          start: n.start, end: n.end, type: 'DoWhileStatement',
          test: this.accept(n.test, rewriter),
          body: this.accept(n.body, rewriter),
          astIndex: n.astIndex
      };
  }

  visitWhileStatement(n, rewriter) {
      // test is a node of type Expression
      // body is a node of type Statement
      return {
          start: n.start, end: n.end, type: 'WhileStatement',
          test: this.accept(n.test, rewriter),
          body: this.accept(n.body, rewriter),
          astIndex: n.astIndex
      };
  }

  visitIfStatement(n, rewriter) {
      // Since visitDebuggerStatement creates an if block,
      // make sure to wrap it in a block when it is the only statement
      var test = this.accept(n.test, rewriter),
          consequent = this.accept(n.consequent, rewriter),
          alternate = n.alternate;
      if (!rewriter.isStoredComputationResult(test)) {
          test = rewriter.storeComputationResult(test, n.test.start, n.test.end, n.test.astIndex);
      }
      if (n.consequent.type == 'DebuggerStatement')
          consequent = rewriter.newNode('BlockStatement', { body: [consequent] });
      if (alternate) {
          alternate = this.accept(alternate, rewriter);
          if (n.alternate.type == 'DebuggerStatement')
              alternate = rewriter.newNode('BlockStatement', { body: [alternate] });
      }
      return {
          start: n.start, end: n.end, type: 'IfStatement',
          test: test, consequent: consequent, alternate: alternate,
          astIndex: n.astIndex
      };
  }

  visitSwitchStatement(n, rewriter) {
      // discriminant is a node of type Expression
      var discriminant = this.accept(n.discriminant, rewriter);
      if (!rewriter.isStoredComputationResult(discriminant)) {
          // definitely capture state because it can be changed in switch cases (resume in case)
          discriminant = rewriter.storeComputationResult(discriminant,
              n.discriminant.start, n.discriminant.end, n.discriminant.astIndex);
      }
      // The cases share one block scope for their let, const and function declarations; the discriminant is outside of it.
      const statements = n.cases.flatMap(node => node.consequent);
      const declarations = lexicalDeclarations(statements), functions = statements.filter(node => node.type === 'FunctionDeclaration');
      const scoped = declarations.length || functions.length;
      const root = rewriter.lastFunctionScopeId();
      const level = scoped ? rewriter.enterScope({isBlockScope: true}) - 1 : undefined;
      if (scoped) rewriter.registerVars(declarations.map(([name]) => ({name})).concat(functions.map(node => node.id)));
      const result = {
          start: n.start, end: n.end, type: 'SwitchStatement',
          discriminant: discriminant,
          cases: n.cases.map(function(node) {
              // node is of type SwitchCase
              return this.accept(node, rewriter);
          }, this),
          astIndex: n.astIndex
      };
      if (!scoped) return result;
      const parentScope = rewriter.scopes[level - 1];
      const parentRef = parentScope.isWithScope ? '__' + root : '__' + (level - 1);
      const preamble = rewriter.lexicalScopeSetup(level, parentRef, n.astIndex, declarations);
      if (n.cases.some(node => node.consequent.some(node => node.type === 'VariableDeclaration' && node.kind !== 'var' &&
          node.declarations.some(decl => decl.id.type !== 'Identifier'))))
          preamble.push(...parse('let _initialize_' + level + ' = __initializationTarget(_' + level + ');').body);
      const initializers = this.functionInitializers(functions, rewriter);
      rewriter.exitScope();
      return rewriter.newNode('BlockStatement', {body: [...preamble, ...initializers,
          rewriter.lexicalScopeGuard(rewriter.newNode('BlockStatement', {body: [result]}), root, level)]});
  }

  visitSwitchCase(n, rewriter) {
      // test is a node of type Expression
      var test = null;
      if (n.test) {
          var test = this.accept(n.test, rewriter);
          if (test != null && !rewriter.isStoredComputationResult(test) && test.type != 'Literal') {
              // definitely capture state because it can be changed in cases' bodies (resume in case)
              test = rewriter.storeComputationResult(test,
                  n.test.start, n.test.end, n.test.astIndex);
          }
      }
      return {
          start: n.start, end: n.end, type: 'SwitchCase',
          test: test,
          consequent: n.consequent.map(function(node) {
              // node is of type Statement
              return this.accept(node, rewriter);
          }, this),
          source: n.source, astIndex: n.astIndex
      };
  }

  visitLabeledStatement(n, rewriter) {
      // A label is no variable reference; the interpreter keeps using the original node.
      return {
          start: n.start, end: n.end, type: 'LabeledStatement',
          label: {...n.label}, body: this.accept(n.body, rewriter),
          astIndex: n.astIndex
      };
  }

  visitBreakStatement(n, rewriter) {
      // label is a node of type Identifier
      return recordedJump(rewriter, {
          start: n.start, end: n.end, type: 'BreakStatement',
          label: n.label,
          astIndex: n.astIndex
      }, 'break', n.label?.name);
  }

  visitContinueStatement(n, rewriter) {
      // label is a node of type Identifier
      return recordedJump(rewriter, {
          start: n.start, end: n.end, type: 'ContinueStatement',
          label: n.label,
          astIndex: n.astIndex
      }, 'continue', n.label?.name);
  }

  visitDebuggerStatement(n, rewriter) {
      // do something to trigger the debugger
      var start = n.start, end = n.end, astIndex = n.astIndex;
      return rewriter.newNode('IfStatement', {
          // The option of the global lively.Config, read through __lvGlobal (see exception.js).
          test: parse('__lvGlobal.lively?.Config?.enableDebuggerStatements').body[0].expression,
          consequent: rewriter.newNode('BlockStatement', { body: [
              // __lvSuspended = true;
              rewriter.newNode('ExpressionStatement', {
                  expression: rewriter.newNode('AssignmentExpression', {
                      operator: '=',
                      left: rewriter.newNode('Identifier', { name: '__lvSuspended' }),
                      right: rewriter.newNode('Literal', { value: true })
                  })
              }),
              // __lvComputed[__lvLastNode = xx] = undefined;
              rewriter.newNode('ExpressionStatement', {
                  expression: rewriter.storeComputationResult(
                      rewriter.newNode('Identifier', { name: 'undefined' }), n.start, n.end, astIndex)
              }),
              // throw { toString: function() { return 'Debugger'; }, astIndex: xx };
              rewriter.newNode('ThrowStatement', {
                  argument: rewriter.newNode('CallExpression', {
                      callee: rewriter.newNode('Identifier', {name: '__debuggerSignal'}),
                      arguments: [rewriter.newNode('Literal', {value: astIndex})]
                  })
              })
          ]}),
          alternate: null
      });
  }

  visitFunctionDeclaration(n, rewriter) {
      // FunctionDeclarations are handled in registerDeclarations and at the start of their block; the declaration
      // advances the pc. Sloppy code assigns the function of a block to the variable of the function here.
      const advance = rewriter.lastNodeExpression(n.astIndex), level = rewriter.lastFunctionScopeId();
      if (!rewriter.scopes[level]?.annexBFunctions?.has(n)) return {type: 'ExpressionStatement', expression: advance};
      return {type: 'ExpressionStatement', expression: rewriter.newNode('SequenceExpression', {expressions: [advance,
          rewriter.newNode('AssignmentExpression', {operator: '=', right: rewriter.wrapVar(n.id.name), left: rewriter.newNode('MemberExpression', {
              object: rewriter.newNode('Identifier', {name: '_' + level}), property: rewriter.newNode('Identifier', {name: n.id.name}), computed: false})})]})};
  }

  visitArrowFunctionExpression(n, rewriter) {
    const result = this.visitFunctionExpression(n, rewriter);
    const wrapped = result.expression.right;
    const func = wrapped.arguments[3];
    // The generated try statement follows the directives of the body (see functionBody).
    const guard = func.body.body?.at(-1);
    if (!n.iteratorFrame && !n.nativeClosure) {
      func.type = 'ArrowFunctionExpression';
      func.expression = false;
      delete func.id;
      const call = guard.handler.body.body[1].expression;
      call.arguments[1] = rewriter.newNode('ArrayExpression', {elements: query.helpers.declIds(n.params)});
    }
    const captures = lexicalCaptures(n);
    if (captures.arguments && !n.iteratorFrame && !n.nativeClosure) {
        const scopeName = guard.block.body[0].declarations[4].id.name;
        guard.block.body.splice(2, 0, ...parse(scopeName + '.arguments = typeof arguments === "undefined" ? undefined : arguments;').body);
    }
    const properties = [];
    if (captures.this) properties.push('this: this');
    if (captures.arguments) properties.push('arguments: typeof arguments === "undefined" ? undefined : arguments');
    if (properties.length) wrapped.arguments.push(parse('({' + properties.join(', ') + '})').body[0].expression);
    return result;
  }

  visitFunctionExpression(n, rewriter) {
      // id is a node of type Identifier
      // each of n.params is of type Pattern
      // each of n.defaults is of type Expression (optional)
      // rest is a node of type Identifier (optional)
      // body is a node of type BlockStatement
      // n.generator has a specific type that is boolean
      // n.expression has a specific type that is boolean

      // FIXME: make astRegistry automatically use right namespace
      n.registryId = rewriter.registerAST(n);
      n._parentEntry = this.registryIndex;

      if (requiresIteratorFrame(n)) return rewriter.newNode('ExpressionStatement', {
          expression: rewriter.simpleStoreComputationResult(n === rewriter.rootFunction ? rewriter.wrapIteratorClosure(n) : rewriter.wrapIteratorFunction(n), n.astIndex), id: n.id
      });

      var start = n.start, end = n.end, astIndex = n.astIndex;
      if (n.id && n.id.name.substr(0, 12) == '_NO_REWRITE_') {
          return rewriter.newNode('ExpressionStatement', {
              expression: rewriter.storeComputationResult(n, n.start, n.end, astIndex),
              id: n.id
          });
      }

      rewriter.enterScope();
      // Arrow functions can have a single node as body:
      var body = n.body.type === "BlockStatement" ? n.body :
            {type: "BlockStatement", body: [{type: "ReturnStatement", argument: n.body}]},
          args = rewriter.registerVars(n.params), // arguments
          decls = rewriter.registerDeclarations(body, this, n.body.type === 'BlockStatement' ? n : {params: n.params, body}), // locals
          rewritten = this.accept(body, rewriter);
      rewriter.exitScope();
      var wrapped = rewriter.wrapClosure({
          start: n.start, end: n.end, type: 'FunctionExpression',
          body: rewriter.functionBody(n, rewritten, args, decls),
          id: n.id || null, params: rewriter.nativeParams(n), astIndex: n.astIndex
      }, rewriter.namespace, n.registryId);
      wrapped.astIndex = n.astIndex;
      wrapped = rewriter.newNode('ExpressionStatement', {
          expression: rewriter.simpleStoreComputationResult(wrapped, astIndex),
          id: n.id
      });
      return wrapped;
  }

  visitVariableDeclaration(n, rewriter) {
      // each of n.declarations is of type VariableDeclarator
      // n.kind is "var" or "let" or "const"
      var start = n.start, end = n.end, astIndex = n.astIndex;
      var decls = n.declarations.map(function(decl) {
          if (decl.id.type !== 'Identifier') {
              const previous = this.initializingPattern;
              this.initializingPattern = n.kind !== 'var';
              let target;
              try { target = this.accept(decl.id, rewriter); }
              finally { this.initializingPattern = previous; }
              let value = this.accept(decl.init, rewriter);
              if (value.type === 'ExpressionStatement') value = value.expression;
              value = rewriter.patternValue(decl.id, this.destructuredValue(decl.id, value, decl.init, decl.astIndex, rewriter));
              return rewriter.storeComputationResult({type: 'AssignmentExpression', operator: '=', left: target, right: value},
                  start, end, decl.astIndex, true);
          }
          if (n.kind !== 'var') {
              const target = this.target(decl.id, rewriter);
              const value = decl.init ? this.accept(decl.init, rewriter) : rewriter.newNode('Identifier', {name: 'undefined'});
              const call = rewriter.newNode('CallExpression', {
                  callee: rewriter.newNode('Identifier', {name: '__initializeBinding'}),
                  arguments: [target.object, rewriter.newNode('Literal', {value: decl.id.name}),
                      value.type === 'ExpressionStatement' ? value.expression : value]
              });
              return rewriter.storeComputationResult(call, start, end, decl.astIndex, true);
          }
          if (decl.init == null) { // no initialization, e.g. var x;
              // only advance the pc
              var node = rewriter.lastNodeExpression(decl.astIndex);
              node.right.astIndex = decl.id.astIndex; // fake astIndex for source mapping
              return node;
          }

          var value = this.accept(decl.init, rewriter);
          value = rewriter.newNode('AssignmentExpression', {
              left: this.target(decl.id, rewriter),
              operator: '=',
              right: value,
              astIndex: decl.astIndex
          });
          return rewriter.storeComputationResult(value, start, end, decl.astIndex, true);
      }, this);

      return rewriter.newNode('ExpressionStatement', {
          expression: decls.length == 1 ? decls[0] :
              rewriter.newNode('SequenceExpression', {expressions: decls}),
          astIndex: astIndex
      });
  }

  visitArrayExpression(n, rewriter) {
      // each of n.elements can be of type Expression
      return {
          start: n.start, end: n.end, type: 'ArrayExpression', astIndex: n.astIndex,
          elements: this.rewriteExpressionList(n.elements, rewriter)
      };
  }

  visitObjectExpression(n, rewriter) {
      // each.key of n.properties is of type node
      // each.value of n.properties is of type node
      // each.kind of n.properties is "init" or "get" or "set"
      if (n.properties.some(prop => prop.kind === 'get' || prop.kind === 'set')) {
          // __lvObject([[kind, key, value], ...]) defines the properties in order. Its accessors are closures of
          // this frame, as other function values are, so they stay debuggable after the object leaves the frame.
          const literal = value => rewriter.newNode('Literal', {value});
          return rewriter.newNode('CallExpression', {
              callee: rewriter.newNode('Identifier', {name: '__lvObject'}),
              arguments: [rewriter.newNode('ArrayExpression', {elements: n.properties.map(prop => {
                  if (prop.type === 'SpreadElement') return rewriter.newNode('ArrayExpression', {
                      elements: [literal('spread'), this.patternExpression(prop.argument, rewriter)]});
                  const name = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
                  const proto = prop.kind === 'init' && !prop.computed && !prop.shorthand && !prop.method && name === '__proto__';
                  return rewriter.newNode('ArrayExpression', {elements: [literal(proto ? 'proto' : prop.kind),
                      prop.computed ? this.patternExpression(prop.key, rewriter) : literal(name), this.patternExpression(prop.value, rewriter)]});
              })})],
              astIndex: n.astIndex
          });
      }
      return {
          start: n.start, end: n.end, type: 'ObjectExpression', astIndex: n.astIndex,
          properties: n.properties.map(function(prop) {
              // A spread copies with __lvCopy as the pending node: a getter that stops resumes the frame at the spread.
              if (prop.type === 'SpreadElement') return {...prop, argument: rewriter.newNode('CallExpression', {
                  callee: rewriter.newNode('Identifier', {name: '__lvCopy'}),
                  arguments: [this.patternExpression(prop.argument, rewriter), rewriter.newNode('ArrayExpression', {elements: []}),
                      rewriter.newNode('Identifier', {name: '__lvComputed'}), rewriter.newNode('SequenceExpression', {expressions: [
                          rewriter.lastNodeExpression(prop.astIndex), rewriter.newNode('Literal', {value: prop.astIndex})]})]})};
              var value = this.accept(prop.value, rewriter);
              var key = prop.key.type == 'Identifier' && !prop.computed ?
                  { // original identifier rule
                      start: prop.key.start, end: prop.key.end, type: 'Identifier',
                      name: prop.key.name, astIndex: prop.key.astIndex
                  } : this.accept(prop.key, rewriter);
              return {
                  type: "Property",
                  key: key,
                  value: (value.type == 'ExpressionStatement') ?
                      value.expression : // unwrap
                      value,
                  kind: prop.kind,
                  computed: !!prop.computed,
                  astIndex: prop.astIndex
              };
          }, this)
      };
  }

  visitAssignmentExpression(n, rewriter) {  // Set, ModifyingSet
      // n.operator is an AssignmentOperator enum:
      // "=" | "+=" | "-=" | "*=" | "/=" | "%=" | | "<<=" | ">>=" | ">>>=" | | "|=" | "^=" | "&=" | "**=" | "&&=" | "||=" | "??="
      // left is a node of type Expression
      // right is a node of type Expression
      var start = n.start, end = n.end, astIndex = n.astIndex;
      if (n.left.type === 'MemberExpression') return rewriter.storeComputationResult(this.memberUpdate(n, n.left, rewriter, current => {
          const right = this.patternExpression(n.right, rewriter);
          if (n.operator === '=') return right;
          const logical = ['&&=', '||=', '??='].includes(n.operator);
          return logical ? right : rewriter.newNode('BinaryExpression', {operator: n.operator.slice(0, -1), left: current, right});
      }), start, end, astIndex);
      var right = this.accept(n.right, rewriter);
      if (right.type == 'ExpressionStatement')
          right = right.expression; // unwrap
      if (['ObjectPattern', 'ArrayPattern'].includes(n.left.type)) right = this.destructuredValue(n.left, right, n.right, astIndex, rewriter);
      let assignment = {type: 'AssignmentExpression', operator: n.operator, left: this.target(n.left, rewriter), right};
      // A destructuring assignment has the value of its right side, which __lvPatternValue wraps.
      if (n.operator === '=' && patternShape(n.left)) assignment = rewriter.newNode('CallExpression', {
          callee: rewriter.newNode('Identifier', {name: '__lvDestructured'}),
          arguments: [{...assignment, right: rewriter.patternValue(n.left, right)}]});
      return rewriter.storeComputationResult(assignment, start, end, astIndex);
  }

  visitUpdateExpression(n, rewriter) {
      // n.operator is an UpdateOperator enum:
      // "++" | "--"
      // argument is a node of type Expression
      // n.prefix has a specific type that is boolean
      var start = n.start, end = n.end, astIndex = n.astIndex;
      if (n.argument.type === 'MemberExpression') return rewriter.storeComputationResult(
          this.memberUpdate(n, n.argument, rewriter), start, end, astIndex);
      return rewriter.storeComputationResult({
          type: 'UpdateExpression',
          argument: this.target(n.argument, rewriter),
          operator: n.operator, prefix: n.prefix
      }, start, end, astIndex);
  }

  /**
   * The assignment or update `n` of the member `target`, evaluated as JavaScript does with its getter and setter
   * as implicit calls that can stop: the object and key once, the current value as a read of `target` (except
   * for `=`), then the assigned value `value(current)`, which is recorded with the assignment as the pending
   * node before the setter runs. A logical assignment assigns only when its current value requires it. While the
   * setter runs, the assignment marks its key (see __lvAssigning).
   */
  memberUpdate(n, target, rewriter, value) {
      const node = (type, properties) => rewriter.newNode(type, properties), sequence = expressions => node('SequenceExpression', {expressions});
      const assign = (left, right) => node('AssignmentExpression', {operator: '=', left, right});
      const slot = name => node('MemberExpression', {object: node('Identifier', {name: '__lvComputed'}), property: node('Literal', {value: name}), computed: true});
      const result = slot('__setterResult_' + n.astIndex), setup = [];
      // Each evaluation of the assignment keeps its object and computed key in slots of their own, from which a frame
      // that resumes in it after they were evaluated takes them (see memberReference in interpreter.js).
      const objectSlot = () => slot('__assignObject_' + n.astIndex), keySlot = () => slot('__assignKey_' + n.astIndex);
      let object = assign(objectSlot(), this.patternExpression(target.object, rewriter));
      let key = target.computed ? assign(keySlot(), this.patternExpression(target.property, rewriter)) : node('Identifier', {name: target.property.name});
      if (n.operator !== '=') {
          // The read and the write use the object and key that were evaluated once.
          setup.push(object);
          object = objectSlot();
          if (target.computed) {
              setup.push(key);
              key = keySlot();
          }
      }
      const member = () => node('MemberExpression', {object, property: key, computed: target.computed});
      const current = rewriter.computationReference(target.astIndex);
      const read = assign(current, sequence([rewriter.lastNodeExpression(target.astIndex), member()]));
      const call = (name, args) => node('CallExpression', {callee: node('Identifier', {name}), arguments: args});
      const mark = target.computed ? keySlot() : target.property.type === 'PrivateIdentifier' ? node('Identifier', {name: 'undefined'}) : node('Literal', {value: target.property.name});
      const write = (recorded, assigned = result) => call('__lvAssigned', [assign(member(), sequence([assign(result, recorded),
          rewriter.lastNodeExpression(n.astIndex), call('__lvAssigning', [mark, assigned])]))]);
      if (n.type === 'UpdateExpression') {
          // ++ and -- convert the current value to a Number or BigInt.
          read.right.expressions[1] = node('CallExpression', {callee: node('Identifier', {name: '__lvToNumeric'}), arguments: [member()]});
          const one = node('Literal', {value: 1});
          const next = node('CallExpression', {callee: node('Identifier', {name: '__lvIncrement'}),
              arguments: [current, n.operator === '++' ? one : node('UnaryExpression', {operator: '-', prefix: true, argument: one})]});
          return sequence([...setup, read, n.prefix ? write(next) : write(current, next), result]);
      }
      if (n.operator === '=') return write(value());
      const logical = {'&&=': current, '||=': node('UnaryExpression', {operator: '!', prefix: true, argument: current}),
          '??=': node('BinaryExpression', {operator: '==', left: current, right: node('Literal', {value: null})})}[n.operator];
      if (logical) return sequence([...setup, read, node('ConditionalExpression', {test: logical, consequent: write(value(current)), alternate: current})]);
      return sequence([...setup, write(value(read))]);
  }

  visitUnaryExpression(n, rewriter) {
      // node.operator is an UnaryOperator enum:
      // "-" | "+" | "!" | "~" | "typeof" | "void" | "delete"
      // n.prefix has a specific type that is boolean
      // argument is a node of type Expression
      if (n.operator === 'delete' && n.argument.type === 'ChainExpression' && n.argument.expression.type === 'MemberExpression')
          return this.visitChainExpression(n.argument, rewriter, true);
      const result = {
          start: n.start, end: n.end, type: 'UnaryExpression',
          // delete removes the member itself, and typeof of an undeclared name does not throw.
          argument: n.operator === 'delete' || n.operator === 'typeof' && n.argument.type === 'Identifier'
            ? this.target(n.argument, rewriter) : this.accept(n.argument, rewriter),
          operator: n.operator, prefix: n.prefix,
          astIndex: n.astIndex
      };
      // Numeric coercion can invoke a rewritten valueOf without a CallExpression.
      return ['+', '-', '~'].includes(n.operator)
          ? rewriter.storeComputationResult(result, n.start, n.end, n.astIndex) : result;
  }

  visitBinaryExpression(n, rewriter) {
      // node.operator is an BinaryOperator enum:
      // "==" | "!=" | "===" | "!==" | | "<" | "<=" | ">" | ">=" | | "<<" | ">>" | ">>>" | | "+" | "-" | "*" | "/" | "%" | | "|" | "^" | "&" | "in" | | "instanceof" | ".."
      // left is a node of type Expression
      // right is a node of type Expression
      const result = {
          start: n.start, end: n.end, type: 'BinaryExpression',
          left: this.accept(n.left, rewriter),
          right: this.accept(n.right, rewriter),
          operator: n.operator, astIndex: n.astIndex
      };
      // in and instanceof throw a TypeError for a right side that is no object or no function: the expression is the
      // pending node after its operands.
      if (['in', 'instanceof'].includes(n.operator)) result.right = rewriter.pendingAfter(result.right, n.right.astIndex, n.astIndex);
      // An operator that converts its operands, with valueOf for instance, records its result for a resumed frame.
      return ['===', '!=='].includes(n.operator) ? result : rewriter.simpleStoreComputationResult(result, n.astIndex);
  }

  visitLogicalExpression(n, rewriter) {
      // n.operator is an LogicalOperator enum:
      // "||" | "&&"
      // left is a node of type Expression
      // right is a node of type Expression
      var left = this.accept(n.left, rewriter);
      if (left.type == 'ExpressionStatement')
          left = left.expression; // unwrap
      var right = this.accept(n.right, rewriter);
      if (right.type == 'ExpressionStatement')
          right = right.expression; // unwrap
      return {
          start: n.start, end: n.end, type: 'LogicalExpression',
          left: left, operator: n.operator, right: right, astIndex: n.astIndex
      };
  }

  visitConditionalExpression(n, rewriter) {
      // test is a node of type Expression
      // alternate is a node of type Expression
      // consequent is a node of type Expression
      var consequent = this.accept(n.consequent, rewriter);
      if (consequent.type == 'ExpressionStatement')
          consequent = consequent.expression; // unwrap;
      var alternate = this.accept(n.alternate, rewriter);
      if (alternate.type == 'ExpressionStatement')
          alternate = alternate.expression; // unwrap;
      return {
          start: n.start, end: n.end, type: 'ConditionalExpression',
          test: this.accept(n.test, rewriter), consequent: consequent,
          alternate: alternate, astIndex: n.astIndex
      };
  }

  rewriteExpressionList(nodes, rewriter) {
      return nodes.map(node => {
          if (!node) return null;
          let rewritten = this.accept(node, rewriter);
          if (rewritten.type === 'ExpressionStatement') rewritten = rewritten.expression;
          if (node.type === 'SpreadElement') {
              // Retain the expanded values, including for one-shot iterators, when a callee suspends. The spread is the
              // pending node while it iterates its value.
              rewritten = {...rewritten, argument: rewriter.storeComputationResult(rewriter.newNode('CallExpression', {
                  callee: rewriter.newNode('Identifier', {name: '__lvSpread'}),
                  arguments: [rewriter.pendingAfter(rewritten.argument, node.argument.astIndex, node.astIndex)]
              }), node.start, node.end, node.astIndex, true)};
          }
          return rewritten;
      });
  }

  visitNewExpression(n, rewriter) {
      // callee is a node of type Expression
      // each of n.arguments is of type Expression
      var start = n.start, end = n.end, astIndex = n.astIndex;
      let callee = this.accept(n.callee, rewriter);
      if (callee.type === 'ExpressionStatement') callee = callee.expression;
      // __lvConstruct(callee, [arguments], "callee"), see __lvCall in visitCallExpression.
      const args = this.rewriteExpressionList(n.arguments, rewriter);
      return rewriter.storeComputationResult({
          type: 'CallExpression', callee: {type: 'Identifier', name: '__lvConstruct'},
          arguments: [callee, {type: 'ArrayExpression', elements: args},
              this.calleeTextAtCall(n, [callee, ...args], rewriter)]
      }, start, end, astIndex);
  }

  /**
   * The callee text argument of the call or construction `n`: it records `n` as the pending node when evaluating
   * the rewritten `operands` (callee and arguments) records other nodes before the call.
   */
  calleeTextAtCall(n, operands, rewriter) {
      const text = {type: 'Literal', value: n.calleeText || this.calleeText(n.callee)};
      return operands.some(recordsProgress) ? rewriter.newNode('SequenceExpression', {expressions: [rewriter.lastNodeExpression(n.astIndex), text]}) : text;
  }

  /** The callee in the message of the TypeError for a callee that is not callable, as JavaScript engines write it. */
  calleeText(node) {
      if (node.type === 'Identifier') return node.name;
      if (node.type === 'ThisExpression') return 'this';
      if (node.type !== 'MemberExpression') return '(intermediate value)';
      const property = node.computed ? '[' + escodegen.generate(node.property, {format: {compact: true}}) + ']' : '.' + node.property.name;
      return property.length > 40 ? '(intermediate value)' : this.calleeText(node.object) + property;
  }

  visitCallExpression(n, rewriter) {
      // callee is a node of type Expression
      // each of n.arguments is of type Expression
      // A member at the end of an optional chain in parentheses, like (foo?.bar)(), is called with its object as receiver.
      const chainedMember = n.callee.type === 'ChainExpression' && n.callee.expression.type === 'MemberExpression';
      // The member of a method call records itself as the pending node before it reads the method, as a member
      // read does: a getter that stops resumes the frame at the member with its result.
      var start = n.start, end = n.end, astIndex = n.astIndex,
          thisIsBound = n.callee.type == 'MemberExpression', // like foo.bar();
          callee = chainedMember ? this.visitChainExpression(n.callee, rewriter, false, true)
            : thisIsBound ? this.memberReference(n.callee, rewriter) : this.accept(n.callee, rewriter);

      if (callee.type == 'ExpressionStatement') callee = callee.expression; // unwrap
      var args = this.rewriteExpressionList(n.arguments, rewriter),
          lastArg = arr.last(args),
          lastSpread = lastArg?.type === 'SpreadElement' ? lastArg : null;
      if (lastSpread) lastArg = lastSpread.argument;

      if (lastArg !== undefined) {
          const argument = lastSpread ? arr.last(n.arguments).argument : arr.last(n.arguments);
          if (rewriter.isPrefixStored(lastArg) && ['CallExpression', 'NewExpression'].includes(argument.type) && !argument.arguments.length) {
              // A call without arguments records itself as the pending node before it runs; its value records this call.
              lastArg = rewriter.newNode('SequenceExpression', {expressions: [lastArg, rewriter.lastNodeExpression(astIndex),
                  rewriter.computationReference(argument.astIndex)]});
          } else {
              if (rewriter.isPrefixStored(lastArg))
                  lastArg = lastArg.right; // unwrap
              // The value of the last argument records the call as the pending node.
              if (rewriter.isPostfixStored(lastArg)) lastArg.expressions[1] = rewriter.lastNodeExpression(astIndex);
              else {
                  const argumentIndex = arr.last(n.arguments).astIndex;
                  if (argumentIndex === undefined) lastArg = rewriter.inlineAdvancePC(lastArg, astIndex);
                  else {
                      lastArg = rewriter.storeComputationResult(lastArg, lastArg.start, lastArg.end, argumentIndex, true);
                      // patch astIndex to calls astIndex
                      lastArg.expressions[1] = rewriter.lastNodeExpression(astIndex);
                  }
              }
          }
          if (lastSpread) lastSpread.argument = lastArg;
          else args[args.length - 1] = lastArg;
      }

      if (lastArg === undefined && n.callee.type === 'MemberExpression' &&
          ['CallExpression', 'NewExpression'].includes(n.callee.object.type)) {
          // Evaluate a receiver such as values() before recording the pending next() call.
          const receiver = rewriter.storeComputationResult(callee.object, n.callee.object.start, n.callee.object.end, n.callee.object.astIndex, true);
          receiver.expressions[1] = rewriter.lastNodeExpression(astIndex);
          callee.object = receiver;
      }

      // Calls run through __lvCall(receiver, function, [arguments], "callee"), which records whether an
      // uninstrumented function runs (see __lvCall in exception.js). __lvMethod(object, key) reads a method
      // before the arguments. A function called by its name, also a variable of the rewrite scope, receives
      // undefined as receiver, not the scope object: a sloppy function takes the global object for it.
      // The chain of a chained member is [object, member], or undefined when it short-circuits, which no call takes.
      const reference = chainedMember ? [{type: 'SpreadElement', argument: {type: 'LogicalExpression', operator: '||', left: callee,
          right: parse('[void 0, void 0]').body[0].expression}}]
        : thisIsBound ? [{type: 'SpreadElement', argument: {type: 'CallExpression',
          callee: {type: 'Identifier', name: '__lvMethod'},
          arguments: [callee.object, callee.computed ? callee.property : {type: 'Literal', value: callee.property.name}]}}]
        : [{type: 'UnaryExpression', operator: 'void', prefix: true, argument: {type: 'Literal', value: 0}}, callee];
      // A direct eval keeps its call.
      var callNode = callee.type === 'Identifier' && callee.name === 'eval' ? {
          type: 'CallExpression', callee: callee,
          arguments: args, astIndex: astIndex
      } : {
          type: 'CallExpression', callee: {type: 'Identifier', name: '__lvCall'},
          arguments: [...reference, {type: 'ArrayExpression', elements: args},
              lastArg === undefined ? this.calleeTextAtCall(n, reference, rewriter) : {type: 'Literal', value: n.calleeText || this.calleeText(n.callee)}],
          astIndex: astIndex
      };
      if (lastArg === undefined)
          return rewriter.storeComputationResult(callNode, start, end, astIndex);
      else
          return rewriter.simpleStoreComputationResult(callNode, astIndex);
  }

  visitTaggedTemplateExpression(n, rewriter) {
      // A call of the tag with the template object of this site and the values of the substitutions.
      const result = this.visitCallExpression({...n, callee: n.tag, arguments: n.quasi.expressions}, rewriter), call = result.right;
      const args = call.callee.name === '__lvCall' ? call.arguments[call.arguments.length - 2].elements : call.arguments;
      args.unshift(parse('__lvTemplateObject(' + JSON.stringify(rewriter.namespace) + ', ' + this.registryIndex + ', ' + n.astIndex + ')').body[0].expression);
      return result;
  }

  visitMemberExpression(n, rewriter) {
      // A read of a member records its value for a resumed frame, which does not run its getter again.
      const member = this.memberReference(n, rewriter);
      return n.astIndex === undefined ? member : rewriter.simpleStoreComputationResult(member, n.astIndex);
  }

  /**
   * The rewritten `value` of the source node `node` that the destructuring `pattern` at `pendingIndex` takes apart,
   * with the destructuring as the pending node after the value. The value of an object pattern passes
   * __lvDestructurable, which throws the TypeError of the engine for null and undefined with the source of `node`.
   */
  destructuredValue(pattern, value, node, pendingIndex, rewriter) {
      if (pattern.type !== 'ObjectPattern') return rewriter.pendingAfter(value, node.astIndex, pendingIndex);
      const first = pattern.properties[0], key = first?.type === 'Property' && !first.computed ? first.key.name ?? String(first.key.value) : undefined;
      return rewriter.newNode('CallExpression', {callee: rewriter.newNode('Identifier', {name: '__lvDestructurable'}), arguments: [value,
          rewriter.inlineAdvancePC(rewriter.newNode('Literal', {value: this.calleeText(node)}), pendingIndex),
          ...(key === undefined ? [] : [rewriter.newNode('Literal', {value: key})])]});
  }

  /** The rewritten member, name or other target `n` of an assignment, an update, a pattern, delete or typeof. */
  target(n, rewriter) {
      return n.type === 'MemberExpression' ? this.memberReference(n, rewriter)
        : n.type === 'Identifier' ? this.reference(n, rewriter) : this.accept(n, rewriter);
  }

  /**
   * The member `n` as a reference that records itself as the pending node after its object and key: a getter
   * or setter that stops resumes the frame with its result at the member.
   */
  memberReference(n, rewriter) {
      const member = this.memberTarget(n, rewriter), pending = rewriter.lastNodeExpression(n.astIndex);
      // A member that the rewriter generates has no source node.
      if (n.astIndex === undefined) return member;
      if (!n.computed) return {...member, computed: true,
          property: rewriter.newNode('SequenceExpression', {expressions: [pending, rewriter.newNode('Literal', {value: n.property.name})]})};
      const key = recordsProgress(member.property) ? rewriter.computationReference(n.property.astIndex) : member.property;
      return {...member, property: rewriter.newNode('SequenceExpression', {expressions: [
          ...(key === member.property ? [] : [rewriter.newNode('AssignmentExpression', {operator: '=', left: key, right: member.property})]),
          pending, key]})};
  }

  /** The rewritten member `n` without recording it, as a callee or an assignment target. */
  memberTarget(n, rewriter) {
      // object is a node of type Expression
      // property is a node of type Identifier
      // n.computed has a specific type that is boolean
      var object = this.accept(n.object, rewriter),
          property = n.computed ?
              this.accept(n.property, rewriter) :
              { // original identifier rule
                  start: n.property.start, end: n.property.end, type: 'Identifier',
                  name: n.property.name, astIndex: n.property.astIndex
              };
      if (object.type == 'ExpressionStatement')
          object = object.expression;
      return {
          start: n.start, end: n.end, type: 'MemberExpression',
          object: object, property: property, computed: n.computed, astIndex: n.astIndex
      };
  }

  visitTryStatement(n, rewriter) {
      // block is a node of type BlockStatement
      // handler is a node of type CatchClause or null
      // finalizer is a node of type BlockStatement null
      // While a finally block runs, the computed values of the frame hold the completion that it delays, which a return,
      // break or continue (see completedTryStatements) or the exception records, as the interpreter records it: a stop
      // in the finally block, or in a function that it calls, resumes the frame with that completion.
      // The try statement receives the exceptions of its block when it has a catch clause, and those of its block and
      // catch clause when its finally block can replace them (see completesAbruptly): while they run, an exception
      // that leaves a try statement of their callees does not stop (see __lvExceptionStops). Otherwise an exception
      // that leaves the block or catch clause of a try statement with a finally block, and that stops, leaves its
      // finally blocks dormant and the frame at the throw, as the interpreter keeps an interpreted frame there.
      const key = n.finalizer && '__finally_' + n.astIndex, replaces = !!n.finalizer && completesAbruptly(n.finalizer);
      const caught = (rewriter.jumpTargets || []).some(target => target.catches);
      const blockTarget = {...key && {finally: key}, catches: !!n.handler || replaces}, handlerTarget = {...key && {finally: key}, catches: replaces};
      const stops = n.finalizer && !replaces && !caught ? parse('if (__lvExceptionStops(e)) { __lvSuspended = true; throw e; }').body : [];
      const rethrow = () => [...(key ? [rewriter.newNode('ExpressionStatement', {expression: completionRecord([key], '({hasError: true, error: e && e.isUnwindException ? e.error : e})')})] : []),
          rewriter.newNode('ThrowStatement', {argument: rewriter.newNode('Identifier', {name: 'e'})})];
      const rethrowingHandler = () => {
          const handler = this.accept(rewriter.newNode('CatchClause', {
              param: rewriter.newNode('Identifier', { name: 'e' }),
              body: rewriter.newNode('BlockStatement', { body: [] })
          }), rewriter);
          handler.body.body.push(...stops, ...rethrow());
          return handler;
      };
      // `__lvCatching(1); try { block } finally { __lvCatching(-1); }`
      const catchingRegion = block => rewriter.newNode('BlockStatement', {body: [...parse('__lvCatching(1);').body,
          rewriter.newNode('TryStatement', {block, handler: null, finalizer: rewriter.newNode('BlockStatement', {body: parse('__lvCatching(-1);').body})})]});
      var block = withJumpTarget(rewriter, blockTarget, () => this.accept(n.block, rewriter)),
          handler = n.handler,
          finalizer = n.finalizer,
          guardedHandlers;
      if (n.guardedHandlers) {
          guardedHandlers = n.guardedHandlers.map(function(node) {
              // node is of type CatchClause
              return this.accept(node, rewriter);
          }, this);
      }
      if (handler) {
          block = catchingRegion(block);
          handler = withJumpTarget(rewriter, handlerTarget, () => this.accept(handler, rewriter));
          handler.body.body.unshift(...parse('__closeIteratorsAfterCatch(' + handler.param.name + ');').body);
      } else handler = rethrowingHandler();

      if (finalizer) {
          // A try statement around this one records the exception that leaves its catch clause.
          if (n.handler) {
              block = rewriter.newNode('BlockStatement', {body: [{type: 'TryStatement', block, handler, guardedHandlers, finalizer: null}]});
              handler = rethrowingHandler();
              guardedHandlers = undefined;
          }
          if (replaces) block = catchingRegion(block);
          const record = '__lvComputed[' + JSON.stringify(key) + ']';
          block.body.unshift(...parse('delete ' + record + ';').body);
          finalizer = rewriter.newNode('BlockStatement', { body: [
              rewriter.newNode('IfStatement', {
                  test: rewriter.newNode('UnaryExpression', {
                      operator: '!', prefix: true,
                      argument: rewriter.newNode('Identifier', { name: '__lvSuspended' })
                  }),
                  consequent: rewriter.newNode('BlockStatement', {body: [...parse(record + ' = ' + record + ' || {};').body,
                      this.accept(finalizer, rewriter), ...parse('delete ' + record + ';').body]}),
                  alternate: null
              })
          ]});
      }

      return {
          start: n.start, end: n.end, type: 'TryStatement',
          block: block, handler: handler, finalizer: finalizer,
          guardedHandlers: guardedHandlers,
          astIndex: n.astIndex
      };
  }

  visitCatchClause(n, rewriter) {
      // param is a node of type Pattern, absent for a catch without binding
      // guard is a node of type Expression (optional)
      // body is a node of type BlockStatement
      // A catch clause without binding or with a destructuring pattern receives the error as __lvCaught.
      const named = n.param?.type === 'Identifier';
      var param = named ? obj.extend({}, n.param) : rewriter.newNode('Identifier', {name: '__lvCaught'}), // manually copy param without wrapping
          paramIndex = n.param?.astIndex,
          guard = n.guard ?  this.accept(n.guard, rewriter) : guard;
      // Each entry of a catch clause has its own scope (`let __N`), like a block: the catch clause that the rewriter
      // adds to a try statement without one records none.
      const recorded = n.astIndex !== undefined;
      var scopeIdx = rewriter.enterScope({isCatchScope: true, isBlockScope: recorded}) - 1,
          root = rewriter.lastFunctionScopeId(),
          catchParam = n.param ? rewriter.registerVars([n.param]) : [],
          pattern = n.param && !named ? this.accept(n.param, rewriter) : null,
          body = this.accept(n.body, rewriter);
      const error = named ? '_' + scopeIdx + '[' + JSON.stringify(param.name) + ']' : '__lvCaughtError';
      if (pattern) body.body.unshift(rewriter.newNode('ExpressionStatement', {
          expression: rewriter.newNode('AssignmentExpression', {operator: '=', left: pattern,
              right: rewriter.patternValue(n.param, rewriter.newNode('Identifier', {name: error}))})
      }));
      const statements = [
          // let _xx = { 'e': e.isUnwindExpression ? e.error : e };
          ...(named ? [rewriter.createCatchScope(param.name)] : parse('let _' + scopeIdx + ' = {}, __lvCaughtError = __lvCaught && __lvCaught.isUnwindException ? __lvCaught.release() : __lvCaught;').body),
          // A control signal passes the catch clause unless the global lively.Config, read through __lvGlobal (see
          // exception.js), has the option loadRewrittenCode.
          rewriter.newNode('IfStatement', {
              test: parse('__isControlSignal(' + error + ') && !__lvGlobal.lively?.Config?.loadRewrittenCode').body[0].expression,
              // A stop keeps the finally blocks of the frame dormant.
              consequent: rewriter.newNode('BlockStatement', {body: [
                  ...parse('__lvSuspended = true;').body,
                  rewriter.newNode('ThrowStatement', {argument: rewriter.newNode('Identifier', { name: param.name })})
              ]}),
              alternate: null
          }),
          // __lvLastNode = xx;
          ...(paramIndex !== undefined ? [rewriter.newNode('ExpressionStatement', {expression: rewriter.lastNodeExpression(paramIndex)})] : [])
      ];
      if (recorded) {
          // let __xx = [__lvComputed, _xx, __parent, astIndex]; an unwind out of the body records it as the scope of the frame.
          const parentScope = rewriter.scopes[scopeIdx - 1];
          statements.push(...parse('let __' + scopeIdx + ' = [__lvComputed, _' + scopeIdx + ', __' + (parentScope.isWithScope ? root : scopeIdx - 1) + ', ' + n.astIndex + '];').body,
              rewriter.lexicalScopeGuard(body, root, scopeIdx));
      } else statements.push(...body.body);
      if (rewriter.scopes[rewriter.lastFunctionScopeId()].hasAwait) {
          statements.unshift(...parse('if (' + param.name + '?.isUnwindException && __isControlSignal(' + param.name + '.error) && ' + param.name + '.error.reason === "await") { __lvSuspended = true; throw ' + param.name + '; }').body);
      }
      rewriter.exitScope();
      return {
          start: n.start, end: n.end, type: 'CatchClause',
          param: param, guard: guard, body: {...body, body: statements}, astIndex: n.astIndex
      };
  }

  visitThrowStatement(n, rewriter) {
      // The statement is the pending node before and after its argument, as the interpreter stops at it.
      let argument = this.accept(n.argument, rewriter);
      if (argument.type === 'ExpressionStatement') argument = argument.expression;
      return {
          start: n.start, end: n.end, type: 'ThrowStatement',
          argument: rewriter.inlineAdvancePC(rewriter.pendingAfter(argument, n.argument.astIndex, n.astIndex), n.astIndex),
          astIndex: n.astIndex
      };
  }

  /**
   * A read of the name `n`. A name that no scope of the rewritten code declares, a global or an undeclared one, records
   * itself as the pending node before the read, which throws a ReferenceError where the name is undeclared.
   */
  visitIdentifier(n, rewriter) {
      const node = this.reference(n, rewriter);
      return node.type === 'Identifier' && n.astIndex !== undefined && !plainNames.has(n.name) ? rewriter.inlineAdvancePC(node, n.astIndex) : node;
  }

  /** The name `n` as a reference, which an assignment, a declaration and typeof take, and a read. */
  reference(n, rewriter) {
      var node = rewriter.wrapVar(n.name);
      if (this.initializingPattern) node.object = rewriter.newNode('Identifier', {name: '_initialize' + node.object.name});
      node.astIndex = n.astIndex;
      return node;
  }

  /**
   * Each property of the object pattern `n` records itself as the pending node after its key, before it reads its
   * value, and so does its rest element, through the key of its target, before the copy: a getter that stops resumes
   * the frame at its property with its result (see bindPattern in interpreter.js). A computed key records its value.
   */
  visitObjectPattern(n, rewriter) {
      return {...n, properties: n.properties.map(prop => {
          if (prop.type === 'RestElement') {
              const rest = this.accept(prop, rewriter), target = rest.argument;
              if (target.type !== 'MemberExpression' || target.computed) return rest;
              return {...rest, argument: {...target, computed: true, property: rewriter.newNode('SequenceExpression', {expressions: [
                  rewriter.lastNodeExpression(prop.astIndex), rewriter.newNode('Literal', {value: target.property.name})]})}};
          }
          const pending = rewriter.lastNodeExpression(prop.astIndex), sequence = expressions => rewriter.newNode('SequenceExpression', {expressions});
          const key = !prop.computed ? sequence([pending, prop.key.type === 'Identifier' ? rewriter.newNode('Literal', {value: prop.key.name}) : custom.copy(prop.key)])
            : sequence([rewriter.newNode('AssignmentExpression', {operator: '=', left: rewriter.computationReference(prop.key.astIndex),
                right: this.patternExpression(prop.key, rewriter)}), pending, rewriter.computationReference(prop.key.astIndex)]);
          return {...prop, shorthand: false, computed: true, key, value: this.target(prop.value, rewriter)};
      })};
  }

  visitArrayPattern(n, rewriter) { return {...n, elements: n.elements.map(node => node && this.target(node, rewriter))}; }

  visitRestElement(n, rewriter) { return {...n, argument: this.target(n.argument, rewriter)}; }

  visitAssignmentPattern(n, rewriter) {
      return {...n, left: this.target(n.left, rewriter), right: rewriter.patternValue(n.left, this.patternExpression(n.right, rewriter))};
  }

  patternExpression(n, rewriter) {
      const previous = this.initializingPattern;
      this.initializingPattern = false;
      try { const result = this.accept(n, rewriter); return result.type === 'ExpressionStatement' ? result.expression : result; }
      finally { this.initializingPattern = previous; }
  }

  visitWithStatement(n, rewriter) {
      // object is a node of type Expression
      // body is a node of type Statement
      var scopeIdx = rewriter.enterScope({ isWithScope: true }) - 1,
          lastFnScopeIdx = rewriter.lastFunctionScopeId(),
          block = this.accept(n.body, rewriter);
      rewriter.exitScope();
      if (block.type != 'BlockStatement')
          block = rewriter.newNode('BlockStatement', { body: [ block ] });

      block.body.unshift(
          // var _xx+1 = withObject;
          rewriter.newNode('VariableDeclaration', {
              kind: 'var',
              declarations: [
                  rewriter.newVariable('_' + scopeIdx, this.accept(n.object, rewriter))
              ]
          }),
          // __xx = [__lvComputed, _xx+1, __xx];
          rewriter.newNode('ExpressionStatement', {
              expression: rewriter.newNode('AssignmentExpression', {
                  operator: '=',
                  left: rewriter.newNode('Identifier', { name: '__' + lastFnScopeIdx }),
                  right: rewriter.newNode('ArrayExpression', { elements: [
                      rewriter.newNode('Identifier', { name: '__lvComputed' }),
                      rewriter.newNode('Identifier', { name: '_' + scopeIdx }),
                      rewriter.newNode('Identifier', { name: '__' + lastFnScopeIdx })
                  ]})
              })
          })
      );
      block.body.push(
          // __xx = __xx[2];
          rewriter.newNode('ExpressionStatement', {
              expression: rewriter.newNode('AssignmentExpression', {
                  operator: '=',
                  left: rewriter.newNode('Identifier', { name: '__' + lastFnScopeIdx }),
                  right: rewriter.newNode('MemberExpression', {
                      object: rewriter.newNode('Identifier', { name: '__' + lastFnScopeIdx }),
                      property: rewriter.newNode('Literal', { value: 2 }),
                      computed: true
                  })
              })
          })
      );

      return block;
  }

};

class RecordingVisitor extends RewriteVisitor {

  constructor(registryIndex) {
      this.registryIndex = registryIndex;
  }

  visitCallExpression(n, rewriter) {
      // callee is a node of type Expression
      // each of n.arguments is of type Expression
      var start = n.start, end = n.end, astIndex = n.astIndex,
          thisIsBound = n.callee.type == 'MemberExpression', // like foo.bar();
          callee = this.accept(n.callee, rewriter);

      if (callee.type == 'ExpressionStatement') callee = callee.expression; // unwrap
      var args = n.arguments.map(function(n) {
          var n = this.accept(n, rewriter);
          n = n.type == 'ExpressionStatement' ? n.expression : /*unwrap*/ n;
          return rewriter.storeComputationResult(n, n.start, n.end, n.astIndex, true)
      }, this);

      if (!thisIsBound && rewriter.isWrappedVar(callee)) {
          // something like "foo();" when foo is in rewrite scope.
          // we can't just rewrite it as _123['foo']()
          // as this would bind this to the scope object. Instead we ensure
          // that .call is used for invocation
          callee = {
              type: 'MemberExpression',
              computed: false,
              property: {name: "call", type: "Identifier"},
              object: callee
          }
          args.unshift({type: 'Identifier', name: '__lvGlobal'});
      }

      var callNode = {
          type: 'CallExpression', callee: callee,
          arguments: args, astIndex: astIndex
      };

      return rewriter.storeComputationResult(callNode, start, end, astIndex, true);
  }

  visitBinaryExpression($super, n, rewriter) {
      return rewriter.storeComputationResult(
          $super(n, rewriter), n.start, n.end, n.astIndex, true);
  }

  visitMemberExpression($super, n, rewriter) {
      var rewritten = $super(n, rewriter);
      return rewritten.computed ?
          rewriter.storeComputationResult(
              rewritten, rewritten.start, rewritten.end, rewritten.astIndex, true) :
          rewritten;
  }

  visitExpressionStatement($super, n, rewriter) {
      // expression is a node of type Expression
      var expr = $super(n, rewriter);
      expr = expr.expression; // unwrap
      expr = rewriter.storeComputationResult(
          expr, expr.start, expr.end, expr.astIndex, true);
      return {
          start: n.start, end: n.end, type: 'ExpressionStatement',
          expression: expr, astIndex: n.astIndex
      };
  }


  // visitReturnStatement($super, n, rewriter) {
  //     var rewritten = $super(n, rewriter);
  //     var arg = rewritten.argument;
  //     if (arg) {
  //       if (arg && arg.type == 'ExpressionStatement')
  //           arg = arg.expression;
  //       arg = rewriter.storeComputationResult(
  //         arg,arg.start,arg.end,arg.astIndex, true);
  //     }
  //     // argument is a node of type Expression
  //     var arg = n.argument ?
  //         this.accept(n.argument, rewriter) : null;
  //     if (arg && arg.type == 'ExpressionStatement')
  //         arg = arg.expression;

  //     arg = rewriter.storeComputationResult(
  //       arg,arg.start,arg.end,arg.astIndex, true);

  //     return {
  //         start: n.start, end: n.end, type: 'ReturnStatement',
  //         argument: arg, astIndex: n.astIndex
  //     };
  // }
};
