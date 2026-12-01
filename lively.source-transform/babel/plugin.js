/* global require,global */
import _t from '@babel/types';
import _babel from '@babel/core';
import _systemjsTransform from '@babel/plugin-transform-modules-systemjs';
import _dynamicImport from '@babel/plugin-proposal-dynamic-import';
import { arr, Path } from 'lively.lang';
import { query } from 'lively.ast';
import { topLevelFuncDecls } from 'lively.ast/lib/visitors.js';
import { classToFunctionTransformBabel } from 'lively.classes';
import { bindsClassNameInBody, classDebugBindings } from 'lively.classes/class-to-function-transform.js';
import { getGlobal } from 'lively.vm/lib/util.js';
import { declarationWrapperCall, annotationSym, assignExpr, varDeclOrAssignment, transformPattern, generateUniqueName, varDeclAndImportCall, importCallStmt, shouldDeclBeCaptured, importCall, exportCallStmt, exportFromImport, additionalIgnoredDecls, additionalIgnoredRefs } from './helpers.js';

function cjsDefault (module, expectedProperty, requireName) {
  let value = module;
  const hasExpected = candidate => {
    if (typeof candidate === 'function') return true;
    if (!expectedProperty) return true;
    if (candidate?.[expectedProperty] != null) return true;
    const canonicalName = expectedProperty[0].toLowerCase() + expectedProperty.slice(1);
    return candidate?.[canonicalName] != null;
  };
  while (value && typeof value === 'object' && !hasExpected(value) && 'default' in value) {
    value = value.default;
  }
  if (!hasExpected(value) && requireName && isNodeSystem(globalThis.System) && globalThis.System?._nodeRequire) {
    value = globalThis.System._nodeRequire(requireName);
    while (value && typeof value === 'object' && !hasExpected(value) && 'default' in value) {
      value = value.default;
    }
  }
  return value;
}

function babelTypes (types, fallbackTypes) {
  const target = types && (typeof types === 'object' || typeof types === 'function') ? types : {};
  return new Proxy(target, {
    get (target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      const fallback = globalThis.babel?.types || globalThis.babel?.default?.types || fallbackTypes;
      if (typeof property === 'string' && /^[A-Z]/.test(property) && typeof value !== 'function') {
        const canonicalName = property[0].toLowerCase() + property.slice(1);
        const canonical = Reflect.get(target, canonicalName, receiver);
        if (typeof canonical === 'function') return canonical;
        if (typeof fallback?.[property] === 'function') return fallback[property];
        if (typeof fallback?.[canonicalName] === 'function') return fallback[canonicalName];
      }
      if (typeof value !== 'function' && typeof fallback?.[property] === 'function') return fallback[property];
      return value;
    }
  });
}

const babel = cjsDefault(_babel, 'parse');
const t = babelTypes(cjsDefault(_t, 'Identifier'), babel?.types);
const systemjsTransform = cjsDefault(_systemjsTransform, 'visitor', '@babel/plugin-transform-modules-systemjs');
const dynamicImport = cjsDefault(_dynamicImport, 'visitor', '@babel/plugin-proposal-dynamic-import');

export function babel_parse (source) {
  return babel.parse(source).program.body;
}

export const defaultDeclarationWrapperName = 'lively.capturing-declaration-wrapper';
export const defaultClassToFunctionConverter = t.Identifier('initializeES6ClassForLively');

function varDecl (name, init = null, kind = 'var') {
  if (typeof name === 'string') name = t.Identifier(name);
  return t.VariableDeclaration(kind, [t.VariableDeclarator(name, init)]);
}

function getVarDecls (scope) {
  return new Set(Object.values(scope.bindings).filter(decl => decl.kind !== 'module' && decl.kind !== 'hoisted').map(m => m.path.parentPath).filter(node => node.type === 'VariableDeclaration'));
}

export const babelNodes = {
  member: t.MemberExpression,
  property: t.ObjectProperty,
  property: (kind, key, val) => t.ObjectProperty(key, val),
  varDecl,
  parse: src => babel.parse(src).program,
  assign: t.AssignmentExpression,
  assignPattern: t.AssignmentPattern,
  id: t.Identifier,
  block: t.BlockStatement,
  literal: (v) => typeof v === 'string' ? t.StringLiteral(v) : t.NumericLiteral(v),
  forInStmt: t.ForInStatement,
  continueStmt: t.ContinueStatement,
  objectLiteral: t.ObjectExpression,
  objectProperty: t.ObjectProperty,
  declareVariable: t.DeclareVariable,
  logicalExpr: t.LogicalExpression,
  exportNamedDeclaration: t.ExportNamedDeclaration,
  exportSpecifier: t.ExportSpecifier,
  ifStmt: t.IfStatement,
  funcExpr: t.FunctionExpression,
  arrowFuncExpr: t.ArrowFunctionExpression,
  sqncExpr: t.SequenceExpression,
  exprStmt: t.ExpressionStatement,
  unaryExpr: t.UnaryExpression,
  updateExpr: t.UpdateExpression,
  awaitExpr: t.AwaitExpression,
  conditional: t.ConditionalExpression,
  binaryExpr: t.BinaryExpression,
  funcCall: t.CallExpression,
  arrayExpr: t.ArrayExpression,
  returnStmt: t.ReturnStatement,
  exportDefaultDecl: t.ExportDefaultDeclaration
};

function processInlineCodeTransformOptions (path, options) {
  if (!path.node.comments) return options;
  let livelyComment = path.node.comments.map(ea => ea.value).find(v => v?.startsWith('lively.vm '));
  if (!livelyComment) return options;
  try {
    let inlineOptions = eval('({' + livelyComment.slice('lively.vm '.length) + '});');
    return Object.assign(options, inlineOptions);
  } catch (err) { return options; }
}

function sanitizeOptions (options) {
  options = {
    ignoreUndeclaredExcept: null,
    includeRefs: null,
    excludeRefs: (options && options.exclude) || [],
    includeDecls: null,
    excludeDecls: (options && options.exclude) || [],
    es6ExportFuncId: null,
    es6ImportFuncId: null,
    captureObj: t.Identifier('__rec'),
    captureImports: true,
    moduleExportFunc: t.Identifier(options && options.es6ExportFuncId || '_moduleExport'),
    moduleImportFunc: t.Identifier(options && options.es6ImportFuncId || '_moduleImport'),
    declarationWrapper: undefined,
    classTransform: (parsed) => parsed,
    ...options
  };

  return options;
}

function wrapInStartEndCall (path, options, parsed) {
  // Wraps a piece of code into two function calls: One before the first
  // statement and one after the last. Also wraps the entire thing into a try /
  // catch block. The end call gets the result of the last statement (if it is
  // something that returns a value, i.e. an expression) passed as the second
  // argument. If an error occurs the end function is called with an error as
  // first parameter
  // Why? This allows to easily track execution of code, especially for
  // asynchronus / await code!
  // Example:
  // stringify(wrapInStartEndCall("var y = x + 23; y"))
  // // generates code
  // try {
  //     __start_execution();
  //     __lvVarRecorder.y = x + 23;
  //     return __end_execution(null, __lvVarRecorder.y);
  // } catch (err) {
  //     return __end_execution(err, undefined);
  // }

  const outerBody = [];
  const isProgram = parsed.type === 'Program';
  const funcDecls = topLevelFuncDecls(parsed);
  let startFuncNode = options.startFuncNode || t.Identifier('__start_execution');
  let endFuncNode = options.endFuncNode || t.Identifier('__end_execution');
  if (typeof startFuncNode == 'string') startFuncNode = babel.parse(startFuncNode).program.body[0].expression;
  if (typeof endFuncNode == 'string') endFuncNode = babel.parse(endFuncNode).program.body[0].expression;

  // 1. Hoist func decls outside the actual eval start - end code. The async /
  // generator transforms require this!
  funcDecls.forEach(({ node, path }) => {
    Path(path).set(parsed, t.ExpressionStatement(node.id));
    outerBody.push(node);
  });

  // 2. add start-eval call
  path.pushContainer('body', t.ExpressionStatement(t.CallExpression(startFuncNode, [])));

  // 3. if last statement is an expression, transform it so we can pass it to
  // the end-eval call, replacing the original expression. If it's a
  // non-expression we record undefined as the eval result
  const last = arr.last(path.get('body'));
  if (last.node.type === 'ExpressionStatement') {
    last.remove();
    path.pushContainer('body', t.ExpressionStatement(t.CallExpression(endFuncNode, [t.Identifier('null'), last.expression])));
  } else if (last.node.type === 'VariableDeclaration' && arr.last(last.node.declarations).id.type === 'Identifier') {
    path.pushContainer('body', t.ExpressionStatement(t.CallExpression(endFuncNode, [t.Identifier('null'), arr.last(last.declarations).id])));
  } else {
    path.pushContainer('body', t.ExpressionStatement(t.CallExpression(endFuncNode, [t.Identifier('null'), t.Identifier('undefined')])));
  }

  // 4. Wrap that stuff in a try stmt
  outerBody.push(
    t.TryStatement(
      t.BlockStatement(path.node.body),
      t.CatchClause(t.Identifier('err'), null,
        t.BlockStatement([t.ExpressionStatement(t.CallExpression(endFuncNode, [t.Identifierd('err'), t.Identifier('undefined')]))])
      )));

  path.replaceWith(isProgram ? t.Program(outerBody) : t.BlockStatement(outerBody));
}

function analyzeParsed (path, options, footer, header) {
  const undeclaredSet = new Set(Object.keys(path.scope.globals));
  path.scope.traverse(path.scope.block, {
    'ForInStatement|ForOfStatement' (loopPath) {
      if (loopPath.node.left.type === 'VariableDeclaration') return;
      for (const target of extractAssignedIdentifiers(loopPath.get('left'), p => !p.scope.getBinding(p.node.name))) {
        undeclaredSet.add(target.node.name);
      }
    }
  });
  const undeclaredNames = Array.from(undeclaredSet);
  const varDecls = getVarDecls(path.scope);
  const catches = [];

  if (options.footer) footer.push(...babel.parse(options.footer).program.body);
  if (options.header) header.push(...babel.parse(options.header).program.body);

  // "ignoreUndeclaredExcept" is null if we want to capture all globals in the toplevel scope
  // if it is a list of names we will capture all refs with those names
  if (options.ignoreUndeclaredExcept) {
    options.excludeRefs = arr.withoutAll(undeclaredNames, options.ignoreUndeclaredExcept).concat(options.excludeRefs);
    options.excludeDecls = arr.withoutAll(undeclaredNames, options.ignoreUndeclaredExcept).concat(options.excludeDecls);
  }

  options.excludeRefs = options.excludeRefs.concat(options.captureObj.name);
  options.excludeDecls = options.excludeDecls.concat(options.captureObj.name);

  // 2. find those var declarations that should not be rewritten. we
  // currently ignore var declarations in for loops and the error parameter
  // declaration in catch clauses. Also es6 import / export declaration need
  // a special treatment
  // DO NOT rewrite exports like "export { foo as bar }" => "export { _rec.foo as bar }"
  // as this is not valid syntax. Instead we add a var declaration using the
  // recorder as init for those exports later
  options.excludeRefs = options.excludeRefs.concat(additionalIgnoredRefs({ varDecls, catches }, options));
  options.excludeDecls = options.excludeDecls.concat(additionalIgnoredDecls({ varDecls, catches }, options));

  if (options.es6ExportFuncId) {
    options.excludeRefs.push(options.es6ExportFuncId);
    options.excludeRefs.push(options.es6ImportFuncId);
  }

  return options;
}

function extractAssignedIdentifiers (targetPath, predicate, result = []) {
  if (!targetPath?.node) return result;
  const { type } = targetPath.node;
  if (type === 'Identifier') {
    if (predicate(targetPath)) result.push(targetPath);
  } else if (type === 'ObjectPattern') {
    for (const prop of targetPath.get('properties')) {
      if (prop.isRestElement()) extractAssignedIdentifiers(prop.get('argument'), predicate, result);
      else extractAssignedIdentifiers(prop.get('value'), predicate, result);
    }
  } else if (type === 'ArrayPattern') {
    for (const elem of targetPath.get('elements')) {
      extractAssignedIdentifiers(elem, predicate, result);
    }
  } else if (type === 'AssignmentPattern') {
    extractAssignedIdentifiers(targetPath.get('left'), predicate, result);
  } else if (type === 'RestElement') {
    extractAssignedIdentifiers(targetPath.get('argument'), predicate, result);
  }
  return result;
}

function getRefs (scope, options) {
  const bindings = Object.values(scope.bindings);
  const globalRefs = [];
  scope.traverse(scope.block, {
    AssignmentExpression (path) {
      for (const target of extractAssignedIdentifiers(path.get('left'), p => scope.globals[p.node.name] && !p.scope.getBinding(p.node.name))) {
        globalRefs.push(target.node);
      }
    },
    'ForInStatement|ForOfStatement' (path) {
      if (path.node.left.type === 'VariableDeclaration') return;
      for (const target of extractAssignedIdentifiers(path.get('left'), p => !p.scope.getBinding(p.node.name))) {
        globalRefs.push(target.node);
      }
    },
    ReferencedIdentifier (path) {
      if (scope.globals[path.node.name] && !path.scope.getBinding(path.node.name)) {
        globalRefs.push(path.node);
      }
    }
  });
  const exportRe = /ExportDefaultDeclaration|ExportNamedDeclaration|ExportSpecifier/;
  return bindings.map(binding =>
    binding.referencePaths
      .filter(path => !path.parentPath.type.match(exportRe) && !path.type.match(exportRe))
      .concat(
        binding.constantViolations
          .filter(path => path.type === 'AssignmentExpression' ||
            ((path.type === 'ForInStatement' || path.type === 'ForOfStatement') && path.node.left.type !== 'VariableDeclaration'))
          .flatMap(path => extractAssignedIdentifiers(
            path.get('left'),
            p => p.node.name === binding.identifier.name && p.scope.getBinding(p.node.name) === binding
          ))
      ))
    .flat().map(m => m.node).concat(globalRefs).filter(ref => !options?.excludeRefs.includes(ref.name));
}

function es6ModuleTransforms (path, options) {
  let moduleId;
  path.traverse({
    ExportNamedDeclaration (path) {
      const stmt = path.node;
      if (stmt.source) {
        moduleId = stmt.source;
        path.insertAfter(stmt.specifiers.map(specifier => t.ExpressionStatement(
          exportFromImport(
            t.StringLiteral(specifier.exported.name),
            t.StringLiteral(specifier.local.name),
            moduleId, options.moduleExportFunc, options.moduleImportFunc))));
        path.remove();
      } else if (stmt.declaration) {
        const decls = stmt.declaration.declarations;
        if (!decls) { // func decl or class
          path.insertAfter([stmt.declaration].concat(
            exportCallStmt(options.moduleExportFunc, stmt.declaration.id.name, stmt.declaration.id)));
          path.remove();
        } else {
          const newNodes = [];
          const exportStmts = [];
          for (const decl of decls) {
            options.excludeDecls.push(decl.id);
            if (decl.id.type === 'Identifier') {
              newNodes.push(varDecl(decl.id,
                t.AssignmentExpression('=', t.MemberExpression(options.captureObj, decl.id, false), options.declarationWrapper
                  ? declarationWrapperCall(
                    options.declarationWrapper,
                    decl,
                    t.StringLiteral(decl.id.name),
                    t.StringLiteral(stmt.declaration.kind),
                    decl.init, options.captureObj,
                    options)
                  : decl.init),
                stmt.declaration.kind));
              exportStmts.push(exportCallStmt(options.moduleExportFunc, decl.id.name, decl.id));
            } else {
              newNodes.push(varDecl(decl.id, decl.init, stmt.declaration.kind));
              for (const boundId of query.helpers.declIds([decl.id])) {
                const value = options.declarationWrapper
                  ? declarationWrapperCall(
                    options.declarationWrapper,
                    decl,
                    t.StringLiteral(boundId.name),
                    t.StringLiteral(stmt.declaration.kind),
                    t.cloneNode(boundId), options.captureObj,
                    options)
                  : t.cloneNode(boundId);
                newNodes.push(assignExpr(options.captureObj, t.cloneNode(boundId), value, false));
                exportStmts.push(exportCallStmt(options.moduleExportFunc, boundId.name, t.cloneNode(boundId)));
              }
            }
          }
          path.insertAfter(newNodes.concat(exportStmts));
          path.remove();
        }
      } else {
        path.insertAfter(stmt.specifiers.map(specifier =>
          exportCallStmt(options.moduleExportFunc, specifier.exported.name,
            shouldDeclBeCaptured({ id: specifier.local }, options)
              ? t.MemberExpression(options.captureObj, specifier.local)
              : specifier.local)));
        path.remove();
      }
      return path.skip();
    },
    ExportDefaultDeclaration (path) {
      const stmt = path.node;
      if (stmt.declaration && stmt.declaration.id) {
        path.insertAfter([stmt.declaration, exportCallStmt(options.moduleExportFunc, 'default', stmt.declaration.id)]);
      } else {
        let exported = stmt.declaration;
        if (exported.type === 'FunctionDeclaration') {
          const { params, body, generator } = exported;
          exported = t.FunctionExpression(null, params, body, generator);
        }
        path.insertAfter(exportCallStmt(options.moduleExportFunc, 'default', exported));
      }
      path.remove();
      path.skip();
    },
    ExportAllDeclaration (path) {
      const stmt = path.node;
      const key = t.Identifier(options.es6ExportFuncId + '__iterator__');
      moduleId = stmt.source;
      path.replaceWith(t.ForInStatement(
        varDecl(key, null),
        importCall(null, moduleId, options.moduleImportFunc),
        t.ExpressionStatement(exportFromImport(key, key, moduleId, options.moduleExportFunc, options.moduleImportFunc))));
      options.excludeRefs.push(key.name);
      options.excludeDecls.push(key.name);
      path.skip();
    },
    ImportDeclaration (path) {
      const stmt = path.node;
      path.insertAfter(stmt.specifiers.length
        ? stmt.specifiers.map(specifier => {
          const local = specifier.local;
          const imported = (specifier.type === 'ImportSpecifier' && specifier.imported.name) ||
                      (specifier.type === 'ImportDefaultSpecifier' && 'default') ||
                      null;
          return varDeclAndImportCall(local, imported || null, stmt.source, options.moduleImportFunc);
        })
        : [importCallStmt(null, stmt.source, options.moduleImportFunc)]);
      path.remove();
      path.skip();
    }
  });
}

const globalRegex = /(?:"undefined"\s*!==\s*typeof\s+(globalThis|self|global|window)\s*\?\s*\1\s*:)+\s*(globalThis|self|global|window)/;

function isGlobalRef (identifierPath) {
  const variableName = identifierPath.node.name;
  const binding = identifierPath.scope.getBinding(variableName);

  if (!binding) {
    return false;
  }

  const { path: declarationPath } = binding;

  if (declarationPath.isVariableDeclarator()) {
    if (declarationPath.node.init) {
      return globalRegex.test(declarationPath.get('init').toString());
    }
  }

  return false;
}

function ensureGlobalBinding (ref, options) {
  // handles cases where we capture functions that need to be bound to the global
  // object in order to be run successfully.
  if (ref.type === 'MemberExpression') {
    const propName = ref.node.property?.name;
    if (['setInterval', 'setTimeout', 'clearTimeout'].includes(propName) && isGlobalRef(ref.get('object'))) {
      const globalRef = t.MemberExpression(options.captureObj, t.cloneNode(ref.get('object').node));
      return t.CallExpression(t.MemberExpression(t.MemberExpression(globalRef, t.Identifier(propName)), t.Identifier('bind')), [globalRef]);
    }
  }
  return ref.node;
}

function replaceVarDeclsAndRefs (path, options) {
  const globalInitStmt = '_global = typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : global';
  const refsToReplace = new Set(options.scope.refs.filter(ref => !options?.excludeRefs.includes(ref.name) && path.scope.bindings[ref.name]?.kind !== 'module'));
  if (options.classToFunction?.transform) {
    // The class transform binds the name of a class declaration inside the class, as a native class does.
    for (const stmt of path.get('body')) {
      const decl = stmt.isExportDeclaration() ? stmt.get('declaration') : stmt;
      const name = decl.node?.type === 'ClassDeclaration' && decl.node.id?.name;
      if (!name || !bindsClassNameInBody(name)) continue;
      decl.get('body').traverse({ Identifier (ref) { if (ref.node.name === name) refsToReplace.delete(ref.node); } });
    }
  }
  const varDeclsToReplace = getVarDecls(path.scope);
  const declaredNames = Object.keys(path.scope.bindings);
  const currentModuleAccessor = options.classToFunction?.currentModuleAccessor;
  let globalDeclarationFound = false;
  const destructuringTargets = new WeakMap();
  const forHeadTargets = new WeakMap();

  path.traverse({
    MetaProperty (path) {
      if (path.node.meta.name === 'import') {
        path.replaceWith(currentModuleAccessor
          ? t.ObjectExpression(
            [
              t.ObjectProperty(
                t.Identifier('url'),
                t.MemberExpression(currentModuleAccessor, t.Identifier('id')))
            ])
          : t.ObjectExpression([
            t.objectProperty(
              t.Identifier('url'),
              t.MemberExpression(t.CallExpression(t.Identifier('eval'), [t.StringLiteral("typeof _context !== \'undefined\' ? _context : {}")]), t.Identifier('id')))]));
        path.skip();
      }
    },
    LogicalExpression (path) {
      if (globalDeclarationFound && path.node.right.name === '_global') {
        path.replaceWith(path.node.left);
        path.skip();
      }
    },
    Identifier (path) {
      const { node } = path;
      if (refsToReplace.has(node)) {
        if (path.parentPath.isObjectProperty() && path.key === 'value' && path.parent.shorthand) {
          path.parent.shorthand = false;
        } else if (
          path.parentPath.isAssignmentPattern() &&
          path.key === 'left' &&
          path.parentPath.parentPath?.isObjectProperty() &&
          path.parentPath.key === 'value' &&
          path.parentPath.parent.shorthand
        ) {
          path.parentPath.parent.shorthand = false;
        }
        const newNode = t.MemberExpression(options.captureObj, node);
        newNode.loc = node.loc;
        path.replaceWith(newNode);
        path.skip();
      }
    },
    Property (path) {
      if (refsToReplace.has(path.node) && path.node.shorthand) {
        path.replaceWith(t.Property(t.Identifier(path.node.key.name), path.node.value));
        path.skip();
      }
    },
    ClassMethod (path) {
      // for computed method names we need to insert the capture
      // object such that the correct values are retrieved
      if (path.node.computed) {
        const { key } = path.node;
        if (refsToReplace.has(key)) {
          if (key.type === 'MemberExpression') {
            let curr = path.get('key');
            while (curr.get('object').type === 'MemberExpression') {
              curr = curr.get('object');
            }
            curr.get('object').replaceWith(t.MemberExpression(options.captureObj, curr.node.object));
            path.skip();
          }
        }
      }
    },
    AssignmentExpression: {
      enter (path) {
        // declaration wrapper function for assignments
        // "a = 3" => "a = _define('a', 'assignment', 3, _rec)"
        const { node } = path;
        if (refsToReplace.has(node.left) && options.declarationWrapper) {
          const leftIdent = node.left;
          const name = leftIdent.name;
          if (node.operator === '=') {
            path.get('right').replaceWith(declarationWrapperCall(
              options.declarationWrapper,
              leftIdent,
              t.StringLiteral(name),
              t.StringLiteral('assignment'),
              node.right,
              options.captureObj,
              options));
            return;
          }
          const capturedLeft = () => t.MemberExpression(t.cloneNode(options.captureObj), t.Identifier(name));
          if (node.operator === '&&=' || node.operator === '||=' || node.operator === '??=') {
            const logicalOp = node.operator.slice(0, -1);
            path.replaceWith(t.LogicalExpression(
              logicalOp,
              capturedLeft(),
              t.AssignmentExpression(
                '=',
                capturedLeft(),
                declarationWrapperCall(
                  options.declarationWrapper,
                  leftIdent,
                  t.StringLiteral(name),
                  t.StringLiteral('assignment'),
                  node.right,
                  options.captureObj,
                  options))));
            return;
          }
          path.replaceWith(t.AssignmentExpression(
            '=',
            capturedLeft(),
            declarationWrapperCall(
              options.declarationWrapper,
              leftIdent,
              t.StringLiteral(name),
              t.StringLiteral('assignment'),
              t.AssignmentExpression(node.operator, capturedLeft(), node.right),
              options.captureObj,
              options)));
          return;
        }
        if ((node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern') && options.declarationWrapper) {
          const seen = new Set();
          const targets = [];
          for (const ident of query.helpers.declIds([node.left])) {
            if (refsToReplace.has(ident) && !seen.has(ident.name)) {
              seen.add(ident.name);
              targets.push(ident);
            }
          }
          if (targets.length) destructuringTargets.set(node, targets);
        }
      },
      exit (path) {
        const targets = destructuringTargets.get(path.node);
        if (!targets) return;
        destructuringTargets.delete(path.node);
        const notifications = targets.map(target => t.AssignmentExpression(
          '=',
          t.MemberExpression(t.cloneNode(options.captureObj), t.Identifier(target.name)),
          declarationWrapperCall(
            options.declarationWrapper,
            target,
            t.StringLiteral(target.name),
            t.StringLiteral('assignment'),
            t.MemberExpression(t.cloneNode(options.captureObj), t.Identifier(target.name)),
            options.captureObj,
            options)));
        if (path.parentPath.isExpressionStatement()) {
          path.replaceWith(t.SequenceExpression([path.node, ...notifications]));
        } else {
          const tmp = path.scope.generateUidIdentifier('destr');
          path.scope.push({ id: tmp });
          path.replaceWith(t.SequenceExpression([
            t.AssignmentExpression('=', t.cloneNode(tmp), path.node.right),
            t.AssignmentExpression('=', path.node.left, t.cloneNode(tmp)),
            ...notifications,
            t.cloneNode(tmp)
          ]));
        }
        path.skip();
      }
    },
    'ForInStatement|ForOfStatement': {
      enter (path) {
        const { node } = path;
        if (node.left.type === 'VariableDeclaration' || !options.declarationWrapper) return;
        const seen = new Set();
        const targets = [];
        for (const ident of query.helpers.declIds([node.left])) {
          if (refsToReplace.has(ident) && !seen.has(ident.name)) {
            seen.add(ident.name);
            targets.push(ident);
          }
        }
        if (targets.length) forHeadTargets.set(node, targets);
      },
      exit (path) {
        const targets = forHeadTargets.get(path.node);
        if (!targets) return;
        forHeadTargets.delete(path.node);
        const notifications = targets.map(target => t.ExpressionStatement(t.AssignmentExpression(
          '=',
          t.MemberExpression(t.cloneNode(options.captureObj), t.Identifier(target.name)),
          declarationWrapperCall(
            options.declarationWrapper,
            target,
            t.StringLiteral(target.name),
            t.StringLiteral('assignment'),
            t.MemberExpression(t.cloneNode(options.captureObj), t.Identifier(target.name)),
            options.captureObj,
            options))));
        if (path.node.body.type === 'BlockStatement') {
          path.node.body.body.unshift(...notifications);
        } else {
          path.node.body = t.BlockStatement([...notifications, path.node.body]);
        }
      }
    },
    UpdateExpression (path) {
      const { node } = path;
      if (!refsToReplace.has(node.argument) || !options.declarationWrapper) return;
      const argIdent = node.argument;
      const name = argIdent.name;
      const capturedArg = () => t.MemberExpression(t.cloneNode(options.captureObj), t.Identifier(name));
      if (node.prefix) {
        path.replaceWith(t.AssignmentExpression(
          '=',
          capturedArg(),
          declarationWrapperCall(
            options.declarationWrapper,
            argIdent,
            t.StringLiteral(name),
            t.StringLiteral('assignment'),
            t.UpdateExpression(node.operator, capturedArg(), true),
            options.captureObj,
            options)));
        path.skip();
      } else {
        const oldVal = path.scope.generateUidIdentifier('old');
        path.replaceWith(t.CallExpression(
          t.ArrowFunctionExpression(
            [oldVal],
            t.SequenceExpression([
              t.AssignmentExpression(
                '=',
                capturedArg(),
                declarationWrapperCall(
                  options.declarationWrapper,
                  argIdent,
                  t.StringLiteral(name),
                  t.StringLiteral('assignment'),
                  capturedArg(),
                  options.captureObj,
                  options)),
              t.cloneNode(oldVal)
            ])),
          [t.UpdateExpression(node.operator, capturedArg(), false)]));
        path.skip();
      }
    },
    VariableDeclarator (path) {
      if (!globalDeclarationFound && path.node.id.name === '_global') {
        globalDeclarationFound = path.getSource() === globalInitStmt;
      }
    },
    VariableDeclaration (path) {
      if (!varDeclsToReplace.has(path) ||
           path.node.declarations.every(decl => !shouldDeclBeCaptured(decl, options))) {
        return;
      }

      const replaced = []; const { node } = path;
      for (let i = 0; i < node.declarations.length; i++) {
        const decl = node.declarations[i];

        if (!shouldDeclBeCaptured(decl, options)) {
          replaced.push(t.VariableDeclaration(node.kind || 'var', [decl]));
          continue;
        }

        let init = ensureGlobalBinding(path.get('declarations.' + i + '.init'), options) || t.LogicalExpression('||', t.MemberExpression(options.captureObj, decl.id), t.Identifier('undefined'));

        const initWrapped = options.declarationWrapper && decl.id.name
          ? declarationWrapperCall(
            options.declarationWrapper,
            decl,
            t.StringLiteral(decl.id.name),
            t.StringLiteral(node.kind),
            init,
            options.captureObj,
            options)
          : init;

        // Here we create the object pattern / destructuring replacements
        if (decl.id.type.includes('Pattern')) {
          const declRootName = generateUniqueName(declaredNames, 'destructured_1');
          const declRoot = t.Identifier(declRootName);
          const state = { parent: declRoot, declaredNames };
          const extractions = transformPattern(decl.id, state).map(decl =>
            decl[annotationSym] && decl[annotationSym].capture
              ? assignExpr(
                options.captureObj,
                decl.declarations[0].id,
                options.declarationWrapper
                  ? declarationWrapperCall(
                    options.declarationWrapper,
                    null,
                    t.StringLiteral(decl.declarations[0].id.name),
                    t.StringLiteral(node.kind),
                    decl.declarations[0].init,
                    options.captureObj,
                    options)
                  : decl.declarations[0].init,
                false)
              : decl);
          declaredNames.push(declRootName);
          options.excludeRefs.push(declRootName);
          options.excludeDecls.push(declRootName);
          replaced.push(...[varDecl(declRoot, initWrapped, node.kind)].concat(extractions));
          continue;
        }

        const rewrittenDecl = assignExpr(options.captureObj, decl.id, initWrapped, false);
        rewrittenDecl.loc = decl.loc;
        // This is rewriting normal vars
        replaced.push(rewrittenDecl);

        if (options.keepTopLevelVarDecls) {
          replaced.push(varDecl(decl.id, t.MemberExpression(options.captureObj, decl.id)));
        }
      }

      if (path.parent.type === 'IfStatement') {
        path.replaceWith(t.BlockStatement(replaced));
        return;
      }

      if (replaced.length > 1) path.replaceWithMultiple(replaced); // this seems to fuck up the source map?
      else path.replaceWith(replaced[0]);
    }
  });
}

function clearEmptyExports (path) {
  for (const exp of path.get('body')) {
    if (exp.type !== 'ExportNamedDeclaration') continue;
    if (!exp.node.declaration && exp.node.specifiers && !exp.node.specifiers.length) {
      exp.remove();
    }
  }
}

function getClassDecls (scope) {
  return Object.values(scope.bindings).filter(m => m.path.type === 'ClassDeclaration').map(m => m.path);
}

function replaceClassDecls (path, options) {
  if (options.classToFunction && options.classToFunction.transform) {
    return options.classToFunction.transform(path, {
      ...options.classToFunction,
      captureObj: options.captureObj
    });
  }

  const classDecls = getClassDecls(path.scope);
  if (!classDecls.length) return;

  for (let i = classDecls.length - 1; i >= 0; i--) {
    const stmt = classDecls[i];
    if (stmt.parentPath.type.match(/ExportNamedDeclaration|ExportDefaultDeclaration/)) continue;
    stmt.insertAfter(assignExpr(options.captureObj, stmt.node.id, stmt.node.id, false));
  }
}

function splitExportDeclarations (path) {
  const stmts = path.get('body');
  for (let stmt of stmts) {
    const { declaration, type } = stmt.node;
    if (type !== 'ExportNamedDeclaration' ||
       !declaration || declaration.type !== 'VariableDeclaration' ||
        declaration.declarations.length <= 1) { continue; }

    const decls = declaration.declarations;
    const newNodes = [];
    for (let j = 0; j < decls.length; j++) {
      newNodes.push(t.ExportNamedDeclaration(varDecl(decls[j].id, decls[j].init, declaration.kind), []));
    }
    stmt.replaceWithMultiple(newNodes);
  }
}

function insertCapturesForImportAndExportDeclarations (path, options) {
  let i = 0;
  const declaredNames = new Set(Object.keys(path.scope.bindings));
  function handleDeclarations (path) {
    const stmt = path.node;
    path.insertAfter(stmt.declaration.declarations.flatMap(decl =>
      query.helpers.declIds([decl.id]).map(boundId => {
        let assignVal = t.cloneNode(boundId);
        if (options.declarationWrapper) {
          const alreadyWrapped = decl.id.type === 'Identifier' &&
                              decl.init?.callee &&
                              decl.init?.callee.name === options.declarationWrapper.name;
          if (!alreadyWrapped) {
            assignVal = declarationWrapperCall(
              options.declarationWrapper,
              decl,
              t.StringLiteral(boundId.name),
              t.StringLiteral('assignment'),
              t.cloneNode(boundId),
              options.captureObj,
              options);
          }
        }
        return assignExpr(options.captureObj, t.cloneNode(boundId), assignVal, false);
      })
    ));
  }
  return path.traverse({
    ExportNamedDeclaration (path) {
      const stmt = path.node;

      if (stmt.declaration?.declarations) {
        handleDeclarations(path);
      } else if (stmt.declaration?.type === 'ClassDeclaration') {
        path.insertAfter(assignExpr(options.captureObj, stmt.declaration.id, stmt.declaration.id, false));
      }

      if (stmt.specifiers.length && !stmt.source) {
        path.insertBefore(arr.compact(stmt.specifiers.map(specifier =>
          declaredNames.has(specifier.local.name)
            ? null
            : varDeclOrAssignment(declaredNames, specifier.local, t.MemberExpression(options.captureObj, specifier.local)))));
      }

      if (stmt.specifiers.length && stmt.source) {
        const specifiers = stmt.specifiers;
        let paths = path.replaceWithMultiple([
          t.ImportDeclaration(specifiers.map(spec => {
            if (spec.local.name === 'default' && spec.exported.name === 'default') {
              return t.ImportSpecifier(t.Identifier(`__default${++i}__`), t.Identifier('default'));
            } else if (spec.local.name !== spec.exported.name && spec.exported.name === 'default') {
              spec.shadow = `__default${++i}__`;
              return t.ImportSpecifier(t.Identifier(spec.shadow), t.Identifier(spec.local.name));
            } else if (spec.local.name !== spec.exported.name && spec.local.name === 'default') {
              spec.shadow = spec.exported.name;
              if (declaredNames.has(spec.exported.name)) return false;
              return t.ImportSpecifier(t.Identifier(spec.exported.name), t.Identifier(spec.local.name));
            } else if (spec.local.name !== spec.exported.name) {
              spec.shadow = spec.exported.name;
              if (declaredNames.has(spec.exported.name)) return false;
              return t.ImportSpecifier(t.Identifier(spec.exported.name), t.Identifier(spec.local.name));
            } else {
              spec.shadow = `__${spec.local.name}__`;
              return t.ImportSpecifier(t.Identifier(spec.shadow), t.Identifier(spec.local.name));
            }
          }).filter(Boolean), t.StringLiteral(stmt.source.value)),
          t.ExportNamedDeclaration(null, specifiers.map(spec => {
            if (spec.local.name === 'default' && spec.exported.name === 'default') {
              return t.ExportSpecifier(t.Identifier(`__default${i}__`), t.Identifier('default'));
            }
            declaredNames.add(spec.shadow);
            return t.ExportSpecifier(t.Identifier(spec.shadow), t.Identifier(spec.exported.name));
          }).filter(Boolean))
        ]);

        for (let spec of specifiers) {
          if (spec.local.name === 'default' && spec.exported.name === 'default') { paths[0].insertAfter(assignExpr(options.captureObj, t.Identifier('default'), t.Identifier(`__default${i}__`), false)); } else { paths[0].insertAfter(assignExpr(options.captureObj, t.Identifier(spec.exported.name), t.Identifier(spec.shadow), false)); }
        }

        paths.forEach(path => path.skip());
      }
    },
    ExportDefaultDeclaration (path) {
      const stmt = path.node;
      if (!stmt.declaration) return;
      if (stmt.declaration.type.match(/StringLiteral|NumericLiteral|DecimalLiteral/)) {
        // default export of an unnamed primitive value, i.e.
        // "export default "foo"", "export default 27;"
        const decl = stmt.declaration;
        const refId = generateUniqueName(declaredNames, '$exportedLiteral');
        path.insertBefore(assignExpr(options.captureObj, t.Identifier(refId), stmt.declaration, false));
        path.get('declaration').replaceWith(t.Identifier(refId));
      } else if (stmt.declaration.declarations) {
        handleDeclarations(path);
      } else if (stmt.declaration.type === 'ClassDeclaration') {
        path.insertAfter(assignExpr(options.captureObj, stmt.declaration.id, stmt.declaration.id, false));
      }
      if (!stmt.declaration.type.includes('Declaration') &&
            (stmt.declaration.type === 'Identifier' || stmt.declaration.id) &&
            !declaredNames.has(stmt.declaration.name)) {
        path.insertBefore(
          varDeclOrAssignment(declaredNames, stmt.declaration, t.MemberExpression(options.captureObj, stmt.declaration)));
      }
    },
    ImportDeclaration (path) {
      if (!options.captureImports) return;
      const stmt = path.node;
      if (!stmt.specifiers.length) return;
      path.insertAfter(stmt.specifiers.map(specifier =>
        assignExpr(options.captureObj, specifier.local, specifier.local, false)));
    }
  });
}

function getFuncDecls (scope) {
  return Object.values(scope.bindings).filter(m => m.kind === 'hoisted').map(m => m.path);
}

function putFunctionDeclsInFront (path, options) {
  let funcDecls = getFuncDecls(path.scope, options);
  if (!funcDecls.length) return;
  const putInFront = [];

  for (let i = funcDecls.length; i--;) {
    const declPath = funcDecls[i];
    const parentPath = declPath.parentPath;
    const decl = declPath.node;
    const funcId = decl.id;

    if (!funcId || !shouldDeclBeCaptured(decl, options)) continue;
    // ge the parent so we can replace the original function:
    const init = options.declarationWrapper
      ? declarationWrapperCall(
        options.declarationWrapper,
        decl,
        t.StringLiteral(funcId.name),
        t.StringLiteral('function'),
        funcId, options.captureObj,
        options)
      : funcId;

    const declFront = t.cloneNode(decl);

    if (parentPath.type === 'Program') {
      if (declPath.getAllNextSiblings().length > 0) declPath.remove();
      else declPath.replaceWith(funcId);
    } else if (parentPath.type === 'ExportNamedDeclaration') {
      // If the function is exported we change the export declaration into a reference
      parentPath.replaceWith(t.ExportNamedDeclaration(null, [t.ExportSpecifier(funcId, funcId)], null));
    } else if (parentPath.type === 'ExportDefaultDeclaration') {
      parentPath.replaceWith(t.ExportDefaultDeclaration(funcId));
    }

    // hoist the function to the front, also it's capture
    putInFront.unshift(assignExpr(options.captureObj, funcId, init, false));
    putInFront.unshift(declFront);
  }
  path.unshiftContainer('body', putInFront);
}

export function rewriteToCaptureTopLevelVariables (path, options) {
  let footer = [];
  let header = [];

  options = sanitizeOptions(options);

  options = analyzeParsed(path, options, footer, header);

  if (options.es6ExportFuncId) {
    es6ModuleTransforms(path, options);
    path.scope.crawl();
    options.scope.refs = getRefs(path.scope, options);
  }

  replaceVarDeclsAndRefs(path, options);

  clearEmptyExports(path, options);

  replaceClassDecls(path, options);

  splitExportDeclarations(path, options);

  path.scope.crawl();

  insertCapturesForImportAndExportDeclarations(path, options);

  putFunctionDeclsInFront(path, options);
  path.scope.crawl();

  path.unshiftContainer('body', header);
  path.pushContainer('body', footer);

  return options;
}

/** `component.for(() => component(...args), {...meta}, ...rest)`, which defines a component descriptor. */
function componentDescriptorFor (args, meta, rest = []) {
  return t.CallExpression(t.MemberExpression(t.Identifier('component'), t.Identifier('for')), [
    t.ArrowFunctionExpression([], t.CallExpression(t.Identifier('component'), args)),
    t.ObjectExpression(Object.entries(meta).map(([key, value]) => t.ObjectProperty(t.Identifier(key), value))),
    ...rest
  ]);
}

/** The module meta of the component descriptor of variable `name`, defined by the source from `start` to `end`. */
function componentMeta (moduleId, name, start, end) {
  return {
    module: t.StringLiteral(moduleId),
    export: t.StringLiteral(name),
    range: t.ObjectExpression([
      t.ObjectProperty(t.Identifier('start'), t.NumericLiteral(start)),
      t.ObjectProperty(t.Identifier('end'), t.NumericLiteral(end))
    ])
  };
}

export function ensureComponentDescriptors (path, moduleId, options) {
  // check first for top level decls
  const varDecls = getVarDecls(path.scope);
  let earlyReturn = false;

  path.traverse({
    ExpressionStatement (sub) {
      if (sub.node.expression?.callee?.name === 'component') {
        sub.stop();
        path.replaceWith(componentDescriptorFor(sub.node.expression.arguments, { module: t.StringLiteral(moduleId) }));
        earlyReturn = true;
      }
    }
  });

  if (earlyReturn) return;

  path.traverse({
    VariableDeclarator (path) {
      const node = path.node;
      const isCaptured = varDecls.has(path);
      const componentRef = node.id.name;
      if (node.init?.callee?.name !== 'component') return path.skip();
      const spec = node.init.arguments;
      path.replaceWith(
        t.VariableDeclarator(t.Identifier(componentRef), componentDescriptorFor(spec, componentMeta(moduleId, componentRef, node.start, node.end), [
          t.Identifier('System'),
          ...isCaptured ? [t.Identifier(options.varRecorderName), t.StringLiteral(componentRef)] : []
        ]))
      );
    }
  });
}

/**
 * Wraps the component definitions outside of functions in component descriptors, as the SWC compile wraps them in
 * every module: a `component(…)` statement, and a variable initialized with `component(…)`, whose descriptor receives
 * the module recorder and the variable's name, with which the IDE updates the descriptor that the variable holds when
 * the module defines it again.
 */
function wrapTopLevelComponentDefinitions (program, moduleId, options) {
  const isComponentCall = node => t.isCallExpression(node) && t.isIdentifier(node.callee, { name: 'component' });
  program.traverse({
    Function (path) { path.skip(); },
    ExpressionStatement (path) {
      const { expression } = path.node;
      if (isComponentCall(expression)) path.get('expression').replaceWith(componentDescriptorFor(expression.arguments, { module: t.StringLiteral(moduleId) }));
    },
    VariableDeclarator (path) {
      const { id, init } = path.node;
      if (!t.isIdentifier(id) || !isComponentCall(init)) return;
      path.get('init').replaceWith(componentDescriptorFor(init.arguments, componentMeta(moduleId, id.name, init.start, init.end),
        [t.Identifier('System'), t.Identifier(options.varRecorderName), t.StringLiteral(id.name)]));
    }
  });
}

export function replaceExportedVarDeclarations (path, moduleId, options) {
  path.traverse({
    ExportNamedDeclaration (path) {
      const variableDeclaration = path.get('declaration');
      if (variableDeclaration.type !== 'VariableDeclaration') return;
      const exportedNames = variableDeclaration.node.declarations
        .flatMap(decl => query.helpers.declIds([decl.id]))
        .map(id => id.name);
      if (!exportedNames.length) return;
      const exportExpression = t.ExportNamedDeclaration(
        null,
        exportedNames.map(name => t.ExportSpecifier(t.Identifier(name), t.Identifier(name)))
      );
      path.replaceWithMultiple([variableDeclaration.node, exportExpression]);
    }
  });

  if (moduleId.includes('lively.morphic/config.js')) {
    for (let i = 0; i < path.node.body.length; i++) {
      const stmt = path.get('body')[i];
      if (stmt.type === 'VariableDeclaration' && stmt.node.declarations?.[0].init?.type === 'ObjectExpression') {
        const { id, init } = stmt.node.declarations[0];
        stmt.get('declarations.0.init').replaceWith(t.LogicalExpression('||', babel.parse(`${options.recorderName}.${id.name}`).program.body[0].expression, init));
      }
    }
  }
}

export function replaceExportedNamespaces (path, moduleName, bundler, options) {
  // namespace that are directly imported or getting re-exported need to be chanelled through the module recorder
  const insertNodes = [];
  let i = 0;
  // such that the namespaces are getting correctly updated in case a module is getting revived
  path.traverse({
    ExportAllDeclaration (path) {
      let dep = bundler.resolveId(path.node.source.value, moduleName);
      let name = path.node.exported?.name;
      const isNamed = !!name;
      if (isNamed) {
        insertNodes.push(
          babel.parse(`const ${name} = (lively.FreezerRuntime || lively.frozenModules).exportsOf("${bundler.normalizedId(dep)}") || ${name}_namespace;`).program.body[0],
          babel.parse(`export { ${name} }`).program.body[0]
        );
        path.replaceWith(babel.parse(`import * as ${name}_namespace from "${path.node.source.value}";`).program.body[0]);
        options.exclude.push(`${name}_namespace`);
        return;
      }
      insertNodes.push(
        babel.parse(`import * as tmp_${++i} from "${path.node.source.value}";`).program.body[0],
        babel.parse(`Object.assign((lively.FreezerRuntime || lively.frozenModules).recorderFor("${bundler.normalizedId(dep)}"), tmp_${i})`).program.body[0]
      );
      options.exclude.push(`tmp_${i}`);
    }
  });

  const insertFrom = path.get('body').find(n => n.type !== 'ImportDeclaration' && n.type !== 'ExportAllDeclaration');
  if (insertFrom) insertFrom.insertBefore(insertNodes);
  else path.pushContainer('body', insertNodes);
}

export function replaceImportedNamespaces (path, moduleName, bundler, options) {
  // namespace that are directly imported or getting re-exported need to be chanelled through the module recorder
  const namespaceVars = [];
  // such that the namespaces are getting correctly updated in case a module is getting revived

  path.traverse({
    ImportDeclaration (path) {
      if (path.node.specifiers[0]?.type !== 'ImportNamespaceSpecifier') return;
      let dep = bundler.resolveId(path.node.source.value, moduleName);
      let name = path.node.specifiers[0]?.local?.name;
      if (name) {
        namespaceVars.push([name, dep]);
        path.get('specifiers.0.local').replaceWith(t.Identifier(name + '_namespace'));
        options.exclude.push(`${name}_namespace`);
      }
    }
  });

  // now we have to insert the the assignments of the tmp namespace imports to the initial names,
  // but filtered by the recorder object
  const insertFrom = path.get('body').find(n => n.type !== 'ImportDeclaration' && n.type !== 'ExportAllDeclaration');
  for (let [namespaceVar, importedModule] of namespaceVars) {
    insertFrom.insertBefore(babel.parse(`const ${namespaceVar} = (lively.FreezerRuntime || lively.frozenModules).exportsOf("${bundler.normalizedId(importedModule)}") || ${namespaceVar}_namespace;`).program.body[0]);
  }
}

function getExportDecls (scope) {
  return [...new Set(Object.values(scope.bindings).map(m => m.referencePaths.filter(m => m.parentPath.parentPath?.type.match(/ExportNamedDeclaration|ExportDefaultDeclaration/))).flat().map(m => m.parent))];
}

export function getScopeFromPath (path) {
  return {
    classDecls: getClassDecls(path.scope),
    funcDecls: getFuncDecls(path.scope),
    refs: getRefs(path.scope),
    varDecls: getVarDecls(path.scope)
  };
}

/**
 * Records the function literals of a module for the debugger and for saving them, each with cells of the variables
 * around it that it reads or assigns; module variables are in the recorder. A cell is created at the start of the
 * block of its variable's scope, so that each activation of the scope has one cell, which all its closures share;
 * the body of a loop or an arrow function becomes a block if it is none. A function that uses a variable without
 * such a block around the function stays unrecorded and runs natively: a `let`, `const`, `class` or function
 * declaration of a switch case, the name of a class expression, or a variable of a loop head or a parameter list
 * that this head or list uses. For the debugger, each class carries the cells of the variables around it that its
 * methods use, or null for such a variable, as `classDebugBindings` of the class transform.
 */
function captureRuntimeClosures(program, options) {
  if (!options.currentModuleAccessor || !options.sourceAccessorName) return;
  // The recorder already owns its Module. Resolving it from inside a resolver
  // hook would recursively invoke that same hook while creating a closure.
  const recorderName = options.varRecorderName || options.topLevelVarRecorderName;
  const module = recorderName
    ? t.MemberExpression(t.Identifier(recorderName), t.Identifier('__currentLivelyModule'))
    : options.currentModuleAccessor;
  const within = (scope, outer) => { for (; scope; scope = scope.parent) if (scope === outer) return true; return false; };
  // The scope owner whose block receives the cell of `binding` for function `path`, or undefined.
  const cellOwner = (binding, path) => {
    const owner = binding.scope.path;
    if (owner.isBlockStatement() || owner.isStaticBlock()) return owner;
    if (!owner.isFunction() && !owner.isFor() && !owner.isCatchClause()) return undefined;
    const body = owner.node.body;
    return path.findParent(parent => parent.node === body) || path.node === body ? owner : undefined;
  };
  // The variables around function `path` that it reads or assigns, mapped to the scope owners of their cells;
  // undefined when one has no block for its cell.
  const capturedBindings = path => {
    const found = new Map();
    let complete = true;
    path.traverse({
      enter (part) { if (part.parentPath === path && (part.key === 'key' || part.listKey === 'decorators')) part.skip(); },
      'ReferencedIdentifier|BindingIdentifier' (ref) {
        const binding = ref.scope.getBinding(ref.node.name);
        // A function declaration's name is bound in the source of the function.
        if (!binding || found.has(binding) || binding.scope === program.scope ||
            binding.path.node === path.node || within(binding.scope, path.scope)) return;
        const owner = cellOwner(binding, path);
        if (owner) { found.set(binding, owner); return; }
        complete = false;
        ref.stop();
      }
    });
    return complete ? found : undefined;
  };
  const functions = [];
  if (options.module?.debuggingEnabled) program.traverse({ ObjectExpression: {exit(path) {
    const accessors = [];
    for (const property of path.get('properties')) {
      if (!property.isObjectMethod()) continue;
      let usesSuper = false;
      property.traverse({Super() { usesSuper = true; }});
      if (usesSuper || !capturedBindings(property)) continue;
      const method = property.node, name = method.computed ? '' : method.key.name || method.key.value;
      if (!options.module.debugsObjectMethod(name, program.hub.getCode(), method.start, method.end)) continue;
      const func = t.FunctionExpression(null, method.params, method.body, method.generator, method.async);
      func.start = method.start; func.end = method.end;
      func.extra = {...method.extra, livelyDebugMethod: true, livelyDebugName: name};
      if (method.kind === 'method') property.replaceWith(t.ObjectProperty(method.key, func, method.computed));
      else {
        let key = method.computed ? null : t.StringLiteral(String(method.key.name || method.key.value));
        if (!key) {
          key = path.scope.generateUidIdentifier('debugKey');
          path.scope.push({id: t.cloneNode(key)});
          method.key = t.AssignmentExpression('=', t.cloneNode(key), t.CallExpression(t.MemberExpression(t.cloneNode(module, true), t.Identifier('debugPropertyKey')), [method.key]));
        }
        accessors.push(t.ArrayExpression([t.cloneNode(key), t.StringLiteral(method.kind), func]));
        // Keep key/value evaluation in its original context (including await/yield).
        property.get('body').replaceWith(t.BlockStatement([]));
      }
    }
    if (accessors.length) {
      path.replaceWith(t.CallExpression(t.MemberExpression(t.cloneNode(module, true), t.Identifier('recordDebugAccessors')), [path.node, t.ArrayExpression(accessors)]));
      path.skip();
    }
  }}});
  const classes = [];
  program.traverse({
    Function (path) { if (!path.isMethod()) functions.push(path); },
    Class (path) { if (options.module?.debuggingEnabled) classes.push(path); }
  });
  // The variables around each class that its methods read or assign; the debugger binds the name of the class
  // itself. Undefined when one has no block for its cell.
  const recordedClasses = classes.map(path => {
    const bindings = new Map();
    for (const member of path.get('body.body')) {
      if (!member.isClassMethod() && !member.isClassPrivateMethod()) continue;
      const found = capturedBindings(member);
      if (!found) return {path};
      for (const [binding, owner] of found) if (binding.path.node !== path.node) bindings.set(binding, owner);
    }
    return {path, bindings};
  });
  // Every function is read before the first one changes: replacing a function moves its scope's path to the call.
  const recorded = [];
  for (const path of functions) {
    const fn = path.node;
    const parent = path.parentPath;
    if (path.isFunctionDeclaration() && (!fn.id || !parent.isBlockStatement())) continue;
    if (!Number.isFinite(fn.start) || !Number.isFinite(fn.end)) continue;
    let usesClassSuper = false;
    if (path.isArrowFunctionExpression()) {
      let usesSuper = false;
      path.traverse({
        Function(inner) { if (!inner.isArrowFunctionExpression()) inner.skip(); },
        Class(inner) { inner.skip(); },
        Super() { usesSuper = true; }
      });
      if (usesSuper) {
        const home = path.findParent(parent => parent.isFunction() && !parent.isArrowFunctionExpression() || parent.isClassProperty() || parent.isClassPrivateProperty());
        usesClassSuper = home?.isClassMethod() || home?.isClassProperty() || home?.isClassPrivateProperty();
        // Native object-super arrows need their home object, which capture does not retain.
        if (!usesClassSuper) continue;
      }
    }
    const bindings = capturedBindings(path);
    if (!bindings) continue;
    let lexicalFlags = 0;
    if (path.isArrowFunctionExpression()) {
      path.traverse({
        Function(inner) { if (!inner.isArrowFunctionExpression()) inner.skip(); },
        ThisExpression(ref) {
          const field = ref.findParent(parent => parent.isClassProperty() || parent.isClassPrivateProperty());
          if (!field || field.node.start < fn.start) lexicalFlags |= 1;
        },
        Super() { lexicalFlags |= 1; },
        ReferencedIdentifier(ref) {
          if (ref.node.name !== 'arguments') return;
          const binding = ref.scope.getBinding('arguments');
          if (!binding || binding.identifier.start < fn.start || binding.identifier.end > fn.end) lexicalFlags |= 2;
        }
      });
    }
    recorded.push({
      path, parent, bindings, usesClassSuper, lexicalFlags,
      name: fn.extra?.livelyDebugName || fn.id?.name || (parent.isVariableDeclarator() ? parent.node.id.name : parent.isObjectProperty() && !parent.node.computed ? parent.node.key.name || parent.node.key.value : ''),
      moduleBinding: parent.isExportDefaultDeclaration() || parent.isVariableDeclarator() && parent.scope === program.scope
    });
  }
  // The blocks that receive the cells; a loop or an arrow function without a block body gets one.
  const blocks = new Map();
  for (const {bindings = new Map()} of [...recorded, ...recordedClasses]) for (const [binding, owner] of bindings) {
    if (!blocks.has(owner.node)) {
      const block = owner.isBlockStatement() || owner.isStaticBlock();
      if (!block) owner.ensureBlock();
      blocks.set(owner.node, block ? owner : owner.get('body'));
    }
    bindings.set(binding, blocks.get(owner.node));
  }
  const cells = new Map(), insertions = new Map();
  const insert = (block, statement) => {
    const statements = insertions.get(block.node) || {block, statements: []};
    statements.statements.push(statement); insertions.set(block.node, statements);
  };
  // The object of the cells of `bindings`, each created once in the block of its variable.
  const captures = bindings => t.ObjectExpression([...bindings].map(([binding, block]) => {
    let cell = cells.get(binding);
    if (!cell) {
      const name = binding.identifier.name, kind = binding.kind === 'const' ? 'const' : binding.kind === 'var' ? 'var' : 'let';
      const identifier = program.scope.generateUidIdentifier('debugCell');
      const parameter = program.scope.generateUidIdentifier('bindingValue');
      const source = 'const ' + identifier.name + ' = {kind: ' + JSON.stringify(kind) + ', get initialized() { try { void ' + name + '; return true; } catch (error) { if (error.name === "ReferenceError") return false; throw error; } }, get value() { return ' + name + '; }, set value(' + parameter.name + ') { ' + name + ' = ' + parameter.name + '; }, get __only_serialize__() { return this.initialized ? ["kind", "initialized", "value"] : ["kind", "initialized"]; }};';
      cell = identifier; cells.set(binding, cell);
      insert(block, babel.parse(source).program.body[0]);
    }
    return t.ObjectProperty(t.StringLiteral(binding.identifier.name), t.cloneNode(cell));
  }));
  // The class transform passes them to the class system, which records the methods where the class is defined. They
  // name the module of the evaluation that defines the class, which records them (see recordDebugClass).
  for (const {path, bindings} of recordedClasses) {
    const cells = bindings ? captures(bindings) : t.NullLiteral();
    if (bindings) cells.properties.push(t.ObjectProperty(t.CallExpression(t.MemberExpression(t.Identifier('Symbol'), t.Identifier('for')), [t.StringLiteral('lively-debug-module')]), t.cloneNode(module, true), true));
    path.node[classDebugBindings] = cells;
  }
  for (const {path, parent, bindings, usesClassSuper, lexicalFlags, name, moduleBinding} of recorded) {
    const fn = path.node;
    const call = t.CallExpression(t.MemberExpression(t.cloneNode(module, true), t.Identifier(fn.extra?.livelyDebugMethod ? 'recordDebugMethod' : 'recordDebugClosure')), [
      path.isFunctionDeclaration() ? t.cloneNode(fn.id) : fn,
      captures(bindings),
      t.NumericLiteral(fn.start), t.NumericLiteral(fn.end), t.Identifier(options.sourceAccessorName), t.StringLiteral(String(name ?? ''))
    ]);
    if (path.isArrowFunctionExpression()) {
      call.arguments.push(lexicalFlags & 1 ? t.ThisExpression() : t.Identifier('undefined'));
      // Resolve arguments at creation only when the arrow actually uses them.
      call.arguments.push(lexicalFlags & 2 ? t.ConditionalExpression(t.BinaryExpression('===', t.UnaryExpression('typeof', t.Identifier('arguments')), t.StringLiteral('undefined')), t.Identifier('undefined'), t.Identifier('arguments')) : t.Identifier('undefined'));
      if (usesClassSuper && options.topLevelVarRecorder && options.transformES6Classes !== false)
        call.arguments.push(t.Identifier('__lively_class__'));
    }
    while (call.arguments.length < 9) call.arguments.push(t.Identifier('undefined'));
    call.arguments.push(t.BooleanLiteral(moduleBinding));
    call.arguments.push(t.NumericLiteral(lexicalFlags));
    if (path.isFunctionDeclaration()) {
      insert(parent, t.ExpressionStatement(t.AssignmentExpression('=', t.cloneNode(fn.id), call)));
    } else path.replaceWith(call);
  }
  // Babel keeps directive prologues separately from the body.
  for (const {block, statements} of insertions.values()) block.unshiftContainer('body', statements);
  program.scope.crawl();
}

function evalCodeTransform (path, state, options) {
  // A: Rewrite the component definitions to create component descriptors.
  let { moduleName } = options;
  const renamedExports = {};
  if (state.opts.module) state.opts.module._renamedExports = renamedExports;

  getExportDecls(path.scope)
    .filter(stmt => stmt.local?.name !== stmt.exported?.name)
    .forEach(stmt => renamedExports[stmt.exported.name] = stmt.local?.name || stmt.imported?.name);

  let annotation = {};

  processInlineCodeTransformOptions(path, options);

  // A compile that stands in for SWC's (`topLevelComponentDescriptors`) wraps the component definitions of every
  // module as SWC does; otherwise those of component modules and of evaluations are wrapped.
  if (options.topLevelComponentDescriptors) {
    wrapTopLevelComponentDefinitions(path, moduleName, options);
  } else if ((moduleName && moduleName.endsWith('cp.js') || options.wrapInStartEndCall) && state.file.code) {
    ensureComponentDescriptors(path, moduleName, options);
  }

  // 2. Annotate definitions with code location. This is being used by the
  // function-wrapper-source transform.
  options.scope = getScopeFromPath(path);

  if (Object.hasOwn(options, 'evalId')) annotation.evalId = options.evalId;
  if (options.sourceAccessorName) annotation.sourceAccessorName = options.sourceAccessorName;
  if (options.addSourceMeta !== false) {
    [...options.scope.classDecls, ...options.scope.funcDecls].forEach(({ node }) => {
      node['x-lively-object-meta'] = { ...annotation, start: node.start, end: node.end };
      if (Object.hasOwn(renamedExports,node.id.name)) { node['x-lively-object-meta'] = { exportConflict: renamedExports[node.id.name] }; }
    });
    options.scope.refs.forEach(ref => {
      if (Object.hasOwn(renamedExports,ref.name)) { ref['x-lively-object-meta'] = { exportConflict: renamedExports[ref.name] }; }
    });
    options.scope.varDecls.forEach(({ node }) =>
      node.declarations.forEach(decl => {
        decl['x-lively-object-meta'] = { ...annotation, start: decl.start, end: decl.end };
        if (decl.id.name && Object.hasOwn(renamedExports, decl.id.name)) {
          decl['x-lively-object-meta'].exportConflict = renamedExports[decl.id.name];
        }
      }));
  }

  if (options.module?.retainRuntimeClosures || options.module?.debuggingEnabled) captureRuntimeClosures(path, options);

  // 3. capture top level vars into topLevelVarRecorder "environment"

  if (!options.topLevelVarRecorder && options.topLevelVarRecorderName) {
    let G = getGlobal();
    if (options.topLevelVarRecorderName === 'GLOBAL') { // "magic"
      options.topLevelVarRecorder = getGlobal();
    } else {
      options.topLevelVarRecorder = Path(options.topLevelVarRecorderName).get(G);
    }
  }

  if (options.topLevelVarRecorder) {
    // capture and wrap logic
    let blacklist = (options.dontTransform || []).concat(['arguments']);
    let undeclaredToTransform = options.recordGlobals ? null/* all */ : arr.withoutAll(Object.keys(options.topLevelVarRecorder), blacklist);
    let varRecorder = t.Identifier(options.varRecorderName || '__lvVarRecorder');
    let es6ClassToFunctionOptions = null;

    if (options.declarationWrapperName || typeof options.declarationCallback === 'function') {
      // 2.1 declare a function that wraps all definitions, i.e. all var
      // decls, functions, classes etc that get captured will be wrapped in this
      // function. This allows to define some behavior that is run whenever
      // variables get initialized or changed as well as transform values.
      // The parameters passed are:
      //   name, kind, value, recorder
      // Note that the return value of declarationCallback is used as the
      // actual value in the code being executed. This allows to transform the
      // value as necessary but also means that declarationCallback needs to
      // return sth meaningful!
      let declarationWrapperName = options.declarationWrapperName || defaultDeclarationWrapperName;

      options.declarationWrapper = t.MemberExpression(
        t.Identifier(options.varRecorderName || '__lvVarRecorder'),
        t.StringLiteral(declarationWrapperName), true);

      if (options.declarationCallback) { options.topLevelVarRecorder[declarationWrapperName] = options.declarationCallback; }
    }

    let transformES6Classes = Object.hasOwn(options, 'transformES6Classes')
      ? options.transformES6Classes
      : true;
    if (transformES6Classes) {
      // Class declarations and expressions are converted into a function call
      // to `createOrExtendClass`, a helper that will produce (or extend an
      // existing) constructor function in a way that allows us to redefine
      // methods and properties of the class while keeping the class object
      // identical
      const scope = {
        decls: [],
        resolvedRefMap: new Map()
      };
      Object.values(path.scope.bindings).map(binding => {
        let decl = binding.path.node;
        if (decl.type === 'ImportSpecifier' || decl.type === 'ImportDefaultSpecifier') decl = binding.path.parent;
        scope.decls.push([decl, binding.identifier]); // this data format is just weird af?
        binding.referencePaths.forEach(ref => {
          scope.resolvedRefMap.set(ref.node, { decl, declId: binding.identifier, ref });
        });
      });
      es6ClassToFunctionOptions = {
        currentModuleAccessor: options.currentModuleAccessor,
        classHolder: varRecorder,
        functionNode: t.MemberExpression(varRecorder, defaultClassToFunctionConverter),
        declarationWrapper: options.declarationWrapper,
        evalId: options.evalId,
        sourceAccessorName: options.sourceAccessorName,
        scope,
        nodes: babelNodes,
        ...options.classToFunction,
        transform: (parsed, options) => {
          classToFunctionTransformBabel(path, state, options);
        }
      };
    }

    // 3.2 Here we call out to the actual code transformation that installs the captured top level vars
    rewriteToCaptureTopLevelVariables(
      path,
      // FIXME: this weird remapping should be removed, completely unnessecary
      {
        footer: options.footer,
        header: options.header,
        topLevel: options.topLevel,
        scope: options.scope,
        es6ImportFuncId: options.es6ImportFuncId,
        es6ExportFuncId: options.es6ExportFuncId,
        ignoreUndeclaredExcept: undeclaredToTransform,
        exclude: blacklist,
        captureObj: varRecorder,
        declarationWrapper: options.declarationWrapper || undefined,
        classToFunction: es6ClassToFunctionOptions,
        evalId: options.evalId,
        sourceAccessorName: options.sourceAccessorName,
        keepTopLevelVarDecls: options.keepTopLevelVarDecls
      });
  }

  if (options.wrapInStartEndCall) {
    wrapInStartEndCall(path, {
      startFuncNode: options.startFuncNode,
      endFuncNode: options.endFuncNode
    }, state.parsed);
  }

  if (options.sourceURL) {
    t.addComment(path.node, 'trailing', '# sourceURL=' + options.sourceURL.replace(/\s/g, '_'));
  }
}

function isMochaTest (scope) {
  return !!Object.values(scope.bindings).filter(binding => binding.path.type === 'ImportSpecifier').map(binding => binding.path.parentPath).find(binding => binding.get('source.extra.rawValue').node?.match(/(mocha-es6|mocha-es6\/index\.js)$/));
}

export function livelyPreTranspile (api, options) {
  let isGlobal = true;

  if (options.module) {
    const { module } = options;
    let {
      sourceAccessorName,
      recorder,
      recorderName,
      varDefinitionCallbackName,
      embedOriginalCode = true
    } = module;

    isGlobal = recorderName === 'System.global';

    sourceAccessorName = embedOriginalCode ? sourceAccessorName : undefined;

    options = {
      ...options,
      moduleName: module.shortName(),
      topLevelVarRecorder: recorder,
      varRecorderName: recorderName,
      sourceAccessorName,
      dontTransform: [
        'global', 'self',
        '_moduleExport', '_moduleImport',
        'localStorage', // for Firefox, doesn't like to be called as a method, same as fetch, i.e. __lvVarRecorder.fetch
        module.recorderName, module.sourceAccessorName,
        'prompt', 'alert', 'fetch', 'getComputedStyle'
      ].concat(query.knownGlobals),
      recordGlobals: true,
      declarationWrapperName: varDefinitionCallbackName,
      evalId: module.nextEvalId(),
      currentModuleAccessor: t.CallExpression(
        t.MemberExpression(
          t.CallExpression(
            t.MemberExpression(t.MemberExpression(t.Identifier(recorderName), t.Identifier('System')), t.Identifier('get')),
            [t.StringLiteral('@lively-env')]),
          t.Identifier('moduleEnv')),
        [t.StringLiteral(module.id)])
    };

    options.header = (options.header || '') + (options.debug ? `console.log("[lively.modules] executing module ${module.id}");\n` : '');
    options.footer = options.footer || '';
    if (isGlobal) {
    // FIXME how to update exports in that case?
      delete options.declarationWrapperName;
    }
  }

  return {
    visitor: {
      Program (path, state) {
        if (!isGlobal) {
          const { module, sourceAccessorName, varRecorderName } = options;
          options.header += `SystemJS.get("@lively-env").evaluationStart("${module.id}");\n` +
            `var ${varRecorderName} = SystemJS.get("@lively-env").moduleEnv("${module.id}").recorder;\n` +
            (sourceAccessorName ? `\nvar ${sourceAccessorName} = ${JSON.stringify(state.file.code)};\n` : '');
          options.footer += `\nSystemJS.get("@lively-env").evaluationEnd("${module.id}");`;
          // also check for the mocha test!
          if (!isMochaTest(path.scope)) options.dontTransform?.push(...Object.keys(path.scope.globals));
          // A module compiled for debugging records its variables also where they are named like globals: the
          // debugger reads them from the recorder. Compiled code reaches the module system through the recorder's
          // System, and the code that the debugger rewrites reads undefined.
          if (module.debuggingEnabled && options.dontTransform) {
            const kept = [varRecorderName, sourceAccessorName, '_moduleExport', '_moduleImport', 'System', 'undefined'];
            options.dontTransform = options.dontTransform.filter(name => kept.includes(name) || !Object.hasOwn(path.scope.bindings, name));
          }
        }

        evalCodeTransform(path, state, options);
      }
    }
  };
}

function normalizeImportedNamespace (expr) {
  const m = t.Identifier('__modNS');
  const d = t.Identifier('__modDefault');
  const ns = t.Identifier('__normalizedNS');
  const k = t.Identifier('__modKey');
  return t.CallExpression(
    t.ArrowFunctionExpression(
      [m],
      t.BlockStatement([
        t.IfStatement(
          t.LogicalExpression(
            '||',
            t.LogicalExpression(
              '||',
              t.LogicalExpression(
                '||',
                t.UnaryExpression('!', t.cloneNode(m)),
                t.UnaryExpression('!', t.MemberExpression(t.cloneNode(m), t.Identifier('__useDefault')))
              ),
              t.UnaryExpression('!', t.MemberExpression(t.cloneNode(m), t.Identifier('default')))
            ),
            t.LogicalExpression(
              '&&',
              t.BinaryExpression(
                '!==',
                t.UnaryExpression('typeof', t.MemberExpression(t.cloneNode(m), t.Identifier('default'))),
                t.StringLiteral('object')
              ),
              t.BinaryExpression(
                '!==',
                t.UnaryExpression('typeof', t.MemberExpression(t.cloneNode(m), t.Identifier('default'))),
                t.StringLiteral('function')
              )
            )
          ),
          t.ReturnStatement(t.cloneNode(m))
        ),
        t.VariableDeclaration('var', [t.VariableDeclarator(t.cloneNode(d), t.MemberExpression(t.cloneNode(m), t.Identifier('default')))]),
        t.VariableDeclaration('var', [t.VariableDeclarator(t.cloneNode(ns), t.CallExpression(t.MemberExpression(t.Identifier('Object'), t.Identifier('create')), [t.cloneNode(m)]))]),
        t.ForOfStatement(
          t.VariableDeclaration('var', [t.VariableDeclarator(t.cloneNode(k))]),
          t.CallExpression(t.MemberExpression(t.Identifier('Object'), t.Identifier('getOwnPropertyNames')), [t.cloneNode(d)]),
          t.BlockStatement([
            t.IfStatement(
              t.LogicalExpression(
                '||',
                t.LogicalExpression(
                  '||',
                  t.BinaryExpression('===', t.cloneNode(k), t.StringLiteral('default')),
                  t.BinaryExpression('===', t.cloneNode(k), t.StringLiteral('__useDefault'))
                ),
                t.BinaryExpression('===', t.cloneNode(k), t.StringLiteral('__esModule'))
              ),
              t.ContinueStatement()
            ),
            t.IfStatement(
              t.BinaryExpression('in', t.cloneNode(k), t.cloneNode(ns)),
              t.ContinueStatement()
            ),
            t.ExpressionStatement(
              t.AssignmentExpression(
                '=',
                t.MemberExpression(t.cloneNode(ns), t.cloneNode(k), true),
                t.MemberExpression(t.cloneNode(d), t.cloneNode(k), true)
              )
            )
          ])
        ),
        t.ReturnStatement(t.cloneNode(ns))
      ])
    ),
    [expr]
  );
}

function rewriteToRegisterModuleToCaptureSetters (path, state, options) {
  // for rewriting the setters part in code like
  // ```js
  //   System.register(["a.js"], function (_export, _context) {
  //     var a, _rec;
  //     return {
  //       setters: [function(foo_a_js) { a = foo_a_js.x }],
  //       execute: function () { _rec.x = 23 + _rec.a; }
  //     };
  //   });
  // ```
  // This allows us to capture (and potentially re-export) imports and their
  // changes without actively running the module again.

  options = {
    captureObj: t.Identifier(options.varRecorderName || '__rec'),
    exclude: [],
    declarationWrapper: undefined,
    ...options
  };

  const { _renamedExports: renamedExports = {} } = state.opts.module || {};

  const printAst = () => babel.transformFromAstSync(path.node).code.slice(0, 300);
  const registerStmt = path.get('body').find(stmt => {
    const expr = stmt.get('expression').node;
    return (expr?.callee?.object?.name === 'System' || expr?.callee?.object?.name === 'SystemJS') &&
      expr?.callee?.property?.name === 'register';
  });
  if (!registerStmt) {
    throw new Error(`rewriteToRegisterModuleToCaptureSetters: input doesn't seem to be a System.register call: ${printAst()}...`);
  }
  const registerCall = registerStmt.get('expression');
  const registerBody = registerCall.get('arguments.1.body');
  const registerReturn = arr.last(registerBody.get('body'));

  if (registerReturn.node.type !== 'ReturnStatement') {
    throw new Error(`rewriteToRegisterModuleToCaptureSetters: input doesn't seem to be a System.register call, at return statement: ${printAst()}...`);
  }
  const setters = registerReturn.get('argument.properties').find(({ node: prop }) => prop.key.name === 'setters');
  if (!setters) {
    throw new Error(`rewriteToRegisterModuleToCaptureSetters: input doesn't seem to be a System.register call, at finding setters: ${printAst()}...`);
  }
  const execute = registerReturn.get('argument.properties').find(({ node: prop }) => prop.key.name === 'execute');
  if (!execute) {
    throw new Error(`rewriteToRegisterModuleToCaptureSetters: input doesn't seem to be a System.register call, at finding execute: ${printAst()}...`);
  }

  registerBody.get('directives').find(d => d.get('value.value').node === 'use strict')?.remove(); // remove the strict directive that systemjs appears to insert
  path.get('directives').find(d => d.get('value.value').node === 'format esm')?.remove(); // remove esm directive if still present

  // Static re-exports compile to a setter assignment and an _export call in
  // execute. Capture that relation so setter-only live updates keep the export.
  const exportFunctionName = registerCall.node.arguments[1].params[0]?.name;
  const exportedNamesByLocal = new Map();
  execute.get('value.body.body').forEach(stmt => {
    const call = stmt.node.expression;
    if (stmt.node.type === 'ExpressionStatement' && call?.type === 'CallExpression' &&
        call.callee.type === 'Identifier' && call.callee.name === exportFunctionName &&
        call.arguments[0]?.type === 'StringLiteral' &&
        call.arguments[1]?.type === 'Identifier') {
      const names = exportedNamesByLocal.get(call.arguments[1].name) || [];
      names.push(call.arguments[0].value);
      exportedNamesByLocal.set(call.arguments[1].name, names);
    }
  });

  setters.get('value.elements').forEach(pathToFun => {
    const fun = pathToFun.node;
    pathToFun.replaceWith(t.FunctionExpression(fun.id, [t.AssignmentPattern(fun.params[0], t.ObjectExpression([]))], t.BlockStatement(fun.body.body.flatMap(stmt => {
      if (stmt.type !== 'ExpressionStatement' ||
       stmt.expression.type !== 'AssignmentExpression' ||
       stmt.expression.left.type !== 'Identifier' ||
       options.exclude.includes(stmt.expression.left.name)) return [stmt];

      const id = stmt.expression.left;
      if (Object.hasOwn(renamedExports,id.name)) {
        id['x-lively-object-meta'] = { exportConflict: renamedExports[id.name] };
      }
      const rhsExpr = t.AssignmentExpression(
        stmt.expression.operator || '=',
        t.cloneNode(stmt.expression.left),
        normalizeImportedNamespace(t.cloneNode(stmt.expression.right))
      );
      const rhs = options.declarationWrapper
        ? declarationWrapperCall(
          options.declarationWrapper,
          id,
          t.StringLiteral(id.name),
          t.StringLiteral('var'),
          rhsExpr,
          options.captureObj,
          options)
        : rhsExpr;
      const captured = t.ExpressionStatement(t.AssignmentExpression('=', t.MemberExpression(options.captureObj, id), rhs));
      const exportedNames = exportedNamesByLocal.get(id.name) || [];
      return [captured, ...exportedNames.map(exportedName =>
        t.ExpressionStatement(t.CallExpression(t.Identifier('__livelyScheduleExport'), [t.StringLiteral(exportedName), t.Identifier(id.name)])))];
    }))));
  });

  if (exportedNamesByLocal.size) {
    const moduleId = t.StringLiteral(options.moduleId);
    const env = () => t.CallExpression(t.MemberExpression(t.Identifier('SystemJS'), t.Identifier('get')), [t.StringLiteral('@lively-env')]);
    const pendingExports = t.MemberExpression(env(), t.Identifier('pendingExportChanges'));
    const pendingForModule = () => t.MemberExpression(pendingExports, moduleId, true);
    const helper = t.FunctionDeclaration(t.Identifier('__livelyScheduleExport'), [t.Identifier('name'), t.Identifier('value')], t.BlockStatement([
      t.IfStatement(
        t.CallExpression(t.MemberExpression(t.Identifier('SystemJS'), t.Identifier('get')), [moduleId]),
        t.BlockStatement([
          t.VariableDeclaration('var', [t.VariableDeclarator(t.Identifier('pendingExports'), t.LogicalExpression('||', pendingForModule(), t.AssignmentExpression('=', pendingForModule(), t.ObjectExpression([]))))]),
          t.ExpressionStatement(t.AssignmentExpression('=', t.MemberExpression(t.Identifier('pendingExports'), t.Identifier('name'), true), t.Identifier('value')))
        ]))
    ]));
    registerBody.get('body.0').insertAfter(helper);
  }

  const execFunctionBody = execute.get('value.body.body');
  let captureInitialize = execFunctionBody.find(({ node: stmt }) =>
    stmt.type === 'ExpressionStatement' &&
                         stmt.expression.type === 'AssignmentExpression' &&
                         stmt.expression.left.name === options.captureObj.name) || execFunctionBody.find(({ node: stmt }) =>
    stmt.type === 'VariableDeclaration' &&
                         stmt.declarations[0].id &&
                         stmt.declarations[0].id.name === options.captureObj.name);

  if (captureInitialize) {
    registerBody.get('body.0').insertAfter(captureInitialize.node);
    captureInitialize.remove();
  }

  // FIXME: is this ever a thing?
  if (options.sourceAccessorName) {
    let origSourceInitialize = execFunctionBody.find(stmt =>
      stmt.type === 'ExpressionStatement' &&
                           stmt.expression.type === 'AssignmentExpression' &&
                           stmt.expression.left.name === options.sourceAccessorName) ||
      execFunctionBody.find(stmt =>
        stmt.type === 'VariableDeclaration' &&
                           stmt.declarations[0].id &&
                           stmt.declarations[0].id.name === options.sourceAccessorName);
    if (origSourceInitialize) {
      registerBody.get('body.0').insertAfter(origSourceInitialize.node);
      origSourceInitialize.remove();
    }
  }
}

export function livelyPostTranspile (api, options) {
  if (options.module) {
    const { module } = options;
    const captureObj = t.Identifier(module.recorderName);
    options = {
      captureObj,
      moduleId: module.id,
      topLevelVarRecorder: module.recorder,
      dontTransform: module.dontTransform,
      declarationWrapper: t.MemberExpression(
        captureObj,
        t.StringLiteral(module.varDefinitionCallbackName), true)
    };
  }

  return {
    visitor: {
      Program: {
        exit (path, state) {
          if (!options.topLevelVarRecorder) {
            path.stop();
            return;
          }

          let blacklist = (options.dontTransform || []).concat(['arguments']);
          rewriteToRegisterModuleToCaptureSetters(path, state, { exclude: blacklist, ...options });
        }
      }
    }
  };
}

export function livelyModuleLoadTranspile (api, options) {
  return {
    visitor: {
      CallExpression (path) {
        if (path.get('callee.property').node?.name === 'register' &&
           path.get('callee.object.name').node === 'System') {
          options.depNames.push(...path.node.arguments[0].elements.map(ea => ea.value));
          const declareFuncNode = path.node.arguments[1];
          const body = path.parentPath;
          // maybe need to be all wrapped in expression statements?
          body.replaceWithMultiple([
            varDecl('SystemJS', t.Identifier('System')),
            varDecl('__moduleName', t.StringLiteral(options.module.fullName())),
            t.ExpressionStatement(declareFuncNode)
          ]);
          t.addComment(body.node, 'trailing', '# sourceURL=' + options.module.fullName());

          path.stop(); // do not proceed with anything
        }
      }
    }
  };
}

/** Parses module `source` with the syntax plugins of `System.babelOptions`, such as JSX. */
export function parseModule (System, source) {
  return babel.parse(source, { ...System.babelOptions, sourceType: 'module' });
}

/**
 * Whether module `source` contains a debugger statement. The source is parsed with the
 * syntax plugins of `System.babelOptions`, such as JSX.
 */
export function containsDebuggerStatement (System, source) {
  let found = false;
  babel.traverse(parseModule(System, source), {
    DebuggerStatement (path) { found = true; path.stop(); }
  });
  return found;
}

class BabelTranspiler {
  constructor (System, moduleId, env) {
    this.System = System;
    this.moduleId = moduleId;
    this.env = env;
  }

  containsDebuggerStatement (source) { return containsDebuggerStatement(this.System, source); }

  parse (source) { return parseModule(this.System, source); }

  transpileDoit (source) {
    // wrap in async function so we can use await top-level
    let System = this.System;
    var source = '(async function(__rec) {\n' + source.replace(/(\/\/# sourceURL=.+)$|$/, '\n}).call(this);\n$1'); // eslint-disable-line no-var
    let opts = System.babelOptions || {};
    let needsBabel = (opts.plugins && opts.plugins.length) || (opts.presets && opts.presets.length);
    return needsBabel
      ? babel.transform(source, opts).code
      : source;
  }

  transpileModule (source, options) {
    let System = this.System;
    let opts = Object.assign({}, System.babelOptions);
    opts.sourceFileName = options.module?.id;
    opts.sourceType = 'module';
    opts.plugins = opts.plugins
      ? opts.plugins.slice()
      : [
          [livelyPreTranspile, options],
          dynamicImport,
          systemjsTransform,
          // choose either one
          options.esmLoad ? [livelyModuleLoadTranspile, options] : [livelyPostTranspile, options]
        ];
    return babel.transform(source, opts);
  }
}

function isBrowserSystem (System) {
  try {
    if (System?.get?.('@system-env')?.browser) return true;
  } catch (_) {}
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isNodeSystem (System) {
  try {
    const env = System?.get?.('@system-env');
    if (env) return !!env.node && !env.browser && !env.nw;
  } catch (_) {}
  return !isBrowserSystem(System) &&
    typeof process !== 'undefined' &&
    !!process.versions?.node;
}
// setupBabelTranspiler(System)
export function setupBabelTranspiler (System) {
  const useNodeRequire = isNodeSystem(System) && (!!System._nodeRequire || typeof require !== 'undefined');
  if (useNodeRequire) {
    System._nodeRequire ||= eval('require'); // hack to enable dynamic requires in bundles
  } else if (isBrowserSystem(System)) {
    delete System._nodeRequire;
  }
  if (useNodeRequire && typeof global !== 'undefined') {
    global.__webpack_require__ = global.__non_webpack_require__ = System._nodeRequire;
  }

  System.global = isBrowserSystem(System)
    ? (typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis)
    : (typeof global === 'undefined' ? globalThis : global);
  System.trace = true; // in order to harvest more metadata for lively.modules
  if (System._nodeRequire) {
    const Module = System._nodeRequire('module');
    // wrap _load() such that it attaches the __esModule flag to each imported native module
    // this ensures the interoperability to 0.21 SystemJS
    const origLoad = Module._load;
    // this also overrides native requires, which is not what we want really
    Module._load = (...args) => {
      let exports = origLoad(...args);
      const isCoreModule = Module.isBuiltin(args[0]);
      if (isCoreModule && !args[1].loaded && !exports.prototype) {
        const newExports = Object.create(exports.prototype || {});
        for (const key in Object.getOwnPropertyDescriptors(exports)) {
          newExports[key] = exports[key];
        }
        if (!newExports.default) newExports.default = newExports;
        newExports.__esModule = true;
        return newExports;
      }
      return exports;
    };
  }

  function translate (load, opts) {
    const { code, map } = new BabelTranspiler(this, load.name, {}).transpileModule(load.source, { ...opts, module: load.metadata.module });
    load.metadata.sourceMap = map;
    return code;
  }
  System.set('lively.transpiler.babel', System.newModule({ default: BabelTranspiler, translate }));
  System._loader.transpilerPromise = Promise.resolve({ translate });
  System.translate = async (load, opts) => await translate.bind(System)(load, opts);
  System.config({
    transpiler: 'lively.transpiler.babel',
    babelOptions: {
      sourceMaps: true,
      compact: false, // for some reason, the compact options messes up the source maps on a per module basis
      comments: false,
      presets: []
    }
  });
}
