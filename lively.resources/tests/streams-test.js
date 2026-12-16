/* global describe, it */
import { expect } from 'mocha-es6';
import {
  WRITE_ON_STREAM,
  JsonWriteStream,
  NodeWritableSink,
  StringSink,
  BufferSink,
  ObjectCollectorSink,
  ProgressFilter,
  StoreWriteSink,
  HierarchicalStore,
  MemoryStore,
  sha1Hex,
  streamTo,
  createFiles,
  createFileSpec,
  resource
} from '../index.js';

describe('polymorphic write streams', () => {
  it('supports triple-dispatch via WRITE_ON_STREAM into JSON and ObjectCollector sinks', async () => {
    class Point {
      constructor (x, y) { this.x = x; this.y = y; }
      async [WRITE_ON_STREAM] (stream) {
        await stream.beginMap();
        await stream.writeKey('x'); await stream.writeNumber(this.x);
        await stream.writeKey('y'); await stream.writeNumber(this.y);
        await stream.endMap();
      }
    }

    const pt = new Point(3, 4);
    const jsonSink = new StringSink();
    await streamTo(pt, new JsonWriteStream(jsonSink));
    expect(jsonSink.result()).equals('{"x":3,"y":4}');

    const obj = await streamTo(pt, new ObjectCollectorSink());
    expect(obj).deep.equals({ x: 3, y: 4 });
  });

  it('streams nested JSON with string/key transforms, ProgressFilter, BufferSink, and sha1Hex', async () => {
    const payload = {
      base: 'file:///repo/pkg/a.js',
      list: [1, true, null, 'ok'],
      nested: { 'file:///repo/pkg/b.js': { name: 'b' } }
    };
    const strip = s => s.startsWith('file:///repo/') ? s.slice('file:///repo/'.length) : s;

    const strSink = new StringSink();
    const progressEvents = [];
    const progress = new ProgressFilter(strSink, { onProgress: e => progressEvents.push(e) });
    const json = new JsonWriteStream(progress, { transformString: strip, transformKey: strip });
    await streamTo(payload, json);

    const rendered = strSink.result();
    expect(JSON.parse(rendered)).deep.equals({
      base: 'pkg/a.js',
      list: [1, true, null, 'ok'],
      nested: { 'pkg/b.js': { name: 'b' } }
    });
    expect(progressEvents.length).greaterThan(0);
    expect(sha1Hex('abc')).equals('a9993e364706816aba3e25717850c26c9cd0d89d');

    const bufSink = new BufferSink();
    await bufSink.writeString('hello');
    await bufSink.close();
    expect(bufSink.result().byteLength).equals(5);
  });

  it('streams directory trees via StoreWriteSink and createFileSpec', async () => {
    const store = new HierarchicalStore(new MemoryStore());
    const sink = new StoreWriteSink(store, 'mem://tree/');
    await sink.writeTree({
      'a.js': 'export const a = 1;',
      sub: { 'b.txt': 'hello' }
    });
    await sink.close();

    expect(await store.get('mem://tree/a.js')).equals('export const a = 1;');
    expect(await store.get('mem://tree/sub/b.txt')).equals('hello');

    await createFiles('local://pws-spec-test/', {
      'one.txt': '1',
      dir: { 'two.txt': '2' }
    });
    const spec = await createFileSpec(resource('local://pws-spec-test/'));
    expect(spec).deep.equals({
      'one.txt': '1',
      dir: { 'two.txt': '2' }
    });
    await resource('local://pws-spec-test/').remove();
  });

  it('batches JsonWriteStream writes through NodeWritableSink with backpressure', async () => {
    const writes = [];
    let ended = false;
    const drainHandlers = [];
    const fakeWritable = {
      write (chunk, cb) {
        writes.push(chunk);
        const needDrain = writes.length % 2 === 1;
        setTimeout(() => {
          cb?.();
          if (needDrain) while (drainHandlers.length) drainHandlers.shift()();
        }, 0);
        return !needDrain;
      },
      once (ev, fn) { if (ev === 'drain') drainHandlers.push(fn); },
      off (ev, fn) {
        if (ev === 'drain') {
          const i = drainHandlers.indexOf(fn);
          if (i >= 0) drainHandlers.splice(i, 1);
        }
      },
      end (cb) { ended = true; cb?.(); }
    };
    const payload = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'item-' + i })) };
    await streamTo(payload, new JsonWriteStream(new NodeWritableSink(fakeWritable, { bufferSize: 256 }), { bufferSize: 256 }));
    expect(ended).equals(true);
    expect(writes.length).lessThan(30);
    expect(JSON.parse(writes.join(''))).deep.equals(payload);
  });
});
