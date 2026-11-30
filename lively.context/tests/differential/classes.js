// Classes: constructors, super, accessors, static and private members, nested classes and class expressions.
import { Base } from './dep.js';

class Counter { constructor (v) { this.log = []; debugger; this.value = v; this.log.push('c'); } inc () { return ++this.value; } }
class Parent { constructor (a) { this.a = a; } who () { return 'P' + this.a; } }
class Child extends Parent { constructor (a, b) { super(a); debugger; this.b = b; } who () { return 'C' + super.who() + this.b; } }
class NoConstructor extends Child { extra () { return this.a + this.b; } }
class FromPlainModule extends Base { constructor (n) { super(n); debugger; this.tag = 't'; } hello () { return super.hello() + '!'; } }
class Early { constructor (x) { this.x = x; debugger; if (!x) return; this.y = x * 2; } }
class Explicit { constructor () { debugger; return { replaced: true }; } }
class Fields { f = 1; g = this.f + 1; constructor (h) { debugger; this.h = h + this.g; } }
class Inner { constructor (v) { debugger; this.v = v; } }
class Outer { constructor () { this.inner = new Inner(3); this.done = true; } }
class Accessors { constructor () { this._v = 5; } get v () { debugger; return this._v * 2; } set v (x) { debugger; this._v = x; } }
class Factory { static make (n) { debugger; return new this(n); } constructor (n) { this.n = n; } }
class SuperStop { m (x) { debugger; return x + 1; } static s () { return 'sA'; } }
class SuperCaller extends SuperStop {
  m (x) { const r = super.m(x); return r * 10; }
  viaArrow () { const g = x => super.m(x); debugger; return [1, 2].map(g); }
  keep () { this.saved = () => super.m(9); debugger; return this.saved(); }
  static t () { debugger; return super.s() + '!'; }
  compound () { this.n = 1; debugger; this.n += 2; this.n **= 2; return this.n; }
}
class AsyncBase { async load (v) { const r = await Promise.resolve(v); debugger; return r + 1; } }
class AsyncSub extends AsyncBase { async load (v) { const r = await super.load(v); return r * 2; } }
class Widget extends Base {
  constructor (name) { super(name); this.items = ['a', 'b']; this.count = 0; }
  get label () { return 'W:' + this.name; }
  async load (log) { try { debugger; const v = await Promise.resolve(2); return [v, this.label]; } finally { log.push('count ' + ++this.count); } }
  loop () { const out = []; for (const it of this.items) { debugger; out.push(it + this.count); } return out; }
  tryCatch () { try { debugger; throw new Error('e'); } catch (e) { return e.message + this.count; } finally { this.count += 10; } }
  hello () { debugger; return super.hello() + '/' + this.label; }
  switchy (k) { debugger; switch (k) { case 'a': return 1; case 'b': return 2; default: return super.hello(); } }
  destructure ({ a, b = this.count } = {}) { debugger; const [x, ...rest] = this.items; return [a, b, x, rest]; }
  timer () { return new Promise(resolve => setTimeout(() => { debugger; resolve(this.name + '!'); }, 0)); }
  gen () { const self = this; function * g () { debugger; yield self.name; yield 2; } return [...g()]; }
}
class Shapes extends Base {
  #p = 1; static #count = 0; static field = 'sf'; inst = 'if';
  constructor (v, w = v * 2) { super(v); this.w = w; Shapes.#count++; }
  get g () { return 'g' + this.#p; } set s (v) { this._s = v + this.#p; }
  static get sg () { return 'sg' + Shapes.#count; }
  #priv (x) { return x * 10 + this.#p; } usePriv (x) { return this.#priv(x); }
  static #sp () { return 'sp'; } static useSp () { return Shapes.#sp(); }
  setPriv (v) { this.#p = v; this.#p += 1; return this.#p; }
  superComputed (k) { return super[k](); }
  superOptional () { return [super.hello?.(), super.missing?.(2) ?? 'none']; }
  args () { return arguments.length; }
  1 () { return 'one'; } 'str-key' () { return 'str'; }
  newTarget () { return typeof new.target; }
  async superInAsyncArrow () { return (async () => { await null; return super.hello(); })(); }
}
const Mixin = S => class extends S { mixed () { return 'mix:' + super.hello(); } };
const Expression = class extends Base { m () { debugger; return super.hello(); } };
function makeClass (k) { return class { get () { debugger; return k; } }; }
const objectProto = { m () { return 'proto'; } };
const objectWithSuper = { __proto__: objectProto, m () { debugger; return 'own+' + super.m(); } };
// Methods with a for…of loop run natively; the arrows that they and field initializers create keep their this and arguments.
class Panel {
  constructor () { this.tag = 'panel'; this.items = ['a', 'b']; this.handlers = []; this.k = 3; }
  attach () { for (const item of this.items) this.handlers.push(() => this.tag + ':' + item); return this.handlers.map(h => h()); }
  attachLater () { for (const item of this.items) this.handlers.push(() => this.select(item)); return this; }
  select (item) { this.selected = item; return 'selected ' + item; }
  scaled (xs) { const out = []; for (const x of xs) out.push(x); return out.map(x => x * this.k); }
  async scaledLater (xs) { for (const x of xs) await null; return xs.map(x => x * this.k); }
  argumentsLater () { for (const x of []); return () => [arguments.length, arguments[0]]; }
}
class Clicker { count = 0; onClick = () => ++this.count; owner = () => this.constructor.name; }
// Exceptions that a caller catches: an awaiting caller, a promise handler and a natively running loop.
class Loader {
  async load (x) { await null; if (x === 'bad') throw new Error('bad ' + x); return 'ok ' + x; }
  async loadEach (xs) { const out = []; for (const x of xs) { try { out.push(await this.load(x)); } catch (e) { out.push('caught ' + e.message); } } return out; }
  async loadOne (x) { try { return await this.load(x); } catch (e) { return 'caught ' + e.message; } }
  loadOrDefault (x) { return this.load(x).catch(e => 'default ' + e.message); }
  check (x) { if (x === 'bad') throw new Error('sync ' + x); return x; }
  checkEach (xs) { const out = []; for (const x of xs) { try { out.push(this.check(x)); } catch (e) { out.push('caught ' + e.message); } } return out; }
}

export const scenarios = {
  // constructors
  constructorStop: log => { const c = new Counter(5); c.inc(); return [c.value, c.log, c instanceof Counter, c.constructor === Counter]; },
  subclassConstructor: log => { const c = new Child(1, 2); return [c.a, c.b, c.who(), c instanceof Parent]; },
  inheritedConstructor: log => { const c = new NoConstructor(3, 4); return [c.extra(), c.who(), c instanceof Child]; },
  superclassFromPlainModule: log => { const c = new FromPlainModule('n'); return [c.tag, c.hello(), c.name]; },
  earlyReturn: log => [new Early(0), new Early(2)].map(e => [e.x, e.y]),
  explicitReturn: log => { const e = new Explicit(); return [e.replaced, e instanceof Explicit]; },
  fieldInitializers: log => { const f = new Fields(10); return [f.f, f.g, f.h]; },
  nestedNew: log => { const o = new Outer(); return [o.inner.v, o.done]; },
  newInMap: log => [1, 2].map(v => new Inner(v)).map(i => i.v),
  reflectConstruct: log => { const c = Reflect.construct(Counter, [9]); return [c.value, c instanceof Counter]; },
  // methods, accessors and super
  accessors: log => { const g = new Accessors(); const a = g.v; g.v = 7; return [a, g._v, g.v]; },
  staticFactory: log => { const s = Factory.make(4); return [s.n, s instanceof Factory]; },
  superCallStops: log => new SuperCaller().m(1),
  superInArrow: log => new SuperCaller().viaArrow(),
  storedSuperArrow: log => { const b = new SuperCaller(); const r = b.keep(); return [r, b.saved()]; },
  staticSuper: log => SuperCaller.t(),
  compoundMemberAssignment: log => new SuperCaller().compound(),
  asyncSuper: async log => await new AsyncSub().load(2),
  asyncMethodFinally: async log => await new Widget('l').load(log),
  methodForOf: log => new Widget('o').loop(),
  methodTryCatch: log => { const w = new Widget('t'); return [w.tryCatch(), w.count]; },
  superWithGetter: log => new Widget('h').hello(),
  switchWithSuper: log => ['a', 'b', 'c'].map(k => new Widget('s').switchy(k)),
  parameterDefaultReadsThis: log => new Widget('d').destructure({ a: 1 }),
  timerCallback: log => new Widget('ti').timer(),
  generatorSpreadInMethod: log => new Widget('g').gen(),
  // shapes without stops
  privateAndStatic: log => {
    const s = new Shapes(3);
    return [s.w, s.inst, Shapes.field, s.g, (s.s = 2, s._s), Shapes.sg.startsWith('sg'), s.usePriv(2), Shapes.useSp()];
  },
  privateUpdate: log => new Shapes(1).setPriv(5),
  superComputedAndKeys: log => { const s = new Shapes(1); return [s.superComputed('hello'), s.args(1, 2), s[1](), s['str-key'](), s.newTarget()]; },
  superOptionalCall: log => new Shapes(1).superOptional(),
  superInAsyncArrow: async log => await new Shapes(4).superInAsyncArrow(),
  mixin: log => { const M = new (Mixin(Base))('m'); return [M.mixed(), M.hello(), M instanceof Base]; },
  classExpression: log => new Expression('e').m(),
  classesPerCall: log => { const A = makeClass(1), B = makeClass(2); return [new A().get(), new B().get(), A === B]; },
  classInFunction: log => {
    class P { constructor (x) { this.x = x; debugger; this.y = x + 1; } }
    const p = new P(1);
    return [p.x, p.y, p instanceof P];
  },
  objectMethodWithSuper: log => objectWithSuper.m(),
  // arrows of natively running methods and of field initializers
  nativeClosuresWithThis: log => new Panel().attach(),
  nativeClosuresCalledLater: log => { const p = new Panel().attachLater(); return [p.handlers.map(h => h()), p.selected]; },
  nativeMapCallbackWithThis: log => new Panel().scaled([1, 2]),
  asyncNativeMapCallbackWithThis: async log => new Panel().scaledLater([1, 2]),
  nativeClosureArguments: log => new Panel().argumentsLater('P', 'Q')(),
  fieldArrows: log => { const c = new Clicker(), click = c.onClick, owner = c.owner; return [click(), click(), c.count, owner()]; },
  // caught exceptions
  caughtAfterAwaitInNativeLoop: async log => new Loader().loadEach(['a', 'bad', 'c']),
  caughtAfterAwait: async log => new Loader().loadOne('bad'),
  caughtByPromiseHandler: log => new Loader().loadOrDefault('bad'),
  caughtByNativeLoop: log => new Loader().checkEach(['a', 'bad'])
};
