import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { generateImportMapForPackage, installDeps, nodeHttpFetch } from '../plugins/lib-lookup.js';
import { fetch as jspmFetch, setFetch } from '@jspm/generator';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lively-browser-cache-'));
try {
  const manifest = path.join(root, 'package.json');
  const cacheFile = path.join(root, '.cachedImportMap.json');
  await fs.writeFile(manifest, JSON.stringify({ name: 'fixture', dependencies: {} }));
  const generated = await generateImportMapForPackage(root);
  assert.deepEqual(JSON.parse(await fs.readFile(cacheFile, 'utf8')), generated);
  assert.deepEqual(generated._dependencies, {});
  await assert.rejects(fs.access(path.join(root, 'browser-import-map.json')), { code: 'ENOENT' });
  const before = await fs.stat(cacheFile);
  const fetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('A valid cached map must not access the network'); };
  try { assert.deepEqual(await generateImportMapForPackage(root), generated); } finally { globalThis.fetch = fetch; }
  assert.equal((await fs.stat(cacheFile)).mtimeMs, before.mtimeMs);

  const dependencies = { 'lively.lang': 'workspace:*' };
  await fs.writeFile(manifest, JSON.stringify({ name: 'fixture', dependencies }));
  const refreshed = await generateImportMapForPackage(root);
  assert.deepEqual(refreshed._dependencies, dependencies);
  assert.deepEqual(JSON.parse(await fs.readFile(cacheFile, 'utf8')), refreshed);
  await fs.unlink(cacheFile);
  assert.deepEqual(await generateImportMapForPackage(root), refreshed);
  // Legacy hidden maps have no manifest or module-closure metadata.
  await fs.writeFile(cacheFile, JSON.stringify({ imports: {} }));
  assert.deepEqual(await generateImportMapForPackage(root), refreshed);
  const mappedUrl = 'https://ga.jspm.io/npm:map-fixture@1.0.0/load.js';
  const dependencyUrl = new URL('./dependency.js', mappedUrl).href;
  setFetch(async url => {
    if (String(url) === mappedUrl) return new Response('export { value } from "./dependency.js";');
    if (String(url) === dependencyUrl) return new Response('export const value = 42;');
    throw new Error('Unexpected generator request: ' + url);
  });
  try {
    await fs.writeFile(manifest, JSON.stringify({ name: 'fixture', dependencies,
      systemjs: { map: { loader: { node: 'map-fixture/load', '~node': mappedUrl.replace(/^https:/, 'esm:') } } } }));
    const mapped = await generateImportMapForPackage(root);
    assert(mapped._modules.includes(mappedUrl));
    assert(mapped._modules.includes(dependencyUrl));
    assert(mapped.integrity[mappedUrl.replace(/^https:/, 'esm:')]);
    setFetch(() => { throw new Error('A mapped module cache must not access the network'); });
    assert.deepEqual(await generateImportMapForPackage(root), mapped);
  } finally { setFetch(globalThis.fetch); }

  // CDN builds, such as jspm.io's build of mermaid, load chunks with dynamic
  // imports of constant template literals; the chunks belong to the closure.
  const chunkedUrl = 'https://ga.jspm.io/npm:chunk-fixture@1.0.0/index.js';
  const chunkUrl = new URL('./chunk.js', chunkedUrl).href;
  setFetch(async url => {
    if (String(url) === chunkedUrl) return new Response('export const load = () => import(`./chunk.js`); export const pick = name => import(`./${name}.js`);');
    if (String(url) === chunkUrl) return new Response('export default 1;');
    throw new Error('Unexpected generator request: ' + url);
  });
  try {
    await fs.writeFile(manifest, JSON.stringify({ name: 'fixture', dependencies,
      systemjs: { map: { chunked: { node: 'chunk-fixture', '~node': chunkedUrl.replace(/^https:/, 'esm:') } } } }));
    const chunked = await generateImportMapForPackage(root);
    assert(chunked._modules.includes(chunkUrl), 'The chunk of a constant template import must be in the module closure');
  } finally { setFetch(globalThis.fetch); }
  console.log('Hidden browser map generation, cache reuse, manifest refresh, and mapped module closure passed.');
} finally { await fs.rm(root, { recursive: true, force: true }); }

const installs = [];
const generator = {
  map: { imports: { eslint: 'implicit-peer-version' } },
  async install(specifier) { installs.push(specifier); },
  getMap() { return this.map; },
  async uninstall() {}
};
await installDeps(generator, [['eslint', '7.32.0'], ['@buxlabs/amd-to-es6', '0.16.3']], {}, {}, undefined, async () => []);
assert.deepEqual(installs, ['eslint@7.32.0']);
console.log('Explicit browser dependency pins override existing peer mappings.');

const payload = 'export const value = ' + JSON.stringify('x'.repeat(32 * 1024)) + ';\n';
const httpServer = http.createServer((req, res) => {
  if (req.url === '/redirect') {
    res.writeHead(302, { location: '/br' });
    res.end();
    return;
  }
  if (req.url === '/br') {
    res.writeHead(200, { 'content-type': 'application/javascript', 'content-encoding': 'br', 'cache-control': 'public, max-age=3600' });
    res.end(zlib.brotliCompressSync(Buffer.from(payload)));
    return;
  }
  if (req.url === '/gzip') {
    res.writeHead(200, { 'content-type': 'application/javascript', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(Buffer.from(payload)));
    return;
  }
  if (req.url === '/deflate') {
    res.writeHead(200, { 'content-type': 'application/javascript', 'content-encoding': 'deflate' });
    res.end(zlib.deflateSync(Buffer.from(payload)));
    return;
  }
  if (req.url === '/head') {
    res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': '1234' });
    res.end();
    return;
  }
  if (req.url === '/truncated') {
    res.writeHead(200, { 'content-length': '1000' });
    res.write('partial');
    res.socket.destroy();
    return;
  }
  if (req.url === '/stall') {
    res.writeHead(200, { 'content-length': '1000' });
    res.write('wait');
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
try {
  const redirected = await nodeHttpFetch(`${baseUrl}/redirect`);
  assert.equal(redirected.status, 200);
  assert.equal(redirected.url, `${baseUrl}/br`);
  assert.equal(redirected.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal(Buffer.from(await redirected.arrayBuffer()).toString('utf8'), payload);

  const [gz, def, head] = await Promise.all([
    nodeHttpFetch(`${baseUrl}/gzip`),
    nodeHttpFetch(`${baseUrl}/deflate`),
    nodeHttpFetch(`${baseUrl}/head`, { method: 'HEAD' })
  ]);
  assert.equal(await gz.text(), payload);
  assert.equal(await def.text(), payload);
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const burst = await Promise.all(Array.from({ length: 24 }, () => nodeHttpFetch(`${baseUrl}/br`).then(r => r.arrayBuffer())));
  assert.ok(burst.every(buf => buf.byteLength === Buffer.byteLength(payload)));

  setFetch(nodeHttpFetch);
  try {
    const viaJspm = await jspmFetch(`${baseUrl}/redirect`, { cache: 'no-store' });
    assert.equal(viaJspm.status, 200);
    assert.equal(viaJspm.url, `${baseUrl}/br`);
    assert.equal(await viaJspm.text(), payload);
  } finally { setFetch(globalThis.fetch); }

  await assert.rejects(nodeHttpFetch(`${baseUrl}/truncated`), /closed prematurely|socket hang up|ECONNRESET/i);
  await assert.rejects(nodeHttpFetch(`${baseUrl}/stall`, { timeout: 150 }), /timed out/i);
  console.log('nodeHttpFetch handles redirects, compression, HEAD, concurrent bursts, premature close, and timeouts.');
} finally {
  httpServer.closeAllConnections?.();
  await new Promise(resolve => httpServer.close(resolve));
}
