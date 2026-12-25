/* global System */
import { resource } from 'lively.resources';
import { parse as parseUrl } from 'url';
import { readBody } from '../util.js';

export default class WorldLoadingPlugin {
  constructor (config) {}

  setOptions ({ route } = {}) {}

  get pluginId () { return 'world-loading'; }

  toString () { return `<${this.pluginId}>`; }

  get before () { return ['jsdav']; }

  setup (livelyServer) {}

  async close () {}

  async _serveLoadingScreenRoute (prefix, url, req, res, next) {
    const parsedUrl = parseUrl(url, true);
    const match = parsedUrl.pathname.match(new RegExp(`^/${prefix}/?(.*)`));
    if (!match) return next();
    const [, sub] = match;
    req.url = sub === 'load'
      ? url.replace(`/${prefix}/load`, '/lively.freezer/loading-screen/index.html')
      : url.replace(`/${prefix}`, '/lively.freezer/loading-screen');

    if (req.url.endsWith('/lively.freezer/loading-screen/index.html')) {
      const s = await resource(System.baseURL).join('lively.freezer/loading-screen/index.html').read();
      res.writeHead(200);
      res.end(req.method.toUpperCase() === 'HEAD' ? undefined : s);
      return;
    }
    next();
  }
  async handleRequest (req, res, next) {
    let [url, query] = req.url.split('?');
    query = query ? '?' + query : '';
    const method = req.method.toUpperCase();

    if ((url === '/' || url === '/index.html') && method === 'GET') {
      res.writeHead(301, { location: '/worlds/' + query });
      res.end();
      return;
    }

    if (url === '/report-world-load' && method === 'POST') {
      const { message } = await readBody(req);
      const ip = req.headers['x-forwarded-for'] ||
        req.connection.remoteAddress ||
        req.socket.remoteAddress ||
        req.connection.socket.remoteAddress;
      console.log(`[report-world-load] ${message} ${ip}`);
      res.end();
      return;
    }

    if (url.startsWith('/worlds') || url.startsWith('/projects')) {
      if (url.endsWith('worlds/__JS_FILE_HASHES__') || url.endsWith('projects/__JS_FILE_HASHES__')) {
        req.url = '/__JS_FILE_HASHES__';
        return next();
      }
      if (['/worlds', '/worlds/', '/projects', '/projects/'].includes(url) && method === 'GET') {
        res.writeHead(301, { location: '/dashboard/' });
        res.end();
        return;
      }
      const prefix = url.startsWith('/projects') ? 'projects' : 'worlds';
      return this._serveLoadingScreenRoute(prefix, url, req, res, next);
    }

    if (url.startsWith('/dashboard')) {
      if (url === '/dashboard' && method === 'GET') {
        res.writeHead(301, { location: '/dashboard/' });
        res.end();
        return;
      }
      const parsedUrl = parseUrl(url, true);
      const [, sub] = parsedUrl.pathname.match(/^\/dashboard\/?(.*)/);
      req.url = url.replace('/dashboard', '/lively.freezer/landing-page');
      if (!sub) {
        req.url += '/index.html';
        const s = await resource(System.baseURL).join('lively.freezer/landing-page/index.html').read();
        res.writeHead(200);
        res.end(s);
        return;
      }
      return next();
    }

    next();
  }
}
