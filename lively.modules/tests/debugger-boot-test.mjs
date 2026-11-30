import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const require = createRequire(import.meta.url);
globalThis.System = require('systemjs');
assert.equal(globalThis[Symbol.for('lively-debugger-state')], undefined, 'cold process must start without the context runtime');
await import('../index.js');
assert.equal(globalThis[Symbol.for('lively-debugger-state')], undefined,
  'booting lively.modules without debugger-bearing modules must not evaluate lively.context');
assert.equal(typeof globalThis.__createClosure, 'undefined', 'ordinary boot must not install context globals');
console.log('module boot: no context evaluation or debugger globals');

// With debugger interception, every function of a module whose source has a debugger statement runs
// compiled for debugging. The package sources, other than tests, examples and docs, have none.
const root = fileURLToPath(new URL('../../', import.meta.url));
const {parser, traverse} = require('@babel/standalone').packages;
const sources = execFileSync('git', ['ls-files', '-z', '--', 'lively.*', 'lively-system-interface'], {cwd: root, encoding: 'utf8'})
  .split('\0').filter(file => /\.[cm]?js$/.test(file) && !/(^|\/)(tests?|examples?|docs?|node_modules)\//.test(file));
const statements = [];
for (const file of sources) {
  const source = readFileSync(root + file, 'utf8');
  if (!/\bdebugger\b/.test(source)) continue;
  const ast = parser.parse(source, {sourceType: 'unambiguous', allowReturnOutsideFunction: true, plugins: ['jsx']});
  (traverse.default || traverse)(ast, {DebuggerStatement (path) { statements.push(`${file}:${path.node.loc.start.line}`); }});
}
assert.ok(sources.length > 100, 'the package sources are listed');
assert.deepEqual(statements, [], 'package sources contain no debugger statements');
console.log(`package sources: no debugger statements in ${sources.length} files`);
