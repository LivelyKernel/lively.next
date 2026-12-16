/* global process */
import { string, promise } from 'lively.lang';
import { exec as node_exec } from 'child_process';
import * as fs from 'fs';
import { resource } from 'lively.resources';

const isNode = System.get('@system-env').node;

function writeFile (fn, content) {
  if (isNode) {
    fs.writeFileSync(fn, content);
    return Promise.resolve();
  } else {
    return lively.shell.writeFile(fn, content);
  }
}

function removeFile (fn) {
  if (isNode) {
    try { fs.unlinkSync(fn); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return Promise.resolve();
  } else {
    return lively.shell.rm(fn);
  }
}

function exec (cmdString, opts) {
  opts = Object.assign({ cwd: undefined }, opts);

  let cmd;
  if (isNode) {
    let proc; let exit; let stdout = ''; let stderr = ''; let deferred = promise.deferred();
    proc = node_exec(cmdString, { cwd: opts.cwd }, (_exit) => { exit = _exit; });
    proc.stdout.on('data', (d) => stdout += d);
    proc.stderr.on('data', (d) => stderr += d);
    let rawCmd = {
      get process () { return proc; },
      get code () { return exit; },
      get output () { return stdout + '\n' + stderr; },
      get stdout () { return stdout; },
      isRunning () { return typeof exit === 'undefined'; },
      kill (sig = 'SIGTERM') {
        const match = stdout.match(/PID=([0-9]+)/);
        if (match) {
          const pid = Number.parseInt(match[1], 10);
          try {
            process.kill(pid, sig);
          } catch (err) {
            if (err.code !== 'ESRCH') throw err;
          }
        } else if (proc && this.isRunning()) {
          proc.kill(sig);
        }
        return promise.waitFor(5000, () => !this.isRunning());
      }
    };
    cmd = deferred.promise;
    cmd.__defineGetter__('process', rawCmd.__lookupGetter__('process'));
    cmd.__defineGetter__('code', rawCmd.__lookupGetter__('code'));
    cmd.__defineGetter__('output', rawCmd.__lookupGetter__('output'));
    cmd.__defineGetter__('stdout', rawCmd.__lookupGetter__('stdout'));
    cmd.__defineGetter__('stdout', rawCmd.__lookupGetter__('stdout'));
    cmd.isRunning = rawCmd.isRunning.bind(rawCmd);
    cmd.kill = rawCmd.kill.bind(rawCmd);
    promise.waitFor(() => !cmd.isRunning()).then(() => deferred.resolve(rawCmd));
  }
  return cmd;
}

let serverCode = `
import System from "systemjs";
import http from "http";
import { obj } from "lively.lang";

global.System = System;

process.on('uncaughtException', function(err) { console.error(err); });

console.log("PID=" + process.pid);

let modules, setupSystem, livelySystem;

Promise.all([import('lively.modules'), import('lively.installer')])
  .then(([m1, m2]) => { modules = m1, setupSystem = m2.setupSystem })
  .then(() => setupSystem(new URL('../', import.meta.url).href))
  .then((sys) => {
   global.System = livelySystem = sys;  
   return new Promise((resolve, reject) =>
    http.createServer(function(req, res) {
      cors(req, res, () => {
        evalHandler("/lively-tester")(req, res, () => {
          res.writeHead(404, {'Content-Type': 'text/plain'});
          res.end('not supported: ' + req.url);
        });
      })
    }).listen(3011, resolve))
  }).then(() => console.log("lively.system running at http://localhost:3011/lively-tester"))
  .then(() => livelySystem.import("lively-system-interface"))
  .then(() => { console.log("lively-system-interface imported"); })
  .catch(err => console.error("Error starting server: " + err.stack || err));


function evalHandler(route) {
  return function postHandler(req, res, next) {
    if (route !== req.url || req.method !== "POST") return next();
    var data = '';
    req.on('data', d => data += d.toString());
    req.on('end', () => {
      Promise.resolve().then(() => {
        var System = global.System; // ensure that the proper system is referenced
        var result = eval(data);
        if (!(result instanceof Promise)) {
          console.error("unexpected eval result:" + result)
          throw new Error("unexpected eval result:" + result);
        }
        return result;
      })
      .then(evalResult => JSON.stringify(evalResult))
      .then(stringifiedEvalResult => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(stringifiedEvalResult);
      })
      .catch(err => {
        console.error("eval error: " + err);
        res.writeHead(400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({isError: true, value: String(err.stack || err)}));
      });
    });
  }

}

function cors(req, res, next) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'PUT, GET, POST, DELETE, OPTIONS, PROPFIND, REPORT, MKCOL');
  res.setHeader("Access-Control-Allow-Headers", "X-Requested-With, Depth, Cookie, Set-Cookie, Accept, Access-Control-Allow-Credentials, Origin, Content-Type, Request-Id , X-Api-Version, X-Request-Id, Authorization");
  res.setHeader("Access-Control-Expose-Headers", "Date, Etag, Set-Cookie");
  next();
}

`;

export async function startServer (path = '/lively', port = 3011, timeout = 30 * 1000/* ms */) {
  // 1. prepare server file
  let WORKSPACE_LK = (isNode ? resource(System.decanonicalize('lively.server/index.js')).parent().path() : lively.shell.WORKSPACE_LK) || '.';
  let fn = string.joinPath(WORKSPACE_LK, '.lively.next-eval-server-for-test.mjs');
  let serverCodePatched = serverCode
    .replace(/__PORT__/g, port)
    .replace(/__PATH__/g, path);
  // .replace(/__SYSTEMINTERFACE_PATH__/g, systemInterfacePath);
  await writeFile(fn, serverCodePatched);

  // 2. start server process and wait until lively-system-interface is ready
  let cmd = exec(`node --inspect --experimental-import-meta-resolve ${JSON.stringify(fn)}`, { cwd: WORKSPACE_LK });
  const origKill = cmd.kill;
  cmd.kill = async (sig = 'SIGTERM') => {
    try {
      if (cmd.isRunning()) await origKill(sig);
    } finally {
      await removeFile(fn);
    }
  };
  let start = Date.now(); let outputSeen = '';
  return new Promise(function waitForServerStart (resolve, reject) {
    if (cmd.output !== outputSeen) { // for debugging
      console.log(cmd.output.slice(outputSeen.length));
      outputSeen = cmd.output;
    }

    if (!cmd.isRunning()) {
      removeFile(fn).then(
        () => reject(new Error(`server crashed: ${cmd.output}`)),
        () => reject(new Error(`server crashed: ${cmd.output}`)));
    } else if (string.include(cmd.output, 'lively-system-interface imported')) {
      resolve({ server: cmd, serverFile: fn });
    } else if (Date.now() - start > timeout) {
      cmd.kill().then(
        () => reject(new Error('server start timout')),
        () => reject(new Error('server start timout')));
    } else setTimeout(() => waitForServerStart(resolve, reject), 10);
  });
}
