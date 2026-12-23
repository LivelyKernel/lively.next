/* global window, global, self, document, process, WorkerGlobalScope, nw */

// Side-effect bootstrap imported first by lively.modules so that SystemJS 6
// has `@system-env` registered before any transitive ESM imports (such as
// lively.ast/lib/stringify.js) evaluate their top-level code.

function getGlobal () {
  if (typeof window !== 'undefined') return window;
  if (typeof global !== 'undefined') return global;
  if (typeof self !== 'undefined') return self;
  return globalThis;
}

function detectEnv () {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined';
  const isWorker = typeof WorkerGlobalScope !== 'undefined';
  const isNw = hasWindow && (
    (typeof nw !== 'undefined' && nw && typeof nw.require === 'function') ||
    (typeof globalThis !== 'undefined' && globalThis.nw && typeof globalThis.nw.require === 'function')
  );
  const isElectron = typeof process !== 'undefined' && !!(process.versions && process.versions.electron);
  const isNode = !hasWindow && !isWorker && typeof process !== 'undefined' && !!(process.versions && process.versions.node);
  return {
    browser: hasWindow || isWorker,
    worker: isWorker,
    nw: isNw,
    electron: isElectron,
    node: isNode,
    nodeRequire: isNode,
    nodeBuiltins: isNode,
    production: false,
    dev: true
  };
}

export function createSystemNodeRequire () {
  // Mirror SystemJS 0.21's `System._nodeRequire` (which captured CJS `require`
  // inside systemjs's realpath directory, including Bun's `.bun/node_modules`
  // hoist layer alongside root `node_modules`).
  try {
    const mod = typeof process !== 'undefined' && process.getBuiltinModule?.('module');
    const fs = typeof process !== 'undefined' && process.getBuiltinModule?.('fs');
    if (mod?.createRequire) {
      const localReq = mod.createRequire(import.meta.url);
      try {
        const systemjsPath = localReq.resolve('systemjs');
        return mod.createRequire(fs?.realpathSync ? fs.realpathSync(systemjsPath) : systemjsPath);
      } catch (_) {}
      return localReq;
    }
  } catch (_) {}
  if (typeof require === 'function') return require;
  return undefined;
}

export function ensureSystemEnv (rawSystem) {
  if (!rawSystem) return;
  const S = (rawSystem.System && typeof rawSystem.System.import === 'function')
    ? rawSystem.System
    : rawSystem;
  if (typeof S.get !== 'function' || typeof S.set !== 'function') return;

  const env = detectEnv();
  if (!S.global) S.global = getGlobal();

  if (env.node && !S._nodeRequire) {
    const nodeReq = createSystemNodeRequire();
    if (nodeReq) S._nodeRequire = nodeReq;
  }

  if (!S.newModule) {
    S.newModule = function (exports) {
      const ns = Object.assign(Object.create(null), exports);
      if (typeof Symbol !== 'undefined' && Symbol.toStringTag) {
        Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
      }
      return ns;
    };
  }

  if (S.get('@system-env')) return;

  const ns = S.newModule(env);
  const origWarn = console.warn;
  console.warn = function (first, ...rest) {
    const msg = first && (first.message || String(first));
    if (typeof msg === 'string' && msg.includes('SystemJS Error#W3')) return;
    return origWarn.call(this, first, ...rest);
  };
  try {
    S.set('@system-env', ns);
  } finally {
    console.warn = origWarn;
  }
}

const G = getGlobal();
if (G.System) {
  if (G.System.System && typeof G.System.System.import === 'function') {
    G.System = G.System.System;
  }
  G.SystemJS = G.System;
  ensureSystemEnv(G.System);
}
