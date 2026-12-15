/* global System,location */
import { obj } from 'lively.lang';

class EvalStrategy {
  async runEval (source, options) {
    return Promise.reject(`runEval(source, options) not yet implemented for ${this.constructor.name}`);
  }

  async keysOfObject (prefix, options) {
    return Promise.reject(`keysOfObject(prefix, options) not yet implemented for ${this.constructor.name}`);
  }
}

class SimpleEvalStrategy extends EvalStrategy {
  async runEval (source, options) {
    return Promise.resolve().then(() => {
      try {
        return Promise.resolve({ value: eval(source) });
      } catch (err) {
        return { isError: true, value: err };
      }
    });
  }

  async keysOfObject (prefix, options) {
    // for dynamic object completions
    let result = await lively.vm.completions.getCompletions(
      code => this.runEval(code, options), prefix);
    return { completions: result.completions, prefix: result.startLetters };
  }
}

class LivelyVmEvalStrategy extends EvalStrategy {
  normalizeOptions (options) {
    if (!options.targetModule) { throw new Error('runEval called but options.targetModule not specified!'); }

    return Object.assign({
      sourceURL: options.targetModule + '_doit_' + Date.now()
    }, options);
  }

  async runEval (source, options) {
    options = this.normalizeOptions(options);
    let System = options.System || lively.modules.System;
    System.config({ meta: { [options.targetModule]: { format: 'esm' } } });
    return lively.vm.runEval(source, options);
  }

  async keysOfObject (prefix, options) {
    // for dynamic object completions
    let result = await lively.vm.completions.getCompletions(
      code => lively.vm.runEval(code, options), prefix);
    return { completions: result.completions, prefix: result.startLetters };
  }
}

export class RemoteEvalStrategy extends LivelyVmEvalStrategy {
  sourceForRemote (action, arg, options) {
    const contextFetch = obj.isString(options.context) ? options.context : false;
    options = obj.dissoc(options, ['systemInterface', 'System', 'context', 'classTransform']);
    return `
(async function() {
  var arg = ${JSON.stringify(arg)},
      options = ${JSON.stringify(options)};
  const { runEval, completions } = await System.import("lively.vm");
  const { classToFunctionTransform } = await System.import("lively.classes");
  var hasSystem = typeof System !== "undefined"
  options.context = ${contextFetch};
  options.classTransform = classToFunctionTransform;
  if (!options.context) {
    options.context = hasSystem
      ? System.global
      : typeof window !== "undefined"
          ? window
          : typeof global !== "undefined"
              ? global
              : typeof self !== "undefined" ? self : this;
  }
  async function evalFunction(source, options) {
    if (hasSystem) {
      var conf = {meta: {}}; conf.meta[options.targetModule] = {format: "esm"};
      System.config(conf);
    } else {
      options = Object.assign({topLevelVarRecorderName: "GLOBAL"}, options);
      delete options.targetModule;
    }
    let res = await runEval(source, options);
    try {
       JSON.stringify(res.value);
    } catch(e) {
       res.value = String(res.value);
    }
    return res;
  }
  function keysOfObjectFunction(prefix, options) {
    return completions.getCompletions(code => evalFunction(code, options), prefix)
      .then(result => ({isEvalResult: true, completions: result.completions, prefix: result.startLetters}));
  }
  return ${action === 'eval' ? 'evalFunction' : 'keysOfObjectFunction'}(arg, options)
    .catch(err => ({isEvalResult: true, isError: true, value: String(err.stack || err)}));
})();
`;
  }

  async runEval (source, options) {
    return this.remoteEval(this.sourceForRemote('eval', source, options), options);
  }

  async keysOfObject (prefix, options) {
    return this.remoteEval(this.sourceForRemote('keysOfObject', prefix, options), options);
  }

  async remoteEval (source, options) {
    try {
      var result = await this.basicRemoteEval(source, options);
      return typeof result === 'string' ? JSON.parse(result) : result;
    } catch (e) {
      return { isError: true, value: `Remote eval failed: ${result || e}` };
    }
  }

  async basicRemoteEval (source, options) {
    throw new Error('Not yet implemented');
  }
}

class HttpEvalStrategy extends RemoteEvalStrategy {
  static get defaultURL () { return 'http://localhost:3000/lively'; }

  constructor (url) {
    super();
    this.url = url || this.constructor.defaultURL;
  }

  normalizeOptions (options) {
    options = super.normalizeOptions(options);
    return Object.assign(
      { serverEvalURL: this.url },
      options,
      { context: null });
  }

  async basicRemoteEval (source, options) {
    options = this.normalizeOptions(options);
    if (globalThis.livelyNative?.isLocal(options.serverEvalURL, 'eval')) return livelyNative.evaluate(source);
    const { resource } = await System.import('lively.resources');
    const url = options.serverEvalURL;
    let res = resource(url, { headers: { 'content-type': 'text/plain' } });

    const env = System.get('@system-env');
    if (!env.node && !globalThis.livelyNative) {
      const loc = env.worker ? window.location : document.location;
      const [domain] = url.match(/[^:]+:\/\/[^\/]+/) || [url];
      if (loc.origin !== domain) {
        res = res.makeProxied(loc.origin);
      }
    }

    const answer = await res.post(source);
    return typeof answer === 'string' ? answer : JSON.stringify(answer);
  }
}

class L2LEvalStrategy extends RemoteEvalStrategy {
  constructor (l2lClient, targetId) {
    super();
    this.l2lClient = l2lClient;
    this.targetId = targetId;
  }

  async basicRemoteEval (source, options) {
    let { l2lClient, targetId } = this;
    let { data: evalResult } = await l2lClient.sendToAndWait(targetId, 'remote-eval', { source }, {
      ackTimeout: options.ackTimeout || 3500
    });
    if (evalResult && evalResult.value && evalResult.value.isEvalResult) { evalResult = evalResult.value; }
    return evalResult;
  }
}

export {
  EvalStrategy,
  SimpleEvalStrategy,
  LivelyVmEvalStrategy,
  HttpEvalStrategy,
  L2LEvalStrategy
};
