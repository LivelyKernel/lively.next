// Calls through super(…) and super.m(…): stops in a call that computes an argument of the super call, and stops in
// the superclass constructor or method that the call runs, which Step Out leaves at the super call. Saves and restores
// of these stops continue the super call once.
function withDefaults (log, props) { log.push('defaults'); debugger; return { ...props, size: props.size || 10 }; }
class Shape {
  constructor (log, props) { log.push('shape ' + props.size); this.props = props; }
  describe (log, prefix) { log.push('describe ' + prefix); return prefix + ':' + this.props.size; }
}
class Square extends Shape { constructor (log, props) { super(log, withDefaults(log, props)); log.push('square'); } }
class Circle extends Shape { describe (log) { return super.describe(log, withDefaults(log, {}).size + '!') + '.'; } }
class Widget { constructor (log, n) { log.push('widget ' + n); debugger; this.n = n; log.push('widget done'); } }
class Fancy extends Widget { constructor (log, n) { super(log, n * 2); log.push('fancy ' + this.n); } }
class Fancier extends Fancy { constructor (log, n) { log.push('fancier'); super(log, n + 1); this.m = n; } }
class Panel { title (log, n) { log.push('panel ' + n); debugger; return 'p' + n; } }
class Dialog extends Panel { title (log, n) { const text = super.title(log, n + 1); log.push('dialog ' + text); return text + '!'; } }

export const scenarios = {
  stopInSuperArgument: log => new Square(log, {}).props.size,
  stopInSuperMethodArgument: log => new Circle(log, { size: 3 }).describe(log),
  stopInSuperConstructor: log => { const f = new Fancy(log, 1); return [f.n, log.length]; },
  stopInSuperSuperConstructor: log => { const f = new Fancier(log, 1); return [f.n, f.m]; },
  stopInSuperConstructorInLoop: log => { const out = []; for (let i = 0; i < 2; i++) out.push(new Fancy(log, i).n); return out; },
  stopInSuperMethod: log => new Dialog().title(log, 1)
};
