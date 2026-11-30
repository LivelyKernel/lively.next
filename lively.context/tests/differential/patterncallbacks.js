// Stops in callbacks of map and forEach whose parameters or bodies destructure rows with an id, with and without
// rest elements and spreads.
class Model {
  constructor (log) { this.log = log; this.count = 0; }
  fire () { this.count++; this.log.push('fire'); debugger; return this.count; }
}
const rows = () => [{ id: 1, name: 'a', extra: true }, { id: 2, name: 'b' }];

export const scenarios = {
  restParam: log => { const m = new Model(log); return rows().map(({ id, name, ...rest }) => { if (id === 2) m.fire(); return `${id}${name}${Object.keys(rest)}`; }); },
  plainPatternParam: log => { const m = new Model(log); return rows().map(({ id, name }) => { if (id === 2) m.fire(); return `${id}${name}`; }); },
  restInBody: log => { const m = new Model(log); return rows().map(row => { const { id, name, ...rest } = row; if (id === 2) m.fire(); return `${id}${name}${Object.keys(rest)}`; }); },
  identifierParam: log => { const m = new Model(log); return rows().map(row => { if (row.id === 2) m.fire(); return `${row.id}${row.name}`; }); },
  restParamNoStopInCallback: log => { const m = new Model(log); const r = rows().map(({ id, ...rest }) => id + Object.keys(rest).length); m.fire(); return r; },
  restInBodyForEach: log => { const m = new Model(log), out = []; rows().forEach(row => { const { id, ...rest } = row; if (id === 2) m.fire(); out.push(id + Object.keys(rest).join()); }); return out; },
  spreadInCallback: log => { const m = new Model(log); return rows().map(row => { const copy = { ...row, seen: true }; if (row.id === 2) m.fire(); return Object.keys(copy).join(); }); }
};
