/* global describe, it */
import { expect } from 'mocha-es6';
import {
  MountStore, MemoryStore, VirtualStore, BrowserStorageStore,
  PrefixStore, ShardStore, ChrootGuardStore, AliasStore, HierarchicalStore,
  CachingStore, InFlightCoalescingStore, SerializedQueueStore, ConcurrencyLimitStore,
  FallbackStore, OverlayStore, ReadOnlyStore, DefaultValueStore, EmptyOnMissingStore,
  RetryStore, HeaderStore, AutoMkdirStore, AtomicStagingStore,
  TemplateStore, PatchingStore, JsonStore, NotifyingStore, RPCActionStore,
  resource
} from '../index.js';
import { subscribe, unsubscribe } from 'lively.notifications/index.js';

describe('storage combinators', () => {
  it('resolves mounts by explicit priority and longest prefix', async () => {
    const base = new HierarchicalStore(new MemoryStore());
    const override = new HierarchicalStore(new MemoryStore());
    await base.put('http://localhost:9011/a.txt', 'from-base');
    await override.put('http://localhost:9011/objectdb/a.txt', 'from-override');

    const router = new MountStore()
      .mount('http://', base, { name: 'http' })
      .mount('http://localhost:9011/objectdb/', override, { name: 'desktop-objectdb' });

    expect(await router.get('http://localhost:9011/a.txt')).equals('from-base');
    expect(await router.get('http://localhost:9011/objectdb/a.txt')).equals('from-override');
    expect(await router.at('http://localhost:9011/objectdb/').join('a.txt').read()).equals('from-override');
  });

  it('supports HierarchicalStore over MemoryStore and CachingStore', async () => {
    const h = new HierarchicalStore(new MemoryStore());
    await h.ensureExistance('mem://host/dir/sub/a.txt', 'hello');
    await h.put('mem://host/dir/b.txt', 'world');
    expect(await h.get('mem://host/dir/sub/a.txt')).equals('hello');
    const listing = await h.dirList('mem://host/dir/', 'infinity');
    expect(listing.map(r => r.path()).sort()).deep.equals(['/dir/b.txt', '/dir/sub/', '/dir/sub/a.txt']);

    let hits = 0;
    const origin = new MemoryStore({ '/k': 'v1' });
    const origGet = origin.get.bind(origin);
    origin.get = async (...args) => { hits++; return origGet(...args); };

    const cached = new CachingStore(new MemoryStore(), origin);
    expect(await cached.get('mem:///k')).equals('v1');
    expect(await cached.get('mem:///k')).equals('v1');
    expect(hits).equals(1);
    await cached.invalidate('mem:///k');
    expect(await cached.get('mem:///k')).equals('v1');
    expect(hits).equals(2);
  });

  it('coalesces concurrent reads and enforces serialization / concurrency limits', async () => {
    let calls = 0;
    const slow = new MemoryStore({ '/x': 'ok' });
    const origGet = slow.get.bind(slow);
    slow.get = async ref => { calls++; await new Promise(r => setTimeout(r, 15)); return origGet(ref); };
    const coalesced = new InFlightCoalescingStore(slow);
    const [a, b, c] = await Promise.all([coalesced.get('mem:///x'), coalesced.get('mem:///x'), coalesced.get('mem:///x')]);
    expect([a, b, c]).deep.equals(['ok', 'ok', 'ok']);
    expect(calls).equals(1);

    let active = 0, peak = 0;
    const limited = new ConcurrencyLimitStore(2, {
      get: async ref => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 10)); active--; return ref.name(); }
    });
    await Promise.all(['a', 'b', 'c', 'd', 'e'].map(k => limited.get(`mem:///${k}`)));
    expect(peak).equals(2);

    const order = [];
    const queued = new SerializedQueueStore({
      put: async (ref, val) => { await new Promise(r => setTimeout(r, val === 1 ? 15 : 2)); order.push(val); }
    });
    await Promise.all([queued.put('mem:///q', 1), queued.put('mem:///q', 2)]);
    expect(order).deep.equals([1, 2]);
  });

  it('supports OverlayStore, FallbackStore, ReadOnlyStore, EmptyOnMissingStore', async () => {
    const lower = new HierarchicalStore(new MemoryStore());
    const upper = new HierarchicalStore(new MemoryStore());
    await lower.put('ov:///a.txt', 'lower-a');
    await lower.put('ov:///b.txt', 'lower-b');

    const overlay = new OverlayStore(upper, lower);
    await overlay.put('ov:///a.txt', 'upper-a');
    await overlay.delete('ov:///b.txt');
    expect(await overlay.get('ov:///a.txt')).equals('upper-a');
    expect(await overlay.exists('ov:///b.txt')).equals(false);
    expect(await lower.exists('ov:///b.txt')).equals(true);
    expect((await overlay.children('ov:///')).map(r => r.name())).deep.equals(['a.txt']);

    const fb = new FallbackStore([new MemoryStore(), new MemoryStore({ '/z': 'found' })]);
    expect(await fb.get('fb:///z')).equals('found');

    const ro = new ReadOnlyStore(upper);
    let roErr;
    try { await ro.put('ov:///x', 'nope'); } catch (e) { roErr = e; }
    expect(roErr.message).includes('ReadOnlyStore');

    const empty = new EmptyOnMissingStore({ get: async () => { throw new Error('missing'); }, children: async () => { throw new Error('missing'); } });
    expect(await empty.get('e:///nope')).equals('');
    expect(await empty.children('e:///')).deep.equals([]);
  });

  it('supports PrefixStore, ShardStore, ChrootGuardStore, AliasStore, RetryStore, AtomicStagingStore', async () => {
    const kv = new BrowserStorageStore({ fallbackToMemory: true, storage: null });
    const jsonPrefixed = new DefaultValueStore({ login: 'guest' }, new JsonStore(new PrefixStore('gh_', kv), { safe: true }));
    expect(await jsonPrefixed.get('local:///user')).deep.equals({ login: 'guest' });
    await jsonPrefixed.put('local:///user', { login: 'ada' });
    expect(await jsonPrefixed.get('local:///user')).deep.equals({ login: 'ada' });
    expect(await kv.get('local:///gh_user')).equals('{"login":"ada"}');

    const memH = new HierarchicalStore(new MemoryStore());
    const sharded = new ShardStore(new AutoMkdirStore(memH));
    await sharded.put('cas:///abcdef1234', 'blob');
    expect(await memH.get('cas:///ab/cdef1234.json')).equals('blob');

    const guarded = new ChrootGuardStore('fs:///root/', memH);
    let escErr;
    try { await guarded.get('fs:///root/../../etc/passwd'); } catch (e) { escErr = e; }
    expect(escErr.statusCode).equals(403);

    const winGuarded = new ChrootGuardStore('file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/app/', memH);
    expect(winGuarded._guard('file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/app/local_projects/p//assets/').url)
      .equals('file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/app/local_projects/p/assets/');
    let winEscErr;
    try { winGuarded._guard('file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/app/../../Windows/win.ini'); } catch (e) { winEscErr = e; }
    expect(winEscErr.statusCode).equals(403);

    const aliased = new AliasStore({ 'v:///pop.cp.js': 'cas:///ab/cdef1234.json' }, memH);
    expect(await aliased.get('v:///pop.cp.js')).equals('blob');

    let tries = 0;
    const retrying = new RetryStore({ maxAttempts: 3 }, {
      get: async () => { tries++; if (tries < 3) throw new Error('transient'); return 'ok'; }
    });
    expect(await retrying.get('r:///x')).equals('ok');
    expect(tries).equals(3);

    const atomicMem = new HierarchicalStore(new MemoryStore());
    const atomic = new AtomicStagingStore({}, atomicMem);
    await atomic.put('a:///file.txt', 'clean');
    expect(await atomicMem.get('a:///file.txt')).equals('clean');
  });

  it('supports TemplateStore, PatchingStore, NotifyingStore, RPCActionStore, HeaderStore, and Resource.via', async () => {
    const tpl = new TemplateStore({ '%NAME%': 'Lively' }, new VirtualStore({ '/hi.txt': 'Hello %NAME%!' }));
    expect(await tpl.get('t:///hi.txt')).equals('Hello Lively!');

    const virt = new VirtualStore({ 'file:///app/import-map.json': ref => `map:${ref.url}` });
    expect(await virt.get('file:///app/import-map.json?projectName=demo')).equals('map:file:///app/import-map.json?projectName=demo');

    const patched = new PatchingStore(s => s.replace('foo', 'bar'), new VirtualStore({ '/p.js': 'const x = foo;' }));
    expect(await patched.get('p:///p.js')).equals('const x = bar;');

    const events = [];
    const handler = evt => events.push(evt);
    subscribe('test/save', handler);
    try {
      const notifying = new NotifyingStore(new MemoryStore(), { saveTopic: 'test/save' });
      await notifying.put('n:///a.js', 'code');
      expect(events.length).equals(1);
      expect(events[0].name).equals('a.js');
    } finally {
      unsubscribe('test/save', handler);
    }

    const rpc = new RPCActionStore(
      { GET: { echo: 'msg' }, POST: { add: 'a b' } },
      { echo: ({ msg }) => ({ echoed: msg }), add: ({ a, b }) => ({ sum: a + b }) },
      { baseURL: 'rpc://local/' }
    );
    expect(await rpc.get('rpc://local/echo?msg=hi')).deep.equals({ echoed: 'hi' });
    expect(await rpc.merge('rpc://local/add', { a: 2, b: 3, extra: 99 })).deep.equals({ sum: 5 });

    let seenHeaders;
    const hdr = new HeaderStore(() => ({ authorization: 'Bearer tok' }), {
      get: async (ref, opts) => { seenHeaders = opts.headers; return 'ok'; }
    });
    await hdr.get('h:///x');
    expect(seenHeaders.authorization).equals('Bearer tok');

    const localRes = resource('local://via-test/doc.json');
    const jsonRes = localRes.via(s => new JsonStore(s, { pretty: true }));
    await jsonRes.write({ ok: true });
    expect(await jsonRes.read()).deep.equals({ ok: true });
    expect(await localRes.read()).includes('"ok": true');
  });
});
