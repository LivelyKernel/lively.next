// Inner for…of loops that run once per iteration of an outer for…of, indexed for or while loop. The async walkers,
// which the debugger interprets for their own (unreachable) debugger statement, iterate an awaited value; the tree
// walkers iterate what a method of a node returns, and the second node's method stops.
async function fetchItems (id) { return [id + 'a', id + 'b']; }
async function loadAll (log, ids) { if (log.never) debugger; const out = []; for (const id of ids) for (const item of await fetchItems(id)) out.push(item); return out; }
async function loadIndexed (log, ids) { if (log.never) debugger; const out = []; for (let i = 0; i < ids.length; i++) for (const item of await fetchItems(ids[i])) out.push(item); return out; }
async function loadWhile (log, ids) { if (log.never) debugger; const out = []; let i = 0; while (i < ids.length) { for (const item of await fetchItems(ids[i++])) out.push(item); } return out; }
async function loadAwaitFirst (log, ids) { if (log.never) debugger; const out = []; for (const id of ids) { const items = await fetchItems(id); for (const item of items) out.push(item); } return out; }
async function loadAsyncIterated (log, ids) {
  if (log.never) debugger;
  const out = [];
  for (const id of ids) for await (const item of await fetchItems(id)) out.push(item);
  return out;
}

class Node {
  constructor (log, name, kids, stops = false) { this.log = log; this.name = name; this.kids = kids; this.stops = stops; }
  children () { this.log.push('children ' + this.name); if (this.stops) debugger; return this.kids; }
}
const tree = log => [new Node(log, 'a', [1, 2]), new Node(log, 'b', [3, 4], true), new Node(log, 'c', [5])];
function walk (log) { const out = []; for (const node of tree(log)) for (const kid of node.children()) out.push(node.name + kid); return out; }
function walkIndexed (log) { const out = [], nodes = tree(log); for (let i = 0; i < nodes.length; i++) for (const kid of nodes[i].children()) out.push(nodes[i].name + kid); return out; }
function walkWithDebugger (log) { if (log.never) debugger; const out = []; for (const node of tree(log)) for (const kid of node.children()) out.push(node.name + kid); return out; }
function walkIndexedWithDebugger (log) {
  if (log.never) debugger;
  const out = [], nodes = tree(log);
  for (let i = 0; i < nodes.length; i++) for (const kid of nodes[i].children()) out.push(nodes[i].name + kid);
  return out;
}

export const scenarios = {
  loadAll: log => loadAll(log, ['x', 'y', 'z']),
  loadIndexed: log => loadIndexed(log, ['x', 'y']),
  loadWhile: log => loadWhile(log, ['x', 'y']),
  loadAwaitFirst: log => loadAwaitFirst(log, ['x', 'y']),
  loadAsyncIterated: log => loadAsyncIterated(log, ['x', 'y']),
  walk: log => walk(log),
  walkIndexed: log => walkIndexed(log),
  walkWithDebugger: log => walkWithDebugger(log),
  walkIndexedWithDebugger: log => walkIndexedWithDebugger(log)
};
