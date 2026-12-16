import { Path, arr } from 'lively.lang';
import { parse, stringify, query, nodes, BaseVisitor as Visitor } from 'lively.ast';
import { queryNodes } from 'lively.ast/lib/query.js';
const acornNodes = {
  exportDefaultDecl: (declaration) => {
    return {
      declaration,
      type: 'ExportDefaultDeclaration'
    };
  },
  conditional: nodes.conditional,
  binaryExpr: (op, left, right) => nodes.binaryExpr(left, op, right),
  logicalExpr: (op, left, right) => ({ type: 'LogicalExpression', operator: op, left, right }),
  unaryExpr: (operator, argument) => {
    return { type: 'UnaryExpression', operator, argument };
  },
  updateExpr: (operator, argument, prefix) => ({ type: 'UpdateExpression', operator, argument, prefix }),
  sqncExpr: (expressions) => nodes.sqncExpr(...expressions),
  arrayExpr: (elements) => {
    return {
      elements, type: 'ArrayExpression'
    };
  },
  exprStmt: (expr) => nodes.exprStmt(expr),
  ifStmt: nodes.ifStmt,
  funcCall: (func, args) => nodes.funcCall(func, ...args),
  id: (name) => nodes.id(name),
  assign: (operator, left, right) => nodes.assign(left, right),
  member: nodes.member,
  block: (stmts) => nodes.block(...stmts),
  literal: (val) => nodes.literal(val),
  property: (kind, key, val) => nodes.prop(key, val),
  returnStmt: nodes.returnStmt,
  arrowFuncExpr: (args, body, isAsync = false) => nodes.funcExpr({ arrow: true, expression: false, generator: false, isAsync }, args, ...body.body),
  funcExpr: (id, args, body, generator, isAsync) => nodes.funcExpr({ id, expression: false, generator, isAsync }, args, ...body.body),
  objectLiteral: (props) => nodes.objectLiteral(props.map(prop => [prop.key, prop.value]).flat()),
  varDecl: nodes.varDecl,
  declaration: (kind, declarations) => ({
    type: 'VariableDeclaration',
    kind: kind || 'var',
    declarations: declarations || []
  }),
  declarator: (id, init) => ({
    type: 'VariableDeclarator', id, init
  }),
  parse
};

function isFunctionNode (node) {
  return node.type === 'ArrowFunctionExpression' ||
       node.type === 'FunctionExpression' ||
       node.type === 'FunctionDeclaration';
}

const firstIdRe = /^[^_a-z]/i;
const trailingIdRe = /[^_a-z0-9]/ig;
function ensureIdentifier (name) {
  return name
    .replace(firstIdRe, '_')
    .replace(trailingIdRe, '_');
}

/**
 * The property that stands for the private name `key` (`#x` of acorn or Babel): `_x`, as the SWC class transform
 * lowers private names. Answers undefined for other keys.
 */
export function privateKeyName (key) {
  if (key.type === 'PrivateIdentifier') return '_' + key.name;
  if (key.type === 'PrivateName') return '_' + key.id.name;
}

/**
 * The member expression `this.<key>` of the class field `field`. A computed key is the variable that holds its
 * property key (see computedKeys).
 */
function fieldTarget (field, options) {
  const { member, id, literal } = options.nodes;
  const { key, computed } = field;
  const name = privateKeyName(key) || (!computed && key.type === 'Identifier' && key.name);
  if (name) return member(id('this'), id(name));
  return member(id('this'), computed ? id(field[computedKeySymbol]) : literal(key.value), true);
}

/**
 * Declarations of the variables that hold the property keys of the computed keys of the methods, accessors and
 * fields of `members`, in their order: a class evaluates each computed key, and converts it to a property key,
 * once, when it is defined.
 */
function computedKeys (members, options) {
  const { varDecl, id, funcCall, member } = options.nodes;
  return members.filter(element => element.computed).map((element, i) => varDecl(
    id(element[computedKeySymbol] = `__lively_key_${i}__`),
    funcCall(member(options.functionNode, id('_propertyKey')), [element.key])));
}

function classFieldsInitialization (nodes, options) {
  const { assign, id, exprStmt } = options.nodes;
  return nodes.map(field => exprStmt(assign('=', fieldTarget(field, options), field.value === null ? id('null') : field.value)));
}

/**
 * A function that initializes the static fields and runs the static blocks of a class, in their order of definition,
 * with the class as `this`. It answers the class.
 */
function staticInitialization (elements, options) {
  const { assign, id, exprStmt, funcCall, arrowFuncExpr, block, funcExpr, returnStmt } = options.nodes;
  const statements = elements.map(element => element.type === 'StaticBlock'
    ? exprStmt(funcCall(arrowFuncExpr([], block(element.body)), []))
    : exprStmt(assign('=', fieldTarget(element, options), element.value ?? id('undefined'))));
  const initializer = funcExpr(null, [], block([...statements, returnStmt(id('this'))]));
  initializer[methodKindSymbol] = 'static';
  return initializer;
}

/** Answers `classInitialization`, followed by the static initialization of `elements` if there are any. */
function withStaticInitialization (classInitialization, elements, options) {
  if (!elements.length) return classInitialization;
  const { funcCall, member, id } = options.nodes;
  return funcCall(member(staticInitialization(elements, options), id('call')), [classInitialization]);
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

/**
 * Transforms a class definition to a function like:
 * function CLASS() {
 *   var firstArg = arguments[0];
 *   if (firstArg && firstArg[Symbol.for("lively-instance-restorer")]) {
 *     // for deserializing instances just do nothing
 *   } else {
 *     this._privateField1 = field1Value;
 *     this._field2 = field2Value;
 *     // automatically call the initialize method
 *     this[Symbol.for("lively-instance-initialize")].apply(this, arguments);
 *   }
 * }
 * @param {string} name - The name of the class that is being defined.
 * @param {object[]} fields - The set of custom class fields that were defined by the code.
 */

function constructorTemplate (name, fields, options) {
  const n = options.nodes;
  const constructor = n.funcExpr(name ? n.id(name) : null, [n.id('__first_arg__')],
    n.block([n.ifStmt(
      n.logicalExpr(
        '&&',
        n.id('__first_arg__'),
        n.member(n.id('__first_arg__'), n.funcCall(n.member(n.id('Symbol'), n.id('for')), [n.literal('lively-instance-restorer')]), true)),
      n.block([]),
      n.block(
        [...classFieldsInitialization(fields, options),
          n.returnStmt(
            n.funcCall(
              n.member(
                n.member(n.id('this'), n.funcCall(n.member(n.id('Symbol'), n.id('for')), [n.literal('lively-instance-initialize')]), true),
                n.id('apply')), [n.id('this'), n.id('arguments')]))]))]));
  constructor[methodKindSymbol] = 'proto';
  return constructor;
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

const isTransformedClassVarDeclSymbol = Symbol();
const methodKindSymbol = Symbol();
const computedKeySymbol = Symbol();
const propertiesGetterSymbol = Symbol();
const tempLivelyClassVar = '__lively_class__';
const tempLivelyClassHolderVar = '__lively_classholder__';
// The name of an anonymous default-exported class, as the SWC class transform names it.
const anonymousDefaultClassName = '__default_class_0__';

/**
 * The property of a class node that a compiler for debugging sets to the expression of the binding cells of the
 * variables around the class that its methods use, or to null when the debugger cannot reach one of them. The
 * transform passes it to `initializeClass`, which records the methods where the class is defined.
 */
export const classDebugBindings = Symbol('lively-class-debug-bindings');

/**
 * Whether the function that defines a class named `name` binds that name to the class,
 * as the body of a native class does. The function's own variables keep their meaning.
 * @param { string } name
 * @returns { boolean }
 */
export function bindsClassNameInBody (name) {
  return name !== tempLivelyClassVar && name !== tempLivelyClassHolderVar;
}

/** The parameter of the function that defines a class, which passes the superclass. */
function superclassParameter (className) {
  return className === 'superclass' ? '__lively_superclass__' : 'superclass';
}

function splitExportDefaultWithClass (node, classHolder, options) {
  const n = options.nodes;
  return !node.declaration || !node.declaration[isTransformedClassVarDeclSymbol]
    ? node
    : [node.declaration, n.exportDefaultDecl(node.declaration.declarations[0].id)];
}

function replaceSuper (node, state, path, options) {
  if (state.currentMethod === null) return node;
  // just super
  console.assert(node.type === 'Super');
  const n = options.nodes;

  let { currentMethod } = state;
  if (!currentMethod) {
    console.warn(`[lively.classes] Trying to transform es6 class but got super call outside a method! ${stringify(node)} in ${path.join('.')}`);
  }

  let [parentReferencedAs, referencedAs] = path.slice(-2);
  if ((parentReferencedAs === 'callee' && referencedAs === 'object') || referencedAs === 'callee') { return node; } // deal with this in replaceSuperCall

  let methodHolder = currentMethod && currentMethod[methodKindSymbol] === 'static'
    ? n.funcCall(n.member(n.id('Object'), n.id('getPrototypeOf')), [n.id(tempLivelyClassVar)])
    : n.funcCall(n.member(n.id('Object'), n.id('getPrototypeOf')), [n.member(n.id(tempLivelyClassVar), n.id('prototype'))]);

  return methodHolder;
}

/** The key of the `super` member expression `node`: its computed expression, or its name. */
function superPropertyKey ({ property, computed }, options) {
  return computed ? property : options.nodes.literal(property.name);
}

function replaceSuperMethodCall (node, state, path, options) {
  if (state.currentMethod === null) return node;
  // like super.foo()
  console.assert(node.type === 'CallExpression');
  console.assert(node.callee.object.type === 'Super');
  const n = options.nodes;
  return n.funcCall(
    n.member(
      n.funcCall(
        n.member(options.functionNode, n.id('_get')),
        [replaceSuper(node.callee.object, state, path.concat(['callee', 'object']), options),
          superPropertyKey(node.callee, options),
          n.id('this')]),
      n.id('call')),
    [n.id('this'), ...node.arguments]);
}

function replaceDirectSuperCall (node, state, path, options) {
  if (state.currentMethod === null) return node;
  // like super()
  console.assert(node.type === 'CallExpression');
  console.assert(node.callee.type === 'Super');
  const n = options.nodes;
  const f = n.funcCall(
    n.member(
      n.funcCall(
        n.member(options.functionNode, n.id('_get')),
        [replaceSuper(node.callee, state, path.concat(['callee']), options),
          n.funcCall(n.member(n.id('Symbol'), n.id('for')), [n.literal('lively-instance-initialize')]),
          n.id('this')]),
      n.id('call')),
    [n.id('this'), ...node.arguments]);
  return n.assign('=', n.id('_this'), f);
}

function replaceSuperGetter (node, state, path, options) {
  if (state.currentMethod === null) return node;
  console.assert(node.type === 'MemberExpression');
  console.assert(node.object.type === 'Super');
  const n = options.nodes;
  return n.funcCall(
    n.member(options.functionNode, n.id('_get')),
    [replaceSuper(node.object, state, path.concat(['object']), options),
      superPropertyKey(node, options),
      n.id('this')]);
}

/** A fresh literal key node when `memberNode` has a static or literal computed key, or null otherwise. */
function superStaticKey ({ property, computed }, options) {
  if (!computed) return options.nodes.literal(property.name);
  if (property.type === 'Literal' || property.type === 'StringLiteral' || property.type === 'NumericLiteral') {
    return options.nodes.literal(property.value);
  }
  return null;
}

function isDirectiveStmt (stmt) {
  return stmt?.type === 'ExpressionStatement' &&
    stmt.expression?.type === 'Literal' &&
    typeof stmt.expression.value === 'string';
}

function hoistTempsIntoFunction (fnNode, tempNames, options, withPositions) {
  if (!tempNames.length) return;
  const n = options.nodes;
  const decls = tempNames.map(name => n.varDecl(n.id(name), null));
  if (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement') {
    const origBody = fnNode.body;
    const retStmt = n.returnStmt(origBody);
    fnNode.body = n.block([...decls, retStmt]);
    fnNode.expression = false;
    if (withPositions && Number.isFinite(origBody.start)) {
      const pos = origBody.loc
        ? { start: origBody.start, end: origBody.end, loc: origBody.loc }
        : { start: origBody.start, end: origBody.end };
      withPosition(fnNode.body, pos);
    }
    return;
  }
  const stmts = fnNode.body.body;
  let insertIdx = 0;
  while (insertIdx < stmts.length && isDirectiveStmt(stmts[insertIdx])) insertIdx++;
  if (withPositions && Number.isFinite(fnNode.body.start)) {
    const pos = bracePosition(fnNode.body, false);
    for (const decl of decls) withPosition(decl, pos);
  }
  stmts.splice(insertIdx, 0, ...decls);
}

function replaceSuperSetter (node, state, path, options) {
  if (state.currentMethod === null) return node;
  console.assert(node.type === 'AssignmentExpression');
  console.assert(node.left.object.type === 'Super');
  const n = options.nodes;
  const holder = () => replaceSuper(node.left.object, state, path.concat(['left', 'object']), options);
  const setCall = (keyNode, valueNode) => n.funcCall(
    n.member(options.functionNode, n.id('_set')),
    [holder(), keyNode, valueNode, n.id('this')]);
  if (node.operator === '=') {
    return setCall(superPropertyKey(node.left, options), node.right);
  }
  const getCall = keyNode => n.funcCall(
    n.member(options.functionNode, n.id('_get')),
    [holder(), keyNode, n.id('this')]);
  const isLogical = node.operator === '&&=' || node.operator === '||=' || node.operator === '??=';
  const op = node.operator.slice(0, -1);
  if (superStaticKey(node.left, options)) {
    const key = () => superStaticKey(node.left, options);
    return isLogical
      ? n.logicalExpr(op, getCall(key()), setCall(key(), node.right))
      : setCall(key(), n.binaryExpr(op, getCall(key()), node.right));
  }
  const propertyKeyCall = n.funcCall(n.member(options.functionNode, n.id('_propertyKey')), [node.left.property]);
  const keyVar = state.allocateTemp?.('lively_super_key');
  if (keyVar) {
    const expr = isLogical
      ? n.logicalExpr(op, getCall(n.id(keyVar)), setCall(n.id(keyVar), node.right))
      : setCall(n.id(keyVar), n.binaryExpr(op, getCall(n.id(keyVar)), node.right));
    return n.sqncExpr([
      n.assign('=', n.id(keyVar), propertyKeyCall),
      expr
    ]);
  }
  const fallbackKey = '__lively_super_key__';
  const expr = isLogical
    ? n.logicalExpr(op, getCall(n.id(fallbackKey)), setCall(n.id(fallbackKey), node.right))
    : setCall(n.id(fallbackKey), n.binaryExpr(op, getCall(n.id(fallbackKey)), node.right));
  return n.funcCall(
    n.arrowFuncExpr([n.id(fallbackKey)], n.block([n.returnStmt(expr)])),
    [propertyKeyCall]);
}

function replaceSuperUpdate (node, state, path, options) {
  if (state.currentMethod === null) return node;
  console.assert(node.type === 'UpdateExpression');
  console.assert(node.argument.object.type === 'Super');
  const n = options.nodes;
  const holder = () => replaceSuper(node.argument.object, state, path.concat(['argument', 'object']), options);
  const getCall = keyNode => n.funcCall(
    n.member(options.functionNode, n.id('_get')),
    [holder(), keyNode, n.id('this')]);
  const setCall = (keyNode, valueNode) => n.funcCall(
    n.member(options.functionNode, n.id('_set')),
    [holder(), keyNode, valueNode, n.id('this')]);
  const staticKey = superStaticKey(node.argument, options);
  if (staticKey) {
    const valVar = state.allocateTemp?.('lively_super_val');
    if (valVar) {
      if (node.prefix) {
        return n.sqncExpr([
          n.assign('=', n.id(valVar), getCall(staticKey)),
          setCall(superStaticKey(node.argument, options), n.updateExpr(node.operator, n.id(valVar), true))
        ]);
      }
      const resVar = state.allocateTemp('lively_super_res');
      return n.sqncExpr([
        n.assign('=', n.id(valVar), getCall(staticKey)),
        n.assign('=', n.id(resVar), n.updateExpr(node.operator, n.id(valVar), false)),
        setCall(superStaticKey(node.argument, options), n.id(valVar)),
        n.id(resVar)
      ]);
    }
    const fallbackVal = '__lively_super_val__';
    const fallbackRes = '__lively_super_res__';
    const body = node.prefix
      ? [n.returnStmt(setCall(staticKey, n.updateExpr(node.operator, n.id(fallbackVal), true)))]
      : [
          n.varDecl(n.id(fallbackRes), n.updateExpr(node.operator, n.id(fallbackVal), false)),
          n.exprStmt(setCall(staticKey, n.id(fallbackVal))),
          n.returnStmt(n.id(fallbackRes))
        ];
    return n.funcCall(
      n.arrowFuncExpr([n.id(fallbackVal)], n.block(body)),
      [getCall(superStaticKey(node.argument, options))]);
  }
  const propertyKeyCall = n.funcCall(n.member(options.functionNode, n.id('_propertyKey')), [node.argument.property]);
  const keyVar = state.allocateTemp?.('lively_super_key');
  if (keyVar) {
    const valVar = state.allocateTemp('lively_super_val');
    if (node.prefix) {
      return n.sqncExpr([
        n.assign('=', n.id(keyVar), propertyKeyCall),
        n.assign('=', n.id(valVar), getCall(n.id(keyVar))),
        setCall(n.id(keyVar), n.updateExpr(node.operator, n.id(valVar), true))
      ]);
    }
    const resVar = state.allocateTemp('lively_super_res');
    return n.sqncExpr([
      n.assign('=', n.id(keyVar), propertyKeyCall),
      n.assign('=', n.id(valVar), getCall(n.id(keyVar))),
      n.assign('=', n.id(resVar), n.updateExpr(node.operator, n.id(valVar), false)),
      setCall(n.id(keyVar), n.id(valVar)),
      n.id(resVar)
    ]);
  }
  const fallbackKey = '__lively_super_key__';
  const fallbackVal = '__lively_super_val__';
  const fallbackRes = '__lively_super_res__';
  const body = node.prefix
    ? [n.returnStmt(setCall(n.id(fallbackKey), n.updateExpr(node.operator, n.id(fallbackVal), true)))]
    : [
        n.varDecl(n.id(fallbackRes), n.updateExpr(node.operator, n.id(fallbackVal), false)),
        n.exprStmt(setCall(n.id(fallbackKey), n.id(fallbackVal))),
        n.returnStmt(n.id(fallbackRes))
      ];
  return n.funcCall(
    n.arrowFuncExpr([n.id(fallbackKey)], n.block([
      n.varDecl(n.id(fallbackVal), getCall(n.id(fallbackKey))),
      ...body
    ])),
    [propertyKeyCall]);
}

function checkForDirectSuperCall (body) {
  return queryNodes(body, '// CallExpression [ /:callee \'*\' [ type() ==  \'Super\']]').length > 0;
}

function insertThisReturn (functionBody, options) {
  if (!checkForDirectSuperCall(functionBody)) {
    return functionBody;
  }
  const n = options.nodes;
  return {
    // block
    ...functionBody,
    body: [
      n.varDecl(n.id('_this')),
      ...functionBody.body,
      n.returnStmt(n.id('_this'))
    ]
  };
}

function replaceClass (node, state, options) {
  console.assert(node.type === 'ClassDeclaration' || node.type === 'ClassExpression');
  const n = options.nodes;
  lowerPrivateBrandChecks(node, options);
  let { body: { body }, superClass, id: classId, type, start, end } = node;
  let { addClassNameGetter = true } = options;
  let instanceProps = n.id('undefined');
  let classProps = n.id('undefined');
  let className = classId ? classId.name : 'anonymous_class';
  let evalId = options.evalId;
  let sourceAccessorName = options.sourceAccessorName;
  let loc = { start, end, ...node['x-lively-object-meta'] || {} };
  const keyDeclarations = computedKeys(body, options);
  const validMemberIdentifiers = ['Literal', 'StringLiteral', 'NumericLiteral', 'Identifier', 'PrivateIdentifier', 'PrivateName'];

  let { inst, clazz, fields, statics } = body.reduce((props, propNode) => {
    if (propNode.type === 'StaticBlock') {
      props.statics.push(propNode);
      return props;
    }
    let decl; let { key, kind, value, static: classSide, type, computed } = propNode;
    if (!value) value = propNode;

    if (!computed && !validMemberIdentifiers.includes(key.type)) {
      console.warn(`Unexpected key in classToFunctionTransform! ${JSON.stringify(key)} -> ${stringify(propNode)}`);
    }
    const privateName = privateKeyName(key);
    // A computed key is the variable that holds its property key.
    const keyNode = computed ? n.id(propNode[computedKeySymbol]) : n.literal(privateName ?? key.name ?? key.value);

    // all of the cases below may contain code blocks, that potentially reference private identifiers
    // which we translate to underscore vars. These need to be transformed as well.
    if (kind === 'method') {
      // The name is just for debugging purposes when it appears in
      // native debuggers. We have to be careful about it b/c it shadows
      // outer functions / vars, something that is totally not apparent for a user
      // of the class syntax. That's the reason for making it a little cryptic
      let methodId;
      if (key.type === 'MemberExpression') {
        methodId = n.id(className + '_' + ensureIdentifier(String(key.property.name ?? key.property.value ?? 'computed')) + '_');
      } else methodId = n.id(className + '_' + ensureIdentifier(String(privateName ?? key.name ?? key.value ?? Path('arguments.0.value').get(key) ?? 'computed')) + '_');

      let props = [
        n.property('init', n.id('key'), keyNode),

        n.property('init', n.id('value'), (value = n.funcExpr(methodId, value.params, value.body, value.generator, value.async), value[methodKindSymbol] = classSide ? 'static' : 'proto', value))];

      decl = n.objectLiteral(props);
    } else if (kind === 'get' || kind === 'set') {
      decl = n.objectLiteral([
        n.property('init', n.id('key'), keyNode),
        n.property('init', n.id(kind), (value = n.funcExpr(n.id(kind), value.params, value.body, value.generator, value.async), value[methodKindSymbol] = classSide ? 'static' : 'proto', value))]);
    } else if (kind === 'constructor') {
      let props = [
        n.property('init', n.id('key'), n.funcCall(n.member(n.id('Symbol'), n.id('for')), [n.literal('lively-instance-initialize')])),
        n.property('init', n.id('value'), (value = n.funcExpr(
          n.id(className + '_initialize_'),
          value.params,
          insertThisReturn(value.body, options),
          value.generator, value.async
        ), value[methodKindSymbol] = 'proto', value))];
      decl = n.objectLiteral(props);
    } else if (['PropertyDefinition', 'ClassPrivateProperty', 'ClassProperty'].includes(type)) {
      // collect these for class field initializiation
      (classSide ? props.statics : props.fields).push(propNode);
    } else {
      console.warn(`[lively.classes] classToFunctionTransform encountered unknown class property with kind ${kind}, ignoring it, ${JSON.stringify(propNode)} -> ${stringify(propNode)}`);
    }
    if (decl) {
      if (classSide && kind === 'get' && !computed && (key.name || key.value) === 'properties') value[propertiesGetterSymbol] = true;
      (classSide ? props.clazz : props.inst).push(decl);
    }
    return props;
  }, {
    inst: [],
    fields: [],
    statics: [],
    clazz: addClassNameGetter
      ? [
          // explicitly add in a static property to ensure the class name is accessible also in google closure env
          n.parse(`({ key: Symbol.for("__LivelyClassName__"), get: function get() { return "${className}"; } })`).body[0].expression
        ]
      : []
  });

  if (inst.length) instanceProps = n.arrayExpr(inst);
  if (clazz.length) classProps = n.arrayExpr(clazz);

  let scope = options.scope;
  let superClassReferencedAs;
  let superClassRef;

  // A class defined in a function, on each call, follows no top-level superclass binding of its module.
  if (superClass && options.currentModuleAccessor && state.classHolder === options.classHolder) {
    if (options.classHolder === superClass.object) {
      superClassRef = superClass;
      superClassReferencedAs = superClass.property.name;
    } else {
      let found = scope?.resolvedRefMap?.get(superClass);
      let isTopLevel = found?.decl && scope.decls?.find(([decl]) => decl === found.decl);
      if (isTopLevel) {
        superClassRef = superClass;
        superClassReferencedAs = superClass.name;
      }
    }
  }

  let superClassSpec = superClassRef
  // this is inserting incorrect nodes into the ast since scope ist always acorn nodes
    ? n.objectLiteral([n.property('init', n.id('referencedAs'), n.literal(superClassReferencedAs)), n.property('init', n.id('value'), superClassRef)])
    : superClass || n.id('undefined');

  // For persistent storage and retrieval of pre-existing classes in "classHolder" object
  let { useClassHolder = classId && (type === 'ClassDeclaration' || type === 'ClassExpression') } = options; // if the class is assigned this will not work

  let locKeyVals = [n.property('init', n.id('start'), n.literal(loc.start)), n.property('init', n.id('end'), n.literal(loc.end))];
  if (typeof evalId !== 'undefined') locKeyVals.push(n.property('init', n.id('evalId'), n.literal(evalId)));
  if (sourceAccessorName) locKeyVals.push(n.property('init', n.id('moduleSource'), nodes.id(sourceAccessorName)));
  let locNode = n.objectLiteral(locKeyVals);
  const superclassParam = superclassParameter(classId?.name);
  let funcParts = [[n.id(superclassParam)],
    n.block([
      n.varDecl(n.id(tempLivelyClassHolderVar), state.classHolder),
      ...keyDeclarations,
      ...useClassHolder
        ? [n.varDecl(n.id(tempLivelyClassVar),
            n.conditional(
              n.logicalExpr(
                '&&',
                n.funcCall(n.member(n.id(tempLivelyClassHolderVar), n.id('hasOwnProperty')), [n.literal(classId.name)]),
                n.binaryExpr(
                  '===',
                  n.unaryExpr('typeof', n.member(n.id(tempLivelyClassHolderVar), classId), true),
                  n.literal('function'))),
              n.member(n.id(tempLivelyClassHolderVar), classId),
              n.assign(
                '=',
                n.member(n.id(tempLivelyClassHolderVar), classId),
                constructorTemplate(classId.name, fields, options)))
          ),
          // Like the inner binding of a class body, so that methods keep their class when the outer name is reassigned.
          ...bindsClassNameInBody(classId.name) ? [n.varDecl(n.id(classId.name), n.id(tempLivelyClassVar), 'const')] : []]
        : classId
          ? [n.varDecl(classId, constructorTemplate(classId.name, fields, options)), n.varDecl(n.id(tempLivelyClassVar), classId)]
          : [n.varDecl(n.id(tempLivelyClassVar), constructorTemplate(null, fields, options))],
      n.ifStmt(
        n.logicalExpr('||', 
          n.funcCall(n.member(n.id('Object'), n.id('isFrozen')), [n.id(tempLivelyClassHolderVar)]),
          n.funcCall(n.member(n.id('Object'), n.id('isFrozen')), [n.member(n.id(tempLivelyClassVar), n.id('prototype'))])),
        n.block([n.returnStmt(n.id(tempLivelyClassVar))]),
      null),
      n.returnStmt(withStaticInitialization(
        n.funcCall(
          options.functionNode,
          [n.id(tempLivelyClassVar),
            n.id(superclassParam),
            instanceProps, classProps,
            useClassHolder ? n.id(tempLivelyClassHolderVar) : n.id('null'),
            options.currentModuleAccessor || n.id('undefined'),
            locNode,
            ...node[classDebugBindings] ? [node[classDebugBindings]] : []]
        ), statics, options))])];

  // An arrow function, so that computed keys see the `this` and `arguments` around the class.
  let result = n.funcCall(n.arrowFuncExpr(...funcParts), [superClassSpec]);

  if (type === 'ClassExpression') return result;

  if (options.declarationWrapper && state.classHolder === options.classHolder /* i.e. toplevel */) {
    result = n.funcCall(
      options.declarationWrapper,
      [n.literal(classId.name),
        n.literal('class'),
        result,
        options.classHolder,
        locNode]);
  }

  // since it is a declaration and we removed the class construct we need to add a var-decl
  result = n.varDecl(classId, result, 'var');
  result[isTransformedClassVarDeclSymbol] = true;

  return result;
}

function replacePrivateIdentifier (node, options) {
  return options.nodes.id(privateKeyName(node));
}

/** Whether `node` is a brand check `#x in object`. */
function isPrivateBrandCheck (node) {
  return node.type === 'BinaryExpression' && node.operator === 'in' && !!privateKeyName(node.left);
}

/** The private names that the members of `classNode` declare, each mapped to 'static' or 'proto'. */
function declaredPrivateNames (classNode) {
  const names = new Map();
  for (const member of classNode.body.body) {
    const name = member.key && privateKeyName(member.key);
    if (name) names.set(name, member.static ? 'static' : 'proto');
  }
  return names;
}

/**
 * Replaces the brand checks `#x in object` of the private names that `classNode` declares by
 * `functionNode._hasPrivateBrand(object, __lively_class__, kind)`: private names are lowered to
 * properties, which any object can have. The function that defines the class binds
 * `__lively_class__` to it, as does the debugger for the methods of the class. A class nested in
 * `classNode` binds `__lively_class__` to itself, so a check of a private name of `classNode`
 * inside it is refused with a SyntaxError.
 */
function lowerPrivateBrandChecks (classNode, options) {
  const { funcCall, member, id, literal } = options.nodes;
  const lower = (node, names, nested) => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = lower(node[i], names, nested);
      return node;
    }
    if (typeof node?.type !== 'string') return node;
    if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') {
      // The heritage of a class is evaluated outside of its body.
      node.superClass = lower(node.superClass, names, nested);
      const shadowed = declaredPrivateNames(node);
      const visible = new Map([...names].filter(([name]) => !shadowed.has(name)));
      if (visible.size) lower(node.body, visible, true);
      return node;
    }
    for (const key of Object.keys(node)) node[key] = lower(node[key], names, nested);
    const name = isPrivateBrandCheck(node) && privateKeyName(node.left);
    if (!names.has(name)) return node;
    if (nested) {
      throw new SyntaxError(`[lively.classes] Cannot compile the brand check \`#${name.slice(1)} in …\` inside a class nested in the class that declares #${name.slice(1)}`);
    }
    return funcCall(member(options.functionNode, id('_hasPrivateBrand')), [node.right, id(tempLivelyClassVar), literal(names.get(name))]);
  };
  const names = declaredPrivateNames(classNode);
  if (names.size) lower(classNode.body, names, false);
}

/** `export default class {}` declares a class named like the SWC class transform names it. */
function nameAnonymousDefaultClass (node, options) {
  const { declaration } = node;
  if (declaration?.type !== 'ClassDeclaration' || declaration.id) return node;
  return { ...node, declaration: { ...declaration, id: options.nodes.id(anonymousDefaultClassName) } };
}

/**
 * Custom AST transform visitor that applies all the different transformations
 * we need to implement the custom lively class notation.
 */
class ClassReplaceVisitor extends Visitor {
  static run (parsed, options) {
    let v = new this();
    let classHolder = options.classHolder || nodes.objectLiteral([]);
    return v.accept(parsed, { options, classHolder, tempCounter: { count: 0 } }, []);
  }

  visitFunctionNode (node, state, path) {
    if (node.id) {
      node.id = this.accept(node.id, state, path.concat(['id']));
    }
    const newParams = [];
    for (let i = 0; i < node.params.length; i++) {
      const ea = node.params[i];
      const accepted = ea ? this.accept(ea, state, path.concat(['params', i])) : ea;
      if (Array.isArray(accepted)) newParams.push(...accepted);
      else newParams.push(accepted);
    }
    node.params = newParams;
    const bodyTemps = [];
    const bodyState = {
      ...state,
      allocateTemp: prefix => {
        const name = `__${prefix}_${state.tempCounter.count++}__`;
        bodyTemps.push(name);
        return name;
      }
    };
    node.body = this.accept(node.body, bodyState, path.concat(['body']));
    if (bodyTemps.length) {
      hoistTempsIntoFunction(node, bodyTemps, state.options, this instanceof MethodReplaceVisitor);
    }
    return node;
  }

  visitFunctionExpression (node, state, path) {
    return this.visitFunctionNode(node, state, path);
  }

  visitFunctionDeclaration (node, state, path) {
    return this.visitFunctionNode(node, state, path);
  }

  visitArrowFunctionExpression (node, state, path) {
    return this.visitFunctionNode(node, state, path);
  }

  // FIXME: this is an extremely obscure way of implementing a custom visitor
  accept (node, state, path) {
    if (node.type === 'Property' && (node.method || node.kind === 'get' || node.kind === 'set') && !state.currentMethod?.[propertiesGetterSymbol]) {
      state = {...state, currentMethod: null};
    }
    if (isFunctionNode(node)) {
      state = {
        ...state,
        classHolder: nodes.objectLiteral([]),
        currentMethod: node[methodKindSymbol] ? node : state.currentMethod
      };
    }

    if (node.type === 'ExportDefaultDeclaration') node = nameAnonymousDefaultClass(node, state.options);

    if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') {
      if (node._skipClassHolder) state.options.useClassHolder = false;
      node = replaceClass(node, state, state.options);
      delete state.options.useClassHolder;
    }

    if (node.type === 'VariableDeclarator' && (node.init?.type === 'ClassExpression' || node.init?.type === 'ClassDeclaration')) {
      node.init._skipClassHolder = true;
    }

    if (node.type === 'AssignmentExpression' && (node.right?.type === 'ClassExpression' || node.right?.type === 'ClassDeclaration')) {
      node.right._skipClassHolder = true;
    }

    if (node.type === 'PrivateIdentifier') node = replacePrivateIdentifier(node, state.options);

    if (node.type === 'Super') { node = replaceSuper(node, state, path, state.options); }

    if (node.type === 'MemberExpression' && node.object && node.object.type === 'Super') { node = replaceSuperGetter(node, state, path, state.options); }

    if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && node.left.object.type === 'Super') { node = replaceSuperSetter(node, state, path, state.options); }

    if (node.type === 'UpdateExpression' && node.argument.type === 'MemberExpression' && node.argument.object.type === 'Super') { node = replaceSuperUpdate(node, state, path, state.options); }

    if (node.type === 'CallExpression' && node.callee.type === 'Super') { node = replaceDirectSuperCall(node, state, path, state.options); }

    if (node.type === 'CallExpression' && node.callee.object && node.callee.object.type === 'Super') { node = replaceSuperMethodCall(node, state, path, state.options); }

    node = super.accept(node, state, path);

    if (node.type === 'ExportDefaultDeclaration') {
      return splitExportDefaultWithClass(node, state, state.options);
    }

    return node;
  }
}

/**
 * Gives `node` and the nodes in it without a source position, which the transform generates, the position `position`
 * of the written code that they stand for: a range and, for code parsed with locations, a location. Such nodes in
 * `node` become copies, as the transform shares some, such as `options.functionNode`, between the code that it
 * generates for several nodes.
 */
function withPosition (node, position) {
  const generated = value => typeof value?.type === 'string' && !('start' in value);
  const fill = parent => {
    for (const [key, value] of Object.entries(parent)) {
      if (Array.isArray(value)) value.forEach((element, i) => { if (generated(element)) fill(value[i] = { ...element, ...position }); });
      else if (generated(value)) fill(parent[key] = { ...value, ...position });
    }
  };
  if (generated(node)) Object.assign(node, position);
  fill(node);
  return node;
}

/**
 * Lowers like ClassReplaceVisitor, keeping classes. The code that replaces a node has its position, so that a debugger
 * that runs the lowered method locates, resumes and saves it as the code that it replaces.
 */
class MethodReplaceVisitor extends ClassReplaceVisitor {
  accept (node, state, path) {
    if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') return node;
    const replaced = super.accept(node, state, path), { start, end, loc } = node;
    return replaced === node ? node : withPosition(replaced, loc ? { start, end, loc } : { start, end });
  }
}

/** The position of the opening brace of the block statement `block`, or with `closing` of its closing brace. */
function bracePosition (block, closing) {
  const { start, end, loc } = block;
  const range = closing ? { start: end - 1, end } : { start, end: start + 1 };
  if (!loc) return range;
  const brace = closing ? { line: loc.end.line, column: loc.end.column - 1 } : loc.start;
  return { ...range, loc: { start: brace, end: { line: brace.line, column: brace.column + 1 } } };
}

/**
 * The function of the class method `method` (a MethodDefinition) as the class transform lowers it: `super`, private
 * names and the result of a constructor that calls `super(…)`, whose declaration and return of that result have the
 * positions of the opening and the closing brace of its body. The code that replaces written code has the position of
 * that code. `options.functionNode` is the class system of the transform. The function of `method` changes.
 */
export function lowerClassMethod (method, options) {
  options = { nodes: acornNodes, ...options };
  const func = method.value, { key } = method, { body } = func;
  func[methodKindSymbol] = method.static ? 'static' : 'proto';
  if (method.static && method.kind === 'get' && !method.computed && (key.name || key.value) === 'properties') func[propertiesGetterSymbol] = true;
  if (method.kind === 'constructor') func.body = insertThisReturn(body, options);
  if (func.body !== body) {
    withPosition(func.body.body[0], bracePosition(body, false));
    withPosition(arr.last(func.body.body), bracePosition(body, true));
  }
  return MethodReplaceVisitor.run(func, options);
}

export function classToFunctionTransformBabel (path, state, options) {
  function getPropPath (path) {
    const propPath = [path.name];
    while (path = path.parent) {
      propPath.push(String(path.name));
    }
    return propPath;
  }

  function handleFunctionDefinition (path, state) {
    const { nodes: n } = options;
    const { classHolderStack, currentMethodStack, currentMethod } = state;
    currentMethodStack.push(path.isObjectMethod() && !currentMethod?.[propertiesGetterSymbol] ? null : path.node[methodKindSymbol] ? path.node : currentMethod);
    state.currentMethod = arr.last(currentMethodStack);
    // A class in a function is defined anew on each call, in a class holder of its own.
    classHolderStack.push(n.objectLiteral([]));
    state.classHolder = arr.last(classHolderStack);
  }

  function handleClass (path, state) {
    const { node } = path;
    if (node._skipClassHolder) options.useClassHolder = false;

    path.replaceWith(replaceClass(node, state, options));
    path.traverse(this.visitor, state);
    delete options.useClassHolder;
  }

  const toplevelClassHolder = options.classHolder || options.nodes.objectLiteral([]);
  Object.assign(state, {
    classHolder: toplevelClassHolder,
    classHolderStack: [],
    currentMethodStack: []
  });

  path.traverse({
    'ArrowFunctionExpression|FunctionDeclaration|FunctionExpression|ObjectMethod': {
      enter: handleFunctionDefinition,
      exit (path, state) {
        state.currentMethodStack.pop();
        state.currentMethod = arr.last(state.currentMethodStack);
        state.classHolderStack.pop();
        state.classHolder = arr.last(state.classHolderStack) || toplevelClassHolder;
      }
    },

    ClassExpression (path, state) {
      handleClass.bind(this)(path, state);
    },

    ClassDeclaration (path, state) {
      handleClass.bind(this)(path, state);
    },

    VariableDeclarator (path, state) {
      const { node } = path;
      if (node.init?.type === 'ClassExpression' || node.init?.type === 'ClassDeclaration') {
        node.init._skipClassHolder = true;
      }
    },

    AssignmentExpression (path, state) {
      const { node } = path;
      if (node.right?.type === 'ClassExpression' || node.right?.type === 'ClassDeclaration') {
        node.right._skipClassHolder = true;
      }
      if (node.left.type === 'MemberExpression' && node.left.object.type === 'Super') {
        const allocateTemp = prefix => {
          const tmp = path.scope.generateUidIdentifier(prefix);
          path.scope.push({ id: tmp });
          return tmp.name;
        };
        path.replaceWith(replaceSuperSetter(node, { ...state, allocateTemp }, getPropPath(path), options));
      }
    },

    UpdateExpression (path, state) {
      const { node } = path;
      if (node.argument.type === 'MemberExpression' && node.argument.object.type === 'Super') {
        const allocateTemp = prefix => {
          const tmp = path.scope.generateUidIdentifier(prefix);
          path.scope.push({ id: tmp });
          return tmp.name;
        };
        path.replaceWith(replaceSuperUpdate(node, { ...state, allocateTemp }, getPropPath(path), options));
      }
    },

    PrivateName (path, state) {
      path.replaceWith(replacePrivateIdentifier(path.node, options));
      path.skip();
    },

    Super (path, state) {
      path.replaceWith(replaceSuper(path.node, state, getPropPath(path), options));
      path.skip();
    },

    MemberExpression (path, state) {
      const { node } = path;
      if (node.object?.type === 'Super') {
        path.replaceWith(replaceSuperGetter(node, state, getPropPath(path), options));
      }
    },

    CallExpression (path, state) {
      const { node } = path;
      if (node.callee.type === 'Super') {
        path.replaceWith(replaceDirectSuperCall(node, state, getPropPath(path), options));
      }
      if (node.callee.object && node.callee.object.type === 'Super') {
        path.replaceWith(replaceSuperMethodCall(node, state, getPropPath(path), options));
      }
    },

    ExportDefaultDeclaration (path, state) {
      const node = nameAnonymousDefaultClass(path.node, options);
      const { nodes: n } = options;
      if (node.declaration.type === 'ClassDeclaration') {
        path.insertAfter([replaceClass(node.declaration, state, options), n.exportDefaultDecl(node.declaration.id)]);
        path.remove();
      }
    }
  }, state);
}

/**
 * From
 *   class Foo extends SuperFoo { m() { return 2 + super.m() }}
 * produces something like
 *   createOrExtend({}, {referencedAs: "SuperFoo", value: SuperFoo}, "Foo2", [{
 *     key: "m",
 *     value: function m() {
 *       return 2 + this.constructor[superclassSymbol].prototype.m.call(this);
 *     }
 *   }])
 * @param {string|object} sourceOrAst - The sourcecode or AST to apply the transformation to.
 * @param { object } options
 * @parma { object } options.functionNode
 * @param { string } options.classHolder
 */
export function classToFunctionTransform (sourceOrAst, options) {
  let parsed = typeof sourceOrAst === 'string' ? parse(sourceOrAst) : sourceOrAst;
  options.scope = query.resolveReferences(query.scopes(parsed));
  if (!options.nodes) options = { ...options, nodes: acornNodes };

  let replaced = ClassReplaceVisitor.run(parsed, options);

  return replaced;
}
