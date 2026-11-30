// Runs the Puppeteer browser step of install.sh in a fixture checkout and checks that
// a missing or failing browser installation warns in a local installation and stops
// a CI installation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const installer = fs.readFileSync(new URL('../../install.sh', import.meta.url), 'utf8');
assert.match(installer, /PUPPETEER_SKIP_DOWNLOAD=true "\$BUN_PATH" install --frozen-lockfile/,
  'the package installation leaves the browser download to the browser step');
const browserStep = installer.split('section "Installing Puppeteer browser"')[1]?.split('\nsection ')[0];
assert.ok(browserStep, 'install.sh has a Puppeteer browser step');

const require = createRequire(new URL('../../lively.headless/package.json', import.meta.url));
const puppeteerDirectory = path.dirname(require.resolve('puppeteer/install.mjs'));
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'lively puppeteer install-'));
const dependency = path.join(fixture, 'lively.headless', 'node_modules', 'puppeteer');
const executable = path.join(fixture, 'test chrome');

/** Run the browser step, in CI when `ci` is set; returns its exit status and output. */
function runBrowserStep ({ ci = false } = {}) {
  const { CI, ...env } = process.env;
  const result = spawnSync('bash', ['-c', `step() { echo "$1"; }\nwarn() { echo "[!] $1"; }\nerror() { echo "[ERROR] $1"; }\n${browserStep}`], {
    cwd: fixture,
    encoding: 'utf8',
    input: '',
    timeout: 20000,
    env: {
      ...env,
      ...(ci && { CI: 'true' }),
      PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
      lv_next_dir: fixture,
      PUPPETEER_SKIP_DOWNLOAD: 'true',
      PUPPETEER_EXECUTABLE_PATH: executable
    }
  });
  assert.equal(result.error, undefined);
  return { status: result.status, output: result.stdout + result.stderr };
}

/** Run the browser step in a local and a CI installation, expecting `ready` or a failure. */
function checkBrowserStep (ready, label) {
  const local = runBrowserStep(), ci = runBrowserStep({ ci: true });
  assert.equal(local.status, 0, label + ' never stops a local installation\n' + local.output);
  if (ready) {
    assert.match(local.output, /Chrome for headless tests is ready/, label);
    assert.equal(ci.status, 0, label + ' lets a CI installation continue\n' + ci.output);
    return;
  }
  assert.match(local.output, /\[!\] Chrome for headless tests is unavailable/, label + ' warns in a local installation');
  assert.equal(ci.status, 1, label + ' stops a CI installation\n' + ci.output);
  assert.match(ci.output, /\[ERROR\] Chrome for headless tests could not be installed/, label + ' reports the failure in CI');
}

try {
  fs.mkdirSync(path.dirname(dependency), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'lively.headless', 'package.json'), '{}');
  fs.symlinkSync(puppeteerDirectory, dependency, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(executable, '');
  checkBrowserStep(true, 'an installed browser');

  fs.rmSync(executable);
  checkBrowserStep(false, 'a missing browser');

  fs.rmSync(dependency);
  checkBrowserStep(false, 'a missing Puppeteer');

  fs.mkdirSync(dependency);
  fs.writeFileSync(path.join(dependency, 'package.json'), JSON.stringify({ name: 'puppeteer', main: 'index.cjs' }));
  fs.writeFileSync(path.join(dependency, 'install.mjs'), 'throw new Error("download failed");');
  checkBrowserStep(false, 'a failed download');
  console.log('Puppeteer browser installation checks passed.');
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
