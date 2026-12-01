/* global System, lively */

const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new',
  'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield'
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'of', 'yield', 'await', 'else', 'do'
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const EXPR_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete', 'new',
  'in', 'instanceof', 'of', 'case'
]);

const CONTINUATION_PUNCTUATORS = new Set([
  '.', '?.', '(', '[', '?', ':', '${',
  '+', '-', '*', '/', '%', '**',
  '&&', '||', '??', '&', '|', '^',
  '<', '>', '<=', '>=', '==', '===', '!=', '!==',
  '<<', '>>', '>>>',
  '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??='
]);

const END_EXPR_PUNCTUATORS = new Set([')', ']', '}', '$}', '++', '--']);

const FOUR_CHAR_PUNCT = new Set(['>>>=']);
const THREE_CHAR_PUNCT = new Set(['...', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=']);
const TWO_CHAR_PUNCT = new Set([
  '=>', '++', '--', '==', '!=', '<=', '>=', '&&', '||', '??', '**',
  '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^='
]);

function isIdStart (ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || (c >= 128 && !/\s/.test(ch));
}

function isIdContinue (ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 36 || c === 95 || (c >= 128 && !/\s/.test(ch));
}

function isDigit (ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function tokenizeFunctionSource (src) {
  const tokens = [];
  const len = src.length;
  const templateStack = [];
  const groupStack = [];
  let braceDepth = 0;
  let lastGroupFlag = false;
  let newlineBefore = false;
  let i = 0;

  function push (type, value) {
    tokens.push({ type, value, newlineBefore });
    newlineBefore = false;
  }

  function scanTemplateQuasi () {
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        if (src[i + 1] === '\n' || src[i + 1] === '\r') newlineBefore = true;
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        push('lit', 'tpl');
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        templateStack.push(braceDepth);
        braceDepth++;
        i += 2;
        push('punct', '${');
        return;
      }
      i++;
    }
    push('lit', 'tpl');
  }

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') newlineBefore = true;
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n' || src[i] === '\r') newlineBefore = true;
        i++;
      }
      i += 2;
      continue;
    }

    // String literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      while (i < len) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        i++;
      }
      push('lit', 'str');
      continue;
    }

    // Template literal
    if (ch === '`') {
      i++;
      scanTemplateQuasi();
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === '.' && isDigit(src[i + 1]))) {
      if (ch === '0' && /[xXbBoO]/.test(src[i + 1] || '')) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(src[i])) i++;
      } else {
        while (i < len && (isDigit(src[i]) || src[i] === '_')) i++;
        if (src[i] === '.' && src[i + 1] !== '.') {
          i++;
          while (i < len && (isDigit(src[i]) || src[i] === '_')) i++;
        }
        if (src[i] === 'e' || src[i] === 'E') {
          i++;
          if (src[i] === '+' || src[i] === '-') i++;
          while (i < len && (isDigit(src[i]) || src[i] === '_')) i++;
        }
      }
      if (src[i] === 'n') i++;
      push('lit', 'num');
      continue;
    }

    // Identifier / keyword
    if (isIdStart(ch)) {
      const start = i++;
      while (i < len && isIdContinue(src[i])) i++;
      push('id', src.slice(start, i));
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/') {
      const prev = tokens[tokens.length - 1];
      let canBeRegex = false;
      if (!prev) {
        canBeRegex = true;
      } else if (prev.type === 'id') {
        canBeRegex = REGEX_PRECEDING_KEYWORDS.has(prev.value);
      } else if (prev.type === 'punct') {
        if (prev.value === ')' || prev.value === '}') {
          canBeRegex = lastGroupFlag;
        } else {
          canBeRegex = prev.value !== ']' && prev.value !== '++' && prev.value !== '--' && prev.value !== '$}';
        }
      }
      if (canBeRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const c = src[j];
          if (c === '\n' || c === '\r') break;
          if (c === '\\') { j += 2; continue; }
          if (c === '[') { inClass = true; j++; continue; }
          if (c === ']') { inClass = false; j++; continue; }
          if (c === '/' && !inClass) { closed = true; j++; break; }
          j++;
        }
        if (closed) {
          while (j < len && isIdContinue(src[j])) j++;
          i = j;
          push('lit', 're');
          continue;
        }
      }
      if (src[i + 1] === '=') { i += 2; push('punct', '/='); } else { i++; push('punct', '/'); }
      continue;
    }

    // Template closing brace vs normal closing brace
    if (ch === '}') {
      i++;
      if (templateStack.length > 0 && braceDepth - 1 === templateStack[templateStack.length - 1]) {
        braceDepth--;
        templateStack.pop();
        push('punct', '$}');
        scanTemplateQuasi();
      } else {
        braceDepth = Math.max(0, braceDepth - 1);
        const top = groupStack.length && groupStack[groupStack.length - 1].kind === '{' ? groupStack.pop() : null;
        lastGroupFlag = top ? top.flag : true;
        push('punct', '}');
      }
      continue;
    }

    if (ch === '{') {
      const prev = tokens[tokens.length - 1];
      const isBlock = !prev ||
        (prev.type === 'id' && !EXPR_PRECEDING_KEYWORDS.has(prev.value)) ||
        (prev.type === 'punct' && (prev.value === ')' || prev.value === '=>' || prev.value === ';' || prev.value === '{' || prev.value === '}'));
      groupStack.push({ kind: '{', flag: isBlock });
      braceDepth++;
      i++;
      push('punct', '{');
      continue;
    }

    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const isControl = !!(prev && prev.type === 'id' && CONTROL_PAREN_KEYWORDS.has(prev.value));
      groupStack.push({ kind: '(', flag: isControl });
      i++;
      push('punct', '(');
      continue;
    }

    if (ch === ')') {
      const top = groupStack.length && groupStack[groupStack.length - 1].kind === '(' ? groupStack.pop() : null;
      lastGroupFlag = top ? top.flag : false;
      i++;
      push('punct', ')');
      continue;
    }

    // Optional chaining `?.` (not followed by digit, so `a ? .5 : 1` stays `?` + `.5`)
    if (ch === '?' && src[i + 1] === '.' && !isDigit(src[i + 2])) {
      i += 2;
      push('punct', '?.');
      continue;
    }

    const s4 = src.slice(i, i + 4);
    if (FOUR_CHAR_PUNCT.has(s4)) { i += 4; push('punct', s4); continue; }
    const s3 = src.slice(i, i + 3);
    if (THREE_CHAR_PUNCT.has(s3)) { i += 3; push('punct', s3); continue; }
    const s2 = src.slice(i, i + 2);
    if (TWO_CHAR_PUNCT.has(s2)) { i += 2; push('punct', s2); continue; }

    i++;
    push('punct', ch);
  }

  return tokens;
}

export function scanFreeIdentifiersFallback (funcSource) {
  const tokens = tokenizeFunctionSource(funcSource);
  const freeRefs = new Set();
  const rootOuterScope = { decls: new Set(), refs: freeRefs, isFunction: true };
  const scopes = [rootOuterScope];
  let pos = 0;

  function findMatching (openIdx) {
    const open = tokens[openIdx];
    if (!open || open.type !== 'punct') return -1;
    let depth = 0;
    for (let k = openIdx; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.type !== 'punct') continue;
      if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') depth++;
      else if (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '$}') {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  }

  // Strip trailing semicolons and unwrap outer grouping parentheses.
  while (tokens.length && tokens[tokens.length - 1].type === 'punct' && tokens[tokens.length - 1].value === ';') {
    tokens.pop();
  }
  while (tokens.length >= 2 && tokens[0].type === 'punct' && tokens[0].value === '(' && findMatching(0) === tokens.length - 1) {
    tokens.pop();
    tokens.shift();
  }

  function currentScope () { return scopes[scopes.length - 1]; }
  function pushScope (isFunction) {
    const s = { decls: new Set(), refs: new Set(), isFunction };
    scopes.push(s);
    return s;
  }
  function popScope () {
    const s = scopes.pop();
    const parent = currentScope();
    for (const r of s.refs) {
      if (!s.decls.has(r)) parent.refs.add(r);
    }
  }
  function declareLexical (name) {
    if (name && !JS_KEYWORDS.has(name)) currentScope().decls.add(name);
  }
  function declareVar (name) {
    if (!name || JS_KEYWORDS.has(name)) return;
    for (let k = scopes.length - 1; k >= 0; k--) {
      if (scopes[k].isFunction) { scopes[k].decls.add(name); return; }
    }
  }
  function recordRef (name) {
    if (name && !JS_KEYWORDS.has(name)) currentScope().refs.add(name);
  }

  function peek (offset = 0) { return tokens[pos + offset]; }
  function isPunct (val, offset = 0) {
    const t = tokens[pos + offset];
    return !!(t && t.type === 'punct' && t.value === val);
  }
  function isId (val, offset = 0) {
    const t = tokens[pos + offset];
    return !!(t && t.type === 'id' && (val === undefined || t.value === val));
  }

  function isLetDecl () {
    if (!isId('let')) return false;
    const next = peek(1);
    return !!(next && (
      (next.type === 'id' && !JS_KEYWORDS.has(next.value)) ||
      (next.type === 'punct' && (next.value === '{' || next.value === '['))
    ));
  }

  function isArrowAt (idx) {
    let k = idx;
    if (tokens[k]?.type === 'id' && tokens[k].value === 'async') {
      if (tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '=>' && !tokens[k + 1].newlineBefore) return true;
      if (tokens[k + 1] && !tokens[k + 1].newlineBefore) k++;
    }
    if (tokens[k]?.type === 'id' && !JS_KEYWORDS.has(tokens[k].value) &&
        tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '=>' && !tokens[k + 1].newlineBefore) {
      return true;
    }
    if (tokens[k]?.type === 'punct' && tokens[k].value === '(') {
      const close = findMatching(k);
      if (close > 0 && tokens[close + 1]?.type === 'punct' && tokens[close + 1].value === '=>' && !tokens[close + 1].newlineBefore) {
        return true;
      }
    }
    return false;
  }

  function canEndExpr (tok) {
    if (!tok) return false;
    if (tok.type === 'lit') return true;
    if (tok.type === 'id') return !EXPR_PRECEDING_KEYWORDS.has(tok.value);
    return END_EXPR_PUNCTUATORS.has(tok.value);
  }

  function canContinueExpr (tok) {
    if (!tok) return false;
    if (tok.type === 'punct') return CONTINUATION_PUNCTUATORS.has(tok.value);
    if (tok.type === 'lit') return tok.value === 'tpl';
    return tok.value === 'in' || tok.value === 'instanceof';
  }

  function scanPatternSubExpr (paramParentScope, stopPuncts) {
    if (paramParentScope) {
      const fnScope = currentScope();
      const temp = pushScope(false);
      scanExpr(stopPuncts);
      scopes.pop();
      for (const r of temp.refs) {
        if (!temp.decls.has(r) && !fnScope.decls.has(r)) {
          paramParentScope.refs.add(r);
        }
      }
    } else {
      scanExpr(stopPuncts);
    }
  }

  function scanBindingPattern (declareFn, paramParentScope) {
    if (isPunct('...')) pos++;
    const t = peek();
    if (!t) return;
    if (t.type === 'id') {
      declareFn(t.value);
      pos++;
      return;
    }
    if (isPunct('{')) {
      pos++;
      while (pos < tokens.length && !isPunct('}')) {
        if (isPunct(',')) { pos++; continue; }
        if (isPunct('...')) {
          pos++;
          scanBindingPattern(declareFn, paramParentScope);
          if (isPunct(',')) pos++;
          continue;
        }
        if (isPunct('[')) {
          pos++;
          scanPatternSubExpr(paramParentScope, [']']);
          if (isPunct(']')) pos++;
          if (isPunct(':')) {
            pos++;
            scanBindingPattern(declareFn, paramParentScope);
          }
        } else if (peek()?.type === 'lit') {
          pos++;
          if (isPunct(':')) {
            pos++;
            scanBindingPattern(declareFn, paramParentScope);
          }
        } else if (peek()?.type === 'id') {
          if (isPunct(':', 1)) {
            pos += 2;
            scanBindingPattern(declareFn, paramParentScope);
          } else {
            declareFn(peek().value);
            pos++;
          }
        } else {
          pos++;
          continue;
        }
        if (isPunct('=')) {
          pos++;
          scanPatternSubExpr(paramParentScope, [',', '}']);
        }
        if (isPunct(',')) pos++;
      }
      if (isPunct('}')) pos++;
      return;
    }
    if (isPunct('[')) {
      pos++;
      while (pos < tokens.length && !isPunct(']')) {
        if (isPunct(',')) { pos++; continue; }
        if (isPunct('...')) {
          pos++;
          scanBindingPattern(declareFn, paramParentScope);
          if (isPunct(',')) pos++;
          continue;
        }
        const before = pos;
        scanBindingPattern(declareFn, paramParentScope);
        if (isPunct('=')) {
          pos++;
          scanPatternSubExpr(paramParentScope, [',', ']']);
        }
        if (isPunct(',')) pos++;
        if (pos === before) pos++;
      }
      if (isPunct(']')) pos++;
    }
  }

  function scanParamList (paramParentScope) {
    if (!isPunct('(')) return;
    pos++;
    while (pos < tokens.length && !isPunct(')')) {
      if (isPunct(',')) { pos++; continue; }
      const before = pos;
      scanBindingPattern(declareLexical, paramParentScope);
      if (isPunct('=')) {
        pos++;
        scanPatternSubExpr(paramParentScope, [',', ')']);
      }
      if (isPunct(',')) pos++;
      if (pos === before) pos++;
    }
    if (isPunct(')')) pos++;
  }

  function scanMethodTail () {
    const parent = currentScope();
    pushScope(true);
    declareLexical('arguments');
    scanParamList(parent);
    if (isPunct('{')) scanBlock(false);
    popScope();
  }

  function scanFunction (isDeclaration) {
    if (isId('async')) pos++;
    if (isId('function')) pos++;
    if (isPunct('*')) pos++;
    let fnName = null;
    if (peek()?.type === 'id') {
      fnName = peek().value;
      if (isDeclaration) declareLexical(fnName);
      pos++;
    }
    const parent = currentScope();
    pushScope(true);
    declareLexical('arguments');
    if (fnName && !isDeclaration) declareLexical(fnName);
    scanParamList(parent);
    if (isPunct('{')) scanBlock(false);
    popScope();
  }

  function scanArrow () {
    if (isId('async') && !isPunct('=>', 1)) pos++;
    const parent = currentScope();
    pushScope(true);
    if (isPunct('(')) {
      scanParamList(parent);
    } else if (peek()?.type === 'id') {
      declareLexical(peek().value);
      pos++;
    }
    if (isPunct('=>')) pos++;
    if (isPunct('{')) {
      scanBlock(false);
    } else {
      scanExpr([',', ')', ']', '}', ';', '$}', ':'], true, true);
    }
    popScope();
  }

  function scanClass (isDeclaration) {
    pos++; // 'class'
    const classScope = pushScope(false);
    if (peek()?.type === 'id' && !isId('extends')) {
      const name = peek().value;
      if (isDeclaration) scopes[scopes.length - 2].decls.add(name);
      else classScope.decls.add(name);
      pos++;
    }
    if (isId('extends')) {
      pos++;
      scanExpr(['{']);
    }
    if (isPunct('{')) {
      pos++;
      while (pos < tokens.length && !isPunct('}')) {
        if (isPunct(';')) { pos++; continue; }
        const before = pos;
        if (isId('static') && isPunct('{', 1)) {
          pos++;
          pushScope(true);
          scanBlock(false);
          popScope();
          continue;
        }
        while (
          (isId('static') || isId('async') || isId('get') || isId('set') || isId('accessor')) &&
          peek(1) && !isPunct('(', 1) && !isPunct('=', 1) && !isPunct(';', 1) && !isPunct('}', 1)
        ) {
          pos++;
        }
        if (isPunct('*')) pos++;
        if (isPunct('[')) {
          pos++;
          scanExpr([']']);
          if (isPunct(']')) pos++;
        } else if (isPunct('#')) {
          pos++;
          if (peek()?.type === 'id') pos++;
        } else if (peek()?.type === 'id' || peek()?.type === 'lit') {
          pos++;
        }
        if (isPunct('(')) {
          scanMethodTail();
        } else if (isPunct('=')) {
          pos++;
          scanExpr([';', '}'], true);
        }
        if (isPunct(';')) pos++;
        if (pos === before) pos++;
      }
      if (isPunct('}')) pos++;
    }
    popScope();
  }

  function scanObjectLiteral () {
    pos++; // '{'
    while (pos < tokens.length && !isPunct('}')) {
      if (isPunct(',')) { pos++; continue; }
      const before = pos;
      if (isPunct('...')) {
        pos++;
        scanExpr([',', '}']);
      } else {
        let isMethodMod = false;
        if (isId('async') && peek(1) && !isPunct(':', 1) && !isPunct(',', 1) && !isPunct('}', 1) && !isPunct('(', 1) && !isPunct('=', 1)) {
          pos++;
          isMethodMod = true;
        }
        if (isPunct('*')) {
          pos++;
          isMethodMod = true;
        }
        if (!isMethodMod && (isId('get') || isId('set')) && peek(1) && !isPunct(':', 1) && !isPunct(',', 1) && !isPunct('}', 1) && !isPunct('(', 1) && !isPunct('=', 1)) {
          pos++;
        }
        if (isPunct('[')) {
          pos++;
          scanExpr([']']);
          if (isPunct(']')) pos++;
          if (isPunct('(')) {
            scanMethodTail();
          } else if (isPunct(':')) {
            pos++;
            scanExpr([',', '}']);
          }
        } else if (peek()?.type === 'lit') {
          pos++;
          if (isPunct('(')) {
            scanMethodTail();
          } else if (isPunct(':')) {
            pos++;
            scanExpr([',', '}']);
          }
        } else if (peek()?.type === 'id') {
          if (isPunct('(', 1)) {
            pos++;
            scanMethodTail();
          } else if (isPunct(':', 1)) {
            pos += 2;
            scanExpr([',', '}']);
          } else {
            recordRef(peek().value);
            pos++;
            if (isPunct('=')) {
              pos++;
              scanExpr([',', '}']);
            }
          }
        }
      }
      if (isPunct(',')) pos++;
      if (pos === before) pos++;
    }
    if (isPunct('}')) pos++;
  }

  function scanVarDeclaration (kind, inFor = false) {
    pos++; // var / let / const
    const declareFn = kind === 'var' ? declareVar : declareLexical;
    while (pos < tokens.length) {
      scanBindingPattern(declareFn, null);
      if (isPunct('=')) {
        pos++;
        scanExpr(inFor ? [',', ';', ')', 'in', 'of'] : [',', ';', '}'], !inFor);
      }
      if (isPunct(',')) {
        pos++;
        continue;
      }
      break;
    }
  }

  function scanExpr (stopTokens = [], stopOnASI = false, stopOnTopLevelColon = false) {
    const stopSet = new Set(stopTokens);
    let ternaryDepth = 0;
    let prevTok = null;
    while (pos < tokens.length) {
      const t = peek();
      if (t.type === 'punct' && stopSet.has(t.value)) {
        if (t.value === ':' && stopOnTopLevelColon && ternaryDepth > 0) {
          ternaryDepth--;
          prevTok = t;
          pos++;
          continue;
        }
        break;
      }
      if (t.type === 'id' && stopSet.has(t.value)) break;
      if (stopOnASI && prevTok && t.newlineBefore && canEndExpr(prevTok) && !canContinueExpr(t)) {
        break;
      }
      if (isArrowAt(pos)) {
        scanArrow();
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isId('function') || (isId('async') && isId('function', 1) && !peek(1).newlineBefore)) {
        scanFunction(false);
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isId('class')) {
        scanClass(false);
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isPunct('{')) {
        scanObjectLiteral();
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isPunct('(')) {
        pos++;
        scanExpr([')']);
        if (isPunct(')')) pos++;
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isPunct('[')) {
        pos++;
        scanExpr([']']);
        if (isPunct(']')) pos++;
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isPunct('${')) {
        pos++;
        scanExpr(['$}']);
        if (isPunct('$}')) pos++;
        prevTok = tokens[pos - 1];
        continue;
      }
      if (isPunct('.') || isPunct('?.') || isPunct('#')) {
        prevTok = t;
        pos++;
        if (peek()?.type === 'id') {
          prevTok = peek();
          pos++;
        }
        continue;
      }
      if (stopOnTopLevelColon && isPunct('?')) {
        ternaryDepth++;
        prevTok = t;
        pos++;
        continue;
      }
      if (t.type === 'id') {
        recordRef(t.value);
      }
      prevTok = t;
      pos++;
    }
  }

  function scanBlock (createScope = true) {
    if (!isPunct('{')) return;
    pos++;
    if (createScope) pushScope(false);
    while (pos < tokens.length && !isPunct('}')) {
      const before = pos;
      scanStatement();
      if (pos === before) pos++;
    }
    if (isPunct('}')) pos++;
    if (createScope) popScope();
  }

  function scanStatement () {
    if (pos >= tokens.length) return;
    if (isPunct(';')) { pos++; return; }
    if (isPunct('{')) { scanBlock(true); return; }

    // Labeled statement
    if (peek()?.type === 'id' && !JS_KEYWORDS.has(peek().value) && isPunct(':', 1)) {
      pos += 2;
      scanStatement();
      return;
    }

    if (isId('var') || isId('const') || isLetDecl()) {
      scanVarDeclaration(peek().value, false);
      if (isPunct(';')) pos++;
      return;
    }

    if (isId('function') || (isId('async') && isId('function', 1) && !peek(1).newlineBefore)) {
      scanFunction(true);
      return;
    }

    if (isId('class')) {
      scanClass(true);
      return;
    }

    if (isId('if')) {
      pos++;
      if (isPunct('(')) { pos++; scanExpr([')']); if (isPunct(')')) pos++; }
      scanStatement();
      if (isId('else')) { pos++; scanStatement(); }
      return;
    }

    if (isId('for')) {
      pos++;
      if (isId('await')) pos++;
      pushScope(false);
      if (isPunct('(')) {
        pos++;
        if (isId('var') || isId('const') || isLetDecl()) {
          scanVarDeclaration(peek().value, true);
          if (isId('of') || isId('in')) pos++;
        } else {
          scanExpr([';', ')', 'in', 'of']);
          if (isId('of') || isId('in')) pos++;
        }
        scanExpr([')']);
        if (isPunct(')')) pos++;
      }
      scanStatement();
      popScope();
      return;
    }

    if (isId('while') || isId('with')) {
      pos++;
      if (isPunct('(')) { pos++; scanExpr([')']); if (isPunct(')')) pos++; }
      scanStatement();
      return;
    }

    if (isId('do')) {
      pos++;
      scanStatement();
      if (isId('while')) {
        pos++;
        if (isPunct('(')) { pos++; scanExpr([')']); if (isPunct(')')) pos++; }
      }
      if (isPunct(';')) pos++;
      return;
    }

    if (isId('switch')) {
      pos++;
      if (isPunct('(')) { pos++; scanExpr([')']); if (isPunct(')')) pos++; }
      scanBlock(true);
      return;
    }

    if (isId('case')) {
      pos++;
      scanExpr([':'], false, true);
      if (isPunct(':')) pos++;
      return;
    }

    if (isId('default') && isPunct(':', 1)) {
      pos += 2;
      return;
    }

    if (isId('try')) {
      pos++;
      if (isPunct('{')) scanBlock(true);
      if (isId('catch')) {
        pos++;
        pushScope(false);
        if (isPunct('(')) {
          pos++;
          scanBindingPattern(declareLexical, null);
          if (isPunct(')')) pos++;
        }
        if (isPunct('{')) scanBlock(false);
        popScope();
      }
      if (isId('finally')) {
        pos++;
        if (isPunct('{')) scanBlock(true);
      }
      return;
    }

    if (isId('return') || isId('throw')) {
      pos++;
      if (pos < tokens.length && !peek().newlineBefore && !isPunct(';') && !isPunct('}')) {
        scanExpr([';', '}'], true);
      }
      if (isPunct(';')) pos++;
      return;
    }

    if (isId('break') || isId('continue')) {
      pos++;
      if (peek()?.type === 'id' && !peek().newlineBefore) pos++;
      if (isPunct(';')) pos++;
      return;
    }

    if (isId('debugger')) {
      pos++;
      if (isPunct(';')) pos++;
      return;
    }

    scanExpr([';', '}'], true);
    if (isPunct(';')) pos++;
  }

  // Parse top-level function header and body.
  if (isArrowAt(0)) {
    scanArrow();
  } else if (isId('function') || (isId('async') && isId('function', 1))) {
    scanFunction(false);
  } else {
    let m = 0;
    if (tokens[m]?.type === 'id' && (tokens[m].value === 'async' || tokens[m].value === 'get' || tokens[m].value === 'set') &&
        !(tokens[m + 1]?.type === 'punct' && tokens[m + 1].value === '(')) {
      m++;
    }
    if (tokens[m]?.type === 'punct' && tokens[m].value === '*') m++;
    if (tokens[m]?.type === 'punct' && tokens[m].value === '[') {
      const close = findMatching(m);
      if (close > 0) m = close + 1;
    } else if (tokens[m]?.type === 'id' || tokens[m]?.type === 'lit') {
      m++;
    }
    if (tokens[m]?.type === 'punct' && tokens[m].value === '(') {
      if ((isId('async') || isId('get') || isId('set')) && !isPunct('(', 1)) pos++;
      if (isPunct('*')) pos++;
      if (isPunct('[')) {
        pos++;
        scanExpr([']']);
        if (isPunct(']')) pos++;
      } else {
        pos++;
      }
      scanMethodTail();
    } else {
      while (pos < tokens.length) {
        const before = pos;
        scanStatement();
        if (pos === before) pos++;
      }
    }
  }

  return freeRefs;
}

export function freeIdentifiersOfFunctionSource (funcSource) {
  let astMod = typeof lively !== 'undefined' && lively.ast;
  if (!astMod && typeof System !== 'undefined' && typeof System.get === 'function' && typeof System.decanonicalize === 'function') {
    try { astMod = System.get(System.decanonicalize('lively.ast')); } catch (_) {}
  }
  if (astMod?.parseFunction && astMod?.query?.topLevelDeclsAndRefs) {
    try {
      const fnAst = astMod.parseFunction(funcSource);
      const program = { type: 'Program', body: [{ type: 'ExpressionStatement', expression: fnAst }] };
      return new Set(astMod.query.topLevelDeclsAndRefs(program).undeclaredNames);
    } catch (_) {}
  }
  return scanFreeIdentifiersFallback(funcSource);
}
