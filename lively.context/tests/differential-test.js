/* global System, process, describe, before, it */
import { expect } from 'mocha-es6';
import { plan, load, unload, runSuite, matches, sameResult, installDebugger, uninstallDebugger } from './differential/harness.js';
import { known, runsPast, windowPerStop } from './differential/known.js';

// Each scenario of the fixtures in tests/differential/ runs natively and debugged, once per debugger action; the
// outcomes must be the same unless differential/known.js lists the case. A child process runs the cases, so that a
// debugger action that never returns fails its case and the remaining cases still run. The cases run in Node only: the
// browser compiles modules without interception with SWC, whose class fields, block functions and exports differ from
// Babel's, and a hanging action would block the test world.
// LIVELY_DIFF_ONLY=<regexp> runs the cases whose key ('<suite>/<scenario> <action>') matches, LIVELY_DIFF_REPORT=<file>
// writes every outcome as JSON, LIVELY_DIFF_IN_PROCESS=1 runs the cases without a child process.
const env = System.get('@system-env').node ? process.env : {};
const only = env.LIVELY_DIFF_ONLY ? new RegExp(env.LIVELY_DIFF_ONLY) : null;
const HANG = 30000, BOOT = 180000;

/** Runs the cases in this process; `after` skips the cases up to and including that key. */
async function runCases (report, after) {
  let skipping = !!after;
  const starting = key => {
    if (key === after) skipping = false;
    else if (!skipping && (env.LIVELY_DIFF_WORKER || env.LIVELY_DIFF_VERBOSE)) console.log('LIVELY_DIFF_START ' + key);
    return !skipping && key !== after;
  };
  installDebugger();
  try {
    const loaded = await load();
    for (const step of plan) await runSuite(loaded, step, { report, starting, only });
  } finally { uninstallDebugger(); await unload(); }
}

/** Runs the cases in child processes, one after another, continuing after a case that makes no progress. */
async function runCasesInChild () {
  const { spawn } = System._nodeRequire('child_process'), path = System._nodeRequire('path');
  const testFile = new URL(System.decanonicalize('lively.context/tests/differential-test.js')).pathname;
  const packageDir = path.dirname(path.dirname(testFile)), results = {}, output = [];
  for (let after, restarts = 0; restarts < 10; restarts++) {
    const hung = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1], path.relative(packageDir, testFile)], {
        cwd: packageDir, env: { ...process.env, LIVELY_DIFF_WORKER: '1', LIVELY_DIFF_AFTER: after || '' }
      });
      let current, timer, buffered = '';
      const watch = limit => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          if (current) resolve(current); else reject(new Error('the differential child process makes no progress outside a case:\n' + output.slice(-40).join('\n')));
        }, limit);
      };
      child.stdout.on('data', data => {
        const lines = (buffered + data).split('\n');
        buffered = lines.pop();
        for (const line of lines) {
          if (line.startsWith('LIVELY_DIFF_START ')) { current = line.slice(18); watch(HANG); } else if (line.startsWith('LIVELY_DIFF ')) {
            const report = JSON.parse(line.slice(12));
            results[report.key] = report;
            current = undefined;
          } else output.push(line);
        }
      });
      child.stderr.on('data', data => output.push(String(data)));
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (signal) return;
        if (code) reject(new Error(`the differential child process exited with ${code}:\n` + output.slice(-40).join('\n')));
        else resolve(undefined);
      });
      watch(BOOT);
    });
    if (!hung) return results;
    results[hung] = { key: hung, hung: true };
    after = hung;
  }
  throw new Error('the differential child process hung ten times');
}

/** Whether a key of differential/known.js covers the case `key` ('<suite>/<scenario> <action>'). */
function covers (pattern, key) {
  const [scope, ...actions] = pattern.split(' '), [suiteAndScenario, action] = key.split(' ');
  const [suites, scenarios] = scope.split('/'), [suite, name] = suiteAndScenario.split('/');
  return scenarios.split(',').includes(name) &&
    (actions.includes('*') || actions.includes(action) || actions.includes('stops') && !['noStop', 'save', 'openFails'].includes(action)) &&
    suites.split(',').some(glob => new RegExp('^' + glob.replace(/[@.]/g, '\\$&').replace(/\*/g, '.*') + '$').test(suite));
}
const reasonFor = key => known[Object.keys(known).find(pattern => covers(pattern, key))];

const clip = text => text.length > 400 ? text.slice(0, 400) + '…' : text;
const promise = thenable => thenable ? ', returns a promise' : '';
const nativeSummary = ({ result, hits, thenable }) => clip(result) + ` (stops ${hits}${promise(thenable)})`;
const debuggedSummary = ({ result, stops, windows, thenable, warnings }) => clip(result) + ` (stops ${stops}, windows ${windows}${promise(thenable)})` +
  (warnings.length ? '\n  warnings ' + clip(warnings.join(' | ')) : '');

(System.get('@system-env').node ? describe : describe.skip)('native and debugged runs of the same code', function () {
  this.timeout(900000);
  const results = {};
  if (env.LIVELY_DIFF_WORKER) {
    it('runs the cases', () => runCases(report => console.log('LIVELY_DIFF ' + JSON.stringify(report)), env.LIVELY_DIFF_AFTER));
    return;
  }
  before(async () => {
    if (!env.LIVELY_DIFF_IN_PROCESS) Object.assign(results, await runCasesInChild());
    else await runCases(report => { results[report.key] = report; });
    if (env.LIVELY_DIFF_REPORT) System._nodeRequire('fs').writeFileSync(env.LIVELY_DIFF_REPORT, JSON.stringify(results, null, 1));
  });

  for (const { suite, action } of plan) {
    it(`${suite} [${action}]`, () => {
      const problems = [];
      for (const report of Object.values(results)) {
        if (!report.key.startsWith(suite + '/') || !report.key.endsWith(' ' + action)) continue;
        // A case that makes no progress fails also where known.js lists it, and so does a case that runs past its stops
        // (see runsPast) with another result or other effects than the native run, and one that opens other than one
        // debugger window per stop of the native run (see windowPerStop).
        const same = !report.hung && matches(action, report), reason = reasonFor(report.key);
        if (report.hung || !same && !reason || runsPast.includes(reason) && !sameResult(action, report) ||
            windowPerStop.includes(reason) && report.debugged.windows !== report.native.hits) {
          problems.push(report.hung ? `${report.key} makes no progress for ${HANG / 1000} s`
            : `${report.key}\n  native   ${nativeSummary(report.native)}\n  debugged ${debuggedSummary(report.debugged)}`);
        }
        if (same && reason) problems.push(`${report.key} matches native: remove it from the known deviations (${reason})`);
      }
      expect(problems.length, `${problems.length} differences:\n` + problems.join('\n')).equals(0);
    });
  }

  it('lists known deviations only for cases that exist', function () {
    if (only) this.skip();
    const unused = Object.keys(known).flatMap(pattern => {
      const [suites, scenarios] = pattern.split(' ')[0].split('/'), rest = pattern.slice(pattern.indexOf(' '));
      return scenarios.split(',').map(name => suites + '/' + name + rest).filter(entry => !Object.keys(results).some(key => covers(entry, key)));
    });
    expect(unused, 'known deviations that cover no case').deep.equals([]);
  });
});
