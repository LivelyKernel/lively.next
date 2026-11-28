// Functions that the debugger interprets (a for…of loop or a generator, with a debugger statement of their own) and
// that call themselves or each other: tree walks over children and over the submorphs of a morph, mutual recursion
// through an interpreted and a rewritten function, loops whose body or whose function calls another interpreted
// function, recursive generators, and async walkers. The scenarios named `…Stop` stop in a nested call after other
// nested calls returned; the others stop nowhere. The counting walks log the nodes that they visit.
const tree = () => ({ name: 'r', children: [{ name: 'a', children: [{ name: 'a1' }] }, { name: 'b' }, { name: 'c', children: [{ name: 'c1' }] }] });
const never = log => log.never === true;
const stopsAt = (morph, child) => morph.stopAt === child.name;

function countTree (log, node) {
  log.push(node.name);
  let n = 1;
  for (const child of node.children || []) { if (never(log)) debugger; n += countTree(log, child); }
  return n;
}
function countTreeStop (log, node) {
  log.push(node.name);
  let n = 1;
  for (const child of node.children || []) { if (child.name === 'c1') debugger; n += countTreeStop(log, child); }
  return n;
}
function spreadTree (log, node) {
  const out = [node.name];
  for (const child of node.children || []) { if (never(log)) debugger; out.push(...spreadTree(log, child)); }
  return out;
}
function pushTree (log, node, out = []) {
  out.push(node.name);
  for (const child of node.children || []) { if (never(log)) debugger; pushTree(log, child, out); }
  return out;
}
function mutualLoop (log, node) {
  const out = [node.name];
  for (const child of node.children || []) { if (never(log)) debugger; out.push(...mutualOther(log, child)); }
  return out;
}
function mutualOther (log, node) { if (never(log)) debugger; return mutualLoop(log, node); }
function evenLoop (log, node) {
  const out = ['even ' + node.name];
  for (const child of node.children || []) { if (never(log)) debugger; out.push(...oddLoop(log, child)); }
  return out;
}
function oddLoop (log, node) {
  const out = ['odd ' + node.name];
  for (const child of node.children || []) { if (child.name === 'c1') debugger; out.push(...evenLoop(log, child)); }
  return out;
}
function innerLoop (log, node) {
  let s = '';
  for (const child of node.children || []) { if (never(log)) debugger; s += child.name; }
  log.push('inner ' + node.name);
  return s;
}
function outerLoop (log, node) {
  const out = [];
  for (const child of node.children || []) { if (never(log)) debugger; out.push(child.name + ':' + innerLoop(log, child)); }
  return out;
}
function sameLoopTwice (log, node) {
  const first = innerLoop(log, node), second = innerLoop(log, node.children[0]);
  for (const child of node.children) { if (never(log)) debugger; log.push('after ' + child.name); }
  return first + '|' + second;
}
function loopThenCall (log, node) {
  for (const child of [1]) { if (never(log)) debugger; log.push('loop ' + child); }
  return innerLoop(log, node);
}
function * walkNames (log, node) {
  if (never(log)) debugger;
  yield node.name;
  for (const child of node.children || []) yield * walkNames(log, child);
}
function * walkNamesStop (log, node) {
  if (node.name === 'b') debugger;
  yield node.name;
  for (const child of node.children || []) yield * walkNamesStop(log, child);
}
function collectWalk (log, walker) {
  const out = [];
  for (const name of walker(log, tree())) { if (never(log)) debugger; out.push(name); }
  return out;
}
async function countTreeAsync (log, node) {
  log.push(node.name);
  let n = 1;
  for (const child of node.children || []) { if (never(log)) debugger; n += await countTreeAsync(log, child); }
  return n;
}
async function asyncCallsLoop (log) {
  await null;
  return [countTree(log, tree()), spreadTree(log, tree()).join()];
}

class Morph {
  constructor (name, submorphs = []) { this.name = name; this.submorphs = submorphs; }
  collectNames (log, morph = this) {
    const out = [morph.name];
    for (const child of morph.submorphs) { if (stopsAt(this, child)) debugger; out.push(...this.collectNames(log, child)); }
    return out;
  }
  countAll (log) {
    let n = 1;
    for (const child of this.submorphs) { if (never(log)) debugger; n += child.countAll(log); }
    return n;
  }
}
const board = stopAt => Object.assign(new Morph('board', [new Morph('a', [new Morph('a1')]), new Morph('b'), new Morph('c', [new Morph('c1', [new Morph('c11')])])]), { stopAt });

export const scenarios = {
  countTree: log => countTree(log, tree()),
  countTreeStop: log => countTreeStop(log, tree()),
  spreadTree: log => spreadTree(log, tree()),
  pushTree: log => pushTree(log, tree()),
  mutualLoop: log => mutualLoop(log, tree()),
  evenOddStop: log => evenLoop(log, tree()),
  outerLoop: log => outerLoop(log, tree()),
  sameLoopTwice: log => sameLoopTwice(log, tree()),
  loopThenCall: log => loopThenCall(log, tree()),
  recursiveGenerator: log => collectWalk(log, walkNames),
  recursiveGeneratorStop: log => collectWalk(log, walkNamesStop),
  joinedNames: log => countTree(log, tree()) + ':' + spreadTree(log, tree()).join(','),
  asyncCountTree: log => countTreeAsync(log, tree()),
  asyncCallsLoop: log => asyncCallsLoop(log),
  morphNames: log => board(null).collectNames(log).join(','),
  morphNamesStop: log => board('c11').collectNames(log).join(','),
  morphCount: log => board(null).countAll(log)
};
