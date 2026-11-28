// Functions that the debugger interprets (a for…of loop or a generator, with a debugger statement of their own) and
// that call themselves or each other, using names that are neither module variables nor globals when they run: a
// typeof check of an absent global, a call of an undeclared function that a try statement guards, and a global that a
// nested call defines. The walks are module functions, a method of a module class and a recursive generator. The
// scenarios named `…Stop` stop in a nested call, the others nowhere; `stepped` stops in a function that the debugger
// rewrites before it calls two walks, `steppedPlain` before it calls such a function of a module without interception.
import { guardedLookup } from './dep.js';

const tree = () => ({ name: 'r', children: [{ name: 'a', children: [{ name: 'a1' }] }, { name: 'b' }] });
const never = log => log.never === true;

function typeofWalk (log, node) {
  let s = typeof lvDiffAbsentGlobal === 'undefined' ? node.name : node.name + '!';
  for (const child of node.children || []) { if (never(log)) debugger; s += typeofWalk(log, child); }
  return s;
}
function guardedWalk (log, node) {
  let s = node.name;
  for (const child of node.children || []) {
    if (never(log)) debugger;
    try { s += lvDiffUndeclaredFunction(child); } catch (error) { s += '<' + error.name + ': ' + error.message + '>'; }
    s += guardedWalk(log, child);
  }
  return s;
}
function guardedWalkStop (log, node) {
  let s = node.name;
  for (const child of node.children || []) {
    if (child.name === 'a1') debugger;
    try { s += lvDiffUndeclaredFunction(child); } catch (error) { s += '<' + error.name + '>'; }
    s += guardedWalkStop(log, child);
  }
  return s;
}
function lateWalk (log, node) {
  const out = [node.name + (typeof lvDiffLateGlobal === 'undefined' ? '-' : lvDiffLateGlobal)];
  if (node.name === 'a') globalThis.lvDiffLateGlobal = 'L';
  for (const child of node.children || []) { if (child.name === 'b') debugger; out.push(...lateWalk(log, child)); }
  return out;
}
function evenWalk (log, node) {
  const out = ['even ' + node.name + ' ' + typeof lvDiffAbsentGlobal];
  for (const child of node.children || []) { if (never(log)) debugger; out.push(...oddWalk(log, child)); }
  return out;
}
function oddWalk (log, node) {
  const out = ['odd ' + node.name];
  for (const child of node.children || []) {
    if (child.name === 'a1') debugger;
    try { out.push(lvDiffUndeclaredFunction()); } catch (error) { out.push(error.name); }
    out.push(...evenWalk(log, child));
  }
  return out;
}
function * walkNames (log, node) {
  if (never(log)) debugger;
  yield node.name + (typeof lvDiffAbsentGlobal === 'undefined' ? '' : '!');
  for (const child of node.children || []) yield * walkNames(log, child);
}
function collectNames (log) {
  const out = [];
  for (const name of walkNames(log, tree())) { if (never(log)) debugger; out.push(name); }
  return out;
}

class Walker {
  names (log, node) {
    const out = [node.name + (typeof lvDiffAbsentGlobal !== 'undefined' && lvDiffAbsentGlobal ? '*' : '')];
    for (const child of node.children || []) { if (child.name === this.stopAt) debugger; out.push(...this.names(log, child)); }
    return out;
  }
}
const walker = stopAt => Object.assign(new Walker(), { stopAt });

export const scenarios = {
  typeofWalk: log => typeofWalk(log, tree()),
  guardedWalk: log => guardedWalk(log, tree()),
  guardedWalkStop: log => guardedWalkStop(log, tree()),
  lateGlobalStop: log => {
    delete globalThis.lvDiffLateGlobal;
    const out = lateWalk(log, tree());
    delete globalThis.lvDiffLateGlobal;
    return out;
  },
  mutualWalkStop: log => evenWalk(log, tree()),
  generatorWalk: log => collectNames(log),
  methodWalk: log => walker(null).names(log, tree()),
  methodWalkStop: log => walker('a1').names(log, tree()),
  stepped: log => {
    debugger;
    const a = typeofWalk(log, tree());
    const b = guardedWalk(log, tree());
    return a + '|' + b;
  },
  steppedPlain: log => {
    debugger;
    const a = guardedLookup('a');
    return a + '|' + guardedLookup('b');
  }
};
