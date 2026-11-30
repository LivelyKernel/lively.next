// Frames whose variables and parameters have names that lively.serializer2 reads on the objects it saves (id, _rev,
// isMorph, constructor), and frames that hold plain objects and class instances with an id or _rev property, also with
// equal ids, at a stop in a callee that a save and restore passes.
class Item { constructor (name) { this.name = name; } }
class Record { constructor (id, label) { this.id = id; this.label = label; } }
function show (log, label) { log.push('show ' + label); debugger; return label; }
function constId (log, item) { const id = item.id; show(log, id); return [id, item.name]; }
function destructuredId (log, item) { const { id, name } = item; show(log, name); return [id, name]; }
function forOfIds (log, ids) { const out = []; for (const id of ids) { if (id === 2) show(log, 'two'); out.push(id * 10); } return out; }
function select (log, id, item) { show(log, item.name); return [id, item.name, item.id === id]; }
function legacyVar (log, item) { var id = item.id, other = item; show(log, other.name); return [id, other.name]; }
function optionsId (log, id) { show(log, 'options'); return Object.keys(id); }
function renamed (log, item) { const ident = item.id; show(log, ident); return [ident, item.name]; }
function revisions (log, _rev) { let count = _rev + 1; show(log, 'rev'); return [_rev, count]; }
function lexicalRevision (log) { const _rev = 3; show(log, 'rev'); return _rev; }
function morphFlag (log, item) { const isMorph = !!item.isMorph; show(log, 'flag'); return [isMorph, item.name]; }
function morphFlagParameter (log, isMorph) { show(log, 'flag'); return isMorph; }
function constructorParameter (log, constructor) { show(log, 'class'); return new constructor('made').name; }
function constructorVariable (log, item) { const constructor = item.constructor; show(log, 'class'); return [constructor === Item, item.name]; }
function records (log, id) {
  const record = { id, _rev: 7, constructor: 'rec' }, doc = { id: 'r-1', _rev: 3, title: 't' };
  const list = [{ id: 1, n: 'a' }, { id: 2, n: 'b' }], other = { id: 1, kind: 'other' };
  show(log, 'records');
  return [record, doc, list, other, list[0] === other];
}
function idHolder (log, item) { const entry = { id: item.id, label: 'entry' }; show(log, item.name); return [entry, item.name, entry === item]; }
function instances (log, id) {
  const a = new Record(id, 'a'), b = new Record(id, 'b'), doc = Object.assign(new Record('r-1', 'doc'), { _rev: 3 });
  show(log, 'instances');
  return [a.id, a.label, b.id, b.label, a === b, doc.id, doc._rev];
}

export const scenarios = {
  constId: log => constId(log, { id: 'm1', name: 'item' }),
  destructuredId: log => destructuredId(log, { id: 7, name: 'item' }),
  forOfIds: log => forOfIds(log, [1, 2, 3]),
  parameterEqualToAnItemsId: log => { const item = { id: 'm1', name: 'item' }; return select(log, item.id, item); },
  varEqualToAnItemsId: log => legacyVar(log, { id: 'm1', name: 'item' }),
  parameterHoldingAnObject: log => optionsId(log, { a: 1 }),
  renamedControl: log => renamed(log, { id: 'm1', name: 'item' }),
  revisionParameter: log => revisions(log, 2),
  revisionConstant: log => lexicalRevision(log),
  morphFlag: log => morphFlag(log, { isMorph: true, name: 'item' }),
  morphFlagParameter: log => morphFlagParameter(log, true),
  constructorParameter: log => constructorParameter(log, Item),
  constructorVariable: log => constructorVariable(log, new Item('item')),
  plainRecords: log => records(log, 'rec-1'),
  plainIdOfAnotherObject: log => idHolder(log, { id: 'm1', name: 'item' }),
  classInstancesWithEqualIds: log => instances(log, 'k-1')
};
