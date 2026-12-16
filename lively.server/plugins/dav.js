/* global System, process, Buffer */
import {
  resource,
  BufferSink,
  MemoryStore,
  InFlightCoalescingStore,
  ChrootGuardStore
} from 'lively.resources';
import { string } from 'lively.lang';
import * as child from 'node:child_process';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeSourceHashes } from '../source-hashes.js';
import { handleDAVRequest, contentType } from '../dav-handler.js';
import { searchPackages } from '../code-search.js';

const COMPRESSABLE_URLS = [
  'components_cache'
];

const compression = 'gzip'; // can be either 'gzip' or 'brotli' where 'brotli' takes drastically longer to compress but yields slightly smaller bundles;

/** The desktop app serves precompressed bundles without a content encoding. */
function staticContentType (filePath) {
  return contentType(/\.(js|css)\.(br|gz)$/.test(filePath) ? filePath.slice(0, -3) : filePath);
}

function loadLibrarySnapshotBuilder () {
  const candidates = [
    path.join(fileURLToPath(System.baseURL), 'lively.server/scripts/build-library-snapshot.cjs'),
    path.join(fileURLToPath(System.baseURL), 'scripts/build-library-snapshot.cjs')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return System._nodeRequire(candidate);
  }
  return System._nodeRequire(candidates[0]);
}

export default class LivelyDAVPlugin {
  constructor () {
    this.options = {
      rootDirectory: process.cwd(),
      excludedDirectories: [],
      excludedFiles: ['.DS_Store'],
      includedFiles: undefined/* allow all */
    };
    this._snapshotCache = new MemoryStore();
    this._snapshotStore = new InFlightCoalescingStore({
      get: async () => this._buildCompressedLibrary()
    });
  }

  setOptions (opts) { Object.assign(this.options, opts); }

  get pluginId () { return 'jsdav'; }

  toString () { return `<${this.pluginId}>`; }

  get after () { return ['cors', 'socketio', 'eval']; }

  setup ({ server, port }) {
    server.once('close', () => this.server = null);
    this.server = server;
    if (process.env.ENTR_SUPPORT === '1') {
      child.execFile('sh', ['-c', `find "$1" | entr -n -r -d -s 'curl --header "x-lively-refresh-file-hashes: true" http://localhost:${port}/file-hash-regeneration.js'`, 'sh', this.options.rootDirectory], () => { });
    }
    this.fileHashes = {};
    this.computeFileHashes();
  }

  async computeFileHashes () {
    if (this._skipHashUpdate) {
      this._skipHashUpdate = false;
      return;
    }
    console.log('[lively.server] creating file hash map');
    this.fileHashes = await computeSourceHashes(pathToFileURL(this.options.rootDirectory).href);
    console.log('[lively.server] finished file hash map');

    // Skip the tar+gzip step when a pre-built snapshot is available
    // (bundled distributions set LIVELY_PREBUILT_LIBRARY_SNAPSHOT so the
    // server doesn't re-generate the blob on every launch).
    const prebuiltSnapshot = process.env.LIVELY_PREBUILT_LIBRARY_SNAPSHOT;
    if (prebuiltSnapshot && fs.existsSync(prebuiltSnapshot)) {
      try {
        console.log('[lively.server] loading pre-built library snapshot: ' + prebuiltSnapshot);
        await this._snapshotCache.put('/compressedLibrary', fs.readFileSync(prebuiltSnapshot));
        console.log('[lively.server] pre-built library snapshot loaded');
        return;
      } catch (err) {
        console.warn('[lively.server] failed to load pre-built snapshot, regenerating:', err.message);
      }
    }

    console.log('[lively.server] creating library snapshot...');
    await this.compressLibraryCode();
    console.log('[lively.server] finished library snapshot');
  }

  async _buildCompressedLibrary () {
    const { createLibraryTarStream } = loadLibrarySnapshotBuilder();
    const { stream } = createLibraryTarStream(fileURLToPath(System.baseURL));
    const compressed = stream.pipe(compression === 'brotli' ? zlib.createBrotliCompress() : zlib.createGzip());
    const sink = new BufferSink();
    for await (const chunk of compressed) {
      await sink.writeBytes(chunk);
    }
    await sink.close();
    const bytes = Buffer.from(sink.result());
    await this._snapshotCache.put('/compressedLibrary', bytes);
    return bytes;
  }

  compressLibraryCode () {
    return this._snapshotStore.get('mem:///compressedLibrary');
  }

  /** A no-op; part of the plugin API that the DAV tests call. */
  patchServerForJsDAV (server) {}

  async handleRequest (req, res, next) {
    if (req.headers['x-lively-refresh-file-hashes']) {
      await this.computeFileHashes();
      res.writeHead(200);
      res.end();
      return;
    }

    let proxyPath = '';
    // Fix URL to allow non-root installations
    // In Apache config, set:
    //   RequestHeader set x-lively-proxy-path /[your-path]
    if (req.headers['x-lively-proxy-path']) {
      proxyPath = req.headers['x-lively-proxy-path'];
      if (proxyPath.endsWith('/')) proxyPath = proxyPath.slice(0, -1);
    }
    const baseURI = proxyPath + '/';
    req.url = proxyPath + req.url;

    if (req.url === '/compressed-sources') {
      res.setHeader('Content-Encoding', compression === 'brotli' ? 'br' : 'gzip');
      let payload = await this._snapshotCache.get('/compressedLibrary');
      if (!payload) payload = await this.compressLibraryCode();
      res.write(payload, 'binary');
      res.end(null, 'binary');
      return;
    }

    if (req.url == '/__JS_FILE_HASHES__') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(this.fileHashes));
      return;
    }

    if (req.url === baseURI + '__CODE_SEARCH__' && req.method === 'POST') {
      return this.sendCodeSearch(req, res, baseURI);
    }

    if (req.url == '/livelyClassesRuntime.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(await resource(System.baseURL).join('lively.classes/build/runtime.js').read());
      return;
    }

    if (process.env.LIVELY_DESKTOP_APP === '1' && await this.tryServeStaticFile(req, res)) return;

    const hashedURL = req.url;
    const updatesHash = (hashedURL.endsWith('.js') || hashedURL.endsWith('.cjs')) &&
      (req.method == 'PUT' || !this.fileHashes[hashedURL]);
    if (updatesHash) this._skipHashUpdate = true;

    if (req.method == 'GET' &&
        req.url.endsWith('.json') &&
        req.headers['accept-encoding']?.includes('br') &&
        COMPRESSABLE_URLS.find(url => req.url.includes(url))) {
      // check if there is a brotli compressed version present and serve that instead
      req.url = req.url.replace('.json', '.br.json');
      res.setHeader('content-encoding', 'br');
    }

    const target = await handleDAVRequest(req, res, { rootDirectory: this.options.rootDirectory, baseURI });

    // Only if no error was thrown, so never for files outside the root,
    // and after a PUT has been written, not the content it replaces.
    if (updatesHash && target) {
      fs.promises.readFile(target.file, 'utf8').then(source => {
        this.fileHashes[hashedURL] = string.hashCode(source);
      }, () => { /* removed meanwhile */ });
    }
  }

  /** Answers a POSTed global code search; see searchPackages in ../code-search.js. */
  async sendCodeSearch (req, res, baseURI) {
    const answer = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let query;
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      query = JSON.parse(body);
    } catch (err) {
      return answer(400, { error: 'The code search request is not valid JSON' });
    }
    try {
      answer(200, await searchPackages({ ...query, rootDirectory: this.options.rootDirectory, baseURI }));
    } catch (err) {
      // An invalid regular expression is a SyntaxError.
      answer(err instanceof SyntaxError ? 400 : 500, { error: String(err.message) });
    }
  }

  async tryServeStaticFile (req, res) {
    if (!['GET', 'HEAD'].includes(req.method.toUpperCase())) return false;

    let pathname;
    try {
      pathname = decodeURIComponent(String(req.url || '').split('?')[0]);
    } catch (_) {
      return false;
    }
    if (!pathname || pathname.includes('\0')) return false;

    const root = path.resolve(this.options.rootDirectory);
    const rootURL = pathToFileURL(root + path.sep).href;
    const target = path.resolve(root, pathname.replace(/^[/\\]+/, ''));
    if (target === root) return false;
    try {
      new ChrootGuardStore(rootURL, null)._guard(pathToFileURL(target).href);
    } catch (err) {
      if (err.statusCode === 403) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return true;
      }
      return false;
    }

    let stat;
    try {
      stat = await fs.promises.stat(target);
    } catch (_) {
      return false;
    }
    if (!stat.isFile()) return false;

    res.writeHead(200, {
      'content-type': staticContentType(target),
      'content-length': stat.size,
      'last-modified': stat.mtime.toUTCString()
    });
    if (req.method.toUpperCase() === 'HEAD') {
      res.end();
      return true;
    }

    const readStream = fs.createReadStream(target);
    readStream.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(err.stack || String(err));
      } else {
        res.destroy(err);
      }
    });
    readStream.pipe(res);
    return true;
  }

  close () {
    this.server = null;
  }
}
