import { runEval } from 'lively.vm';
import { parse, query, transform, withMozillaAstDo } from 'lively.ast';

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** The names `source` declares at its top level; none if it does not parse. */
function declaredNames (source) {
  try {
    return new Set(query.topLevelDeclsAndRefs(transform.transformSingleExpression(source)).declaredNames);
  } catch (err) { return new Set(); }
}

/**
 * The `this` expressions in `node` that refer to the receiver of the code around it: none inside a non-arrow
 * function, a class field initializer or a static block, which have a receiver of their own.
 */
function receiverReferences (node, found = []) {
  withMozillaAstDo(node, null, (next, child) => {
    if (child.type === 'ThisExpression') found.push(child);
    else if (['PropertyDefinition', 'AccessorProperty'].includes(child.type)) { if (child.computed) receiverReferences(child.key, found); }
    else if (!['FunctionDeclaration', 'FunctionExpression', 'StaticBlock'].includes(child.type)) next();
  });
  return found;
}

/** `source` with `__lvVarRecorder.this` in place of its receiver references; `source` itself if it does not parse. */
function readingReceiverFromRecorder (source) {
  const code = transform.transformSingleExpression(source);
  let references;
  try { references = receiverReferences(parse(code)); } catch (err) { return source; }
  return references.sort((a, b) => b.start - a.start)
    .reduce((result, { start, end }) => result.slice(0, start) + '__lvVarRecorder.this' + result.slice(end), code);
}

/**
 * Evaluate `source` with lively.vm in a chain of scopes, innermost first. Each
 * scope is `{bindings, setBinding?}`; `setBinding(name, value)` handles
 * assignments to its bindings. Free variables resolve through the chain, then
 * as globals. Declarations of `source` are recorded in the bindings of the
 * scope of type 'workspace', also where another scope binds the same name; an
 * assignment to an undeclared name assigns a global. `this` and `arguments`
 * are the first such bindings. The evaluated code is sloppy, which converts an
 * undefined, null or primitive `this`; with such a receiver, `source` reads
 * `this` from the bindings instead.
 */
export function evaluateInDebuggerScopes (source, scopes = []) {
  source = String(source || '');
  const workspace = scopes.find(scope => scope.type === 'workspace')?.bindings || {}, declared = declaredNames(source);
  const find = key => declared.has(key) ? { bindings: workspace } : scopes.find(scope => own(scope.bindings, key));
  const recorder = new Proxy(workspace, {
    ownKeys: () => [...new Set(scopes.flatMap(scope => Object.keys(scope.bindings)))],
    getOwnPropertyDescriptor: (target, key) => own(target, key)
      ? Reflect.getOwnPropertyDescriptor(target, key)
      : find(key) && { value: undefined, writable: true, enumerable: true, configurable: true },
    get: (target, key) => (find(key) || { bindings: target }).bindings[key],
    set (target, key, value) {
      const scope = find(key);
      if (scope?.setBinding) scope.setBinding(key, value);
      else (scope ? scope.bindings : target)[key] = value;
      return true;
    }
  });
  const receiver = find('this'), thisValue = receiver ? receiver.bindings.this : globalThis;
  const result = runEval(Object(thisValue) === thisValue ? source : readingReceiverFromRecorder(source), {
    sync: true, topLevelVarRecorder: recorder, transformES6Classes: false, context: thisValue,
    // lively.vm does not record `arguments`; this binding names the frame's arguments.
    header: find('arguments') ? 'let arguments = __lvVarRecorder.arguments;\n' : ''
  });
  if (result.isError) throw result.value;
  return result.value;
}
