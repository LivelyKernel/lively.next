import { query, parseFunction, escodegen, withMozillaAstDo } from 'lively.ast';

const captures = new WeakMap();
const functionTypes = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'];

/** `[name, kind]` of every let/const binding declared by the VariableDeclarations among `nodes`. */
export function lexicalDeclarations(nodes) {
  return nodes.filter(node => node.type === 'VariableDeclaration' && node.kind !== 'var')
    .flatMap(node => query.helpers.declIds(node.declarations.map(decl => decl.id)).map(id => [id.name, node.kind]));
}

/** The names that the patterns `nodes` declare. */
function declaredNames(nodes) { return new Set(query.helpers.declIds(nodes).map(id => id.name)); }

/** The let, const, class and function declarations that a block of `statements` binds. */
function blockNames(statements) {
  return new Set([...lexicalDeclarations(statements).map(([name]) => name),
    ...statements.filter(node => ['FunctionDeclaration', 'ClassDeclaration'].includes(node.type) && node.id).map(node => node.id.name)]);
}

/**
 * The var and function declarations of the function `fn` outside of nested functions: the functions of its body,
 * and those of its blocks that sloppy code also binds as variables of `fn` (see annexBFunctions).
 */
function varNames(fn) {
  const names = new Set(), body = fn.body, annexB = annexBFunctions(fn);
  withMozillaAstDo(body, null, (next, node) => {
    if (node !== body && functionTypes.includes(node.type)) {
      if (node.type === 'FunctionDeclaration' && (body.body.includes(node) || annexB.has(node))) names.add(node.id.name);
      return;
    }
    if (node.type === 'VariableDeclaration' && node.kind === 'var') declaredNames(node.declarations.map(decl => decl.id)).forEach(name => names.add(name));
    next();
  });
  return names;
}

/** Whether the body of the function or program `fn` starts with a 'use strict' directive. */
function hasUseStrictDirective(fn) {
  const body = fn.type === 'Program' ? fn : fn.body;
  return (body?.type === 'BlockStatement' || body?.type === 'Program') && body.body.some(statement => statement.directive === 'use strict');
}

/**
 * Mark the functions in `root` that a function around them with a 'use strict' directive makes strict code, as the
 * debugger compiles them together with `root` (see isStrictFunction).
 */
export function markStrictFunctions(root) {
  const visit = (node, strict) => {
    if (!node || typeof node.type !== 'string') return;
    if (functionTypes.includes(node.type)) {
      if (strict) node.inStrictCode = true;
      strict ||= hasUseStrictDirective(node);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, strict));
      else if (value && typeof value.type === 'string') visit(value, strict);
    }
  };
  visit(root, root.type === 'Program' && hasUseStrictDirective(root));
  return root;
}

/** Whether the function `fn` is strict code: it or a function around it has a 'use strict' directive (see markStrictFunctions). */
export function isStrictFunction(fn) { return !!fn.inStrictCode || hasUseStrictDirective(fn); }

const annexBCache = new WeakMap();
/**
 * The function declarations of the blocks and switch statements of the function `fn` that sloppy code also binds as
 * variables of `fn` (ECMAScript Annex B.3.3): plain functions whose name neither a parameter nor a let, const or
 * class declaration around them declares. Strict code binds them in their block only.
 */
export function annexBFunctions(fn) {
  if (annexBCache.has(fn)) return annexBCache.get(fn);
  const found = new Set(), body = fn.type === 'Program' ? fn : fn.body, strict = isStrictFunction(fn);
  const lexicalNames = statements => new Set([...lexicalDeclarations(statements).map(([name]) => name),
    ...statements.filter(node => node.type === 'ClassDeclaration' && node.id).map(node => node.id.name)]);
  const visit = (node, outer) => {
    if (!node || typeof node.type !== 'string' || functionTypes.includes(node.type)) return;
    let statements;
    if (node.type === 'BlockStatement') statements = node.body;
    else if (node.type === 'SwitchStatement') { visit(node.discriminant, outer); statements = node.cases.flatMap(switchCase => switchCase.consequent); }
    if (statements) {
      for (const statement of statements) if (statement.type === 'FunctionDeclaration' && !statement.generator && !statement.async &&
          !outer.some(names => names.has(statement.id.name))) found.add(statement);
      const inner = [...outer, blockNames(statements), lexicalNames(statements)];
      return statements.forEach(statement => visit(statement, inner));
    }
    let scope = outer;
    if (node.type === 'CatchClause' && node.param) scope = [...outer, declaredNames([node.param])];
    const head = node.type === 'ForStatement' ? node.init : ['ForInStatement', 'ForOfStatement'].includes(node.type) ? node.left : null;
    if (head?.type === 'VariableDeclaration' && head.kind !== 'var') scope = [...outer, declaredNames(head.declarations.map(decl => decl.id))];
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, scope));
      else if (value && typeof value.type === 'string') visit(value, scope);
    }
  };
  if (!strict && body && (body.type === 'BlockStatement' || body.type === 'Program')) {
    const outer = [declaredNames(fn.params || []), lexicalNames(body.body)];
    body.body.forEach(statement => visit(statement, outer));
  }
  annexBCache.set(fn, found);
  return found;
}

/**
 * The Identifier nodes in the function `fn` that reference a binding outside of `fn`. A function binds its
 * parameters, `arguments`, its var and function declarations and, as a function expression, its name;
 * parameter defaults do not see the declarations of the body. Blocks, switch statements and loop heads bind
 * their let, const, class and function declarations, catch clauses their parameter, a class its name in its body.
 */
export function freeIdentifiers(fn) {
  const free = [];
  const isBound = (scopes, name) => scopes.some(scope => scope.has(name));
  const visitPattern = (node, scopes) => {
    if (!node || node.type === 'Identifier') return;
    if (node.type === 'AssignmentPattern') { visitPattern(node.left, scopes); visit(node.right, scopes); }
    else if (node.type === 'RestElement') visitPattern(node.argument, scopes);
    else if (node.type === 'ArrayPattern') node.elements.forEach(element => visitPattern(element, scopes));
    else if (node.type === 'ObjectPattern') node.properties.forEach(property => {
      if (property.type === 'RestElement') return visitPattern(property.argument, scopes);
      if (property.computed) visit(property.key, scopes);
      visitPattern(property.value, scopes);
    });
    else visit(node, scopes);
  };
  const visit = (node, scopes) => {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Identifier': if (!isBound(scopes, node.name)) free.push(node); return;
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
        const params = declaredNames(node.params);
        if (node.type !== 'ArrowFunctionExpression') params.add('arguments');
        const outer = [...scopes, ...node.type === 'FunctionExpression' && node.id ? [new Set([node.id.name])] : [], params];
        node.params.forEach(param => visitPattern(param, outer));
        if (node.body.type !== 'BlockStatement') return visit(node.body, outer);
        const inner = [...outer, new Set([...varNames(node), ...blockNames(node.body.body)])];
        return node.body.body.forEach(statement => visit(statement, inner));
      }
      case 'BlockStatement': { const inner = [...scopes, blockNames(node.body)]; return node.body.forEach(statement => visit(statement, inner)); }
      case 'SwitchStatement': {
        visit(node.discriminant, scopes);
        const inner = [...scopes, blockNames(node.cases.flatMap(switchCase => switchCase.consequent))];
        return node.cases.forEach(switchCase => { visit(switchCase.test, inner); switchCase.consequent.forEach(statement => visit(statement, inner)); });
      }
      case 'CatchClause': {
        const inner = [...scopes, declaredNames(node.param ? [node.param] : [])];
        visitPattern(node.param, inner);
        return visit(node.body, inner);
      }
      case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': {
        const head = node.type === 'ForStatement' ? node.init : node.left;
        const inner = head?.type === 'VariableDeclaration' && head.kind !== 'var' ? [...scopes, declaredNames(head.declarations.map(decl => decl.id))] : scopes;
        return ['init', 'test', 'update', 'left', 'right', 'body'].forEach(key => visit(node[key], inner));
      }
      case 'VariableDeclaration': return node.declarations.forEach(decl => { visitPattern(decl.id, scopes); visit(decl.init, scopes); });
      case 'ClassDeclaration': case 'ClassExpression': {
        const inner = node.id ? [...scopes, new Set([node.id.name])] : scopes;
        visit(node.superClass, inner);
        return visit(node.body, inner);
      }
      case 'StaticBlock': { const inner = [...scopes, blockNames(node.body)]; return node.body.forEach(statement => visit(statement, inner)); }
      case 'MemberExpression': visit(node.object, scopes); if (node.computed) visit(node.property, scopes); return;
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition':
        if (node.computed) visit(node.key, scopes);
        return visit(node.value, scopes);
      case 'LabeledStatement': return visit(node.body, scopes);
      case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, scopes));
      else if (value && typeof value.type === 'string') visit(value, scopes);
    }
  };
  visit(fn, []);
  return free;
}

/** Find the lexical receiver/arguments used by an arrow, including nested arrows. */
export function lexicalCaptures(node) {
  if (node.type !== 'ArrowFunctionExpression') return {this: false, arguments: false, newTarget: false};
  if (captures.has(node)) return captures.get(node);
  const result = {this: false, arguments: false, newTarget: false};
  const visit = (scope, argumentsBound = false) => {
    if (['FunctionDeclaration', 'FunctionExpression'].includes(scope.node.type)) return;
    argumentsBound ||= query.declarationsOfScope(scope, true).some(id => id.name === 'arguments');
    result.this ||= !!scope.thisRefs.length;
    result.arguments ||= !argumentsBound && scope.refs.some(ref => ref.name === 'arguments');
    scope.subScopes.forEach(child => visit(child, argumentsBound));
  };
  // Parsed inside a function, the arrow may read new.target.
  let scope = query.scopes(parseFunction('function () { return ' + escodegen.generate(node) + '; }', {sourceType: 'script'}));
  while (scope.node.type !== 'ArrowFunctionExpression') scope = scope.subScopes[0];
  visit(scope);
  withMozillaAstDo(node, null, (next, child) => {
    if (child.type === 'FunctionDeclaration' || child.type === 'FunctionExpression') return;
    if (child.type === 'MetaProperty' && child.meta.name === 'new') result.newTarget = true;
    next();
  });
  captures.set(node, result);
  return result;
}
