const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const resolver = require('../src/resolvers/node.cjs');

async function main () {
  const { rollup } = require('@rollup/wasm-node');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lively-polyfill-'));
  const previousDirectory = process.cwd();
  try {
    // The unified build runs in lively.freezer, outside the dependency directory.
    process.chdir(path.resolve(__dirname, '..'));
    const entry = path.join(directory, 'node_modules', '.bun', 'fixture', 'index.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, `export default {
      browser: process.browser, env: process.env.READABLE_STREAM,
      nextTick: typeof process.nextTick, buffer: Buffer.from('working').toString(),
      globalSelf: global === globalThis
    };`);
    const polyfills = resolver.supportingPlugins('browser', {}).find(plugin => plugin.name === 'polyfill-node');
    const build = await rollup({ input: entry, plugins: [polyfills] });
    try {
      const { output } = await build.generate({ format: 'iife', name: 'polyfillProbe', exports: 'default' });
      const context = { setTimeout, clearTimeout };
      context.self = context;
      vm.runInNewContext(output[0].code, context);
      assert.equal(context.polyfillProbe.browser, true);
      assert.equal(context.polyfillProbe.env, undefined);
      assert.equal(context.polyfillProbe.nextTick, 'function');
      assert.equal(context.polyfillProbe.buffer, 'working');
      assert.equal(context.polyfillProbe.globalSelf, true);
    } finally { await build.close(); }
    console.log('Browser dependencies outside the build cwd receive Node global polyfills.');

    // A project build runs Lively's legacy (non-SWC) transform after the polyfill plugin.
    // These dependencies mention `process` but declare it themselves, so the plugin adds no import.
    const { lively } = await import('../src/plugins/rollup.js');
    const { runtimeDefinition } = await import('../src/util/runtime.js');
    const writePackage = (name, source) => {
      const pkg = path.join(directory, 'node_modules', name);
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
      fs.writeFileSync(path.join(pkg, 'index.js'), source);
    };
    writePackage('local-process-esm', "const process = { env: { MODE: 'esm' } };\nexport function mode () { return process.env.MODE; }\n");
    writePackage('local-process-cjs', "const process = { env: { MODE: 'cjs' } };\nmodule.exports = { mode () { return process.env.MODE; } };\n");
    writePackage('global-process', 'export const browser = process.browser;\n');
    const projectEntry = path.join(directory, 'entry.js');
    fs.writeFileSync(projectEntry, `import { mode as esmMode } from 'local-process-esm';
      import { mode as cjsMode } from 'local-process-cjs';
      import { browser } from 'global-process';
      globalThis.result = [esmMode(), cjsMode(), browser];`);
    const projectBuild = await rollup({
      input: projectEntry,
      plugins: [lively({ resolver, asBrowserModule: true, minify: false, compress: false, includeLivelyAssets: false })]
    });
    try {
      const { output } = await projectBuild.generate({ format: 'iife' });
      const sandbox = { module: { id: 'project-bundle', exports: {} } };
      sandbox.window = sandbox;
      vm.runInNewContext(`(${runtimeDefinition})()`, sandbox);
      vm.runInNewContext(output.find(chunk => chunk.type === 'chunk').code, sandbox);
      assert.deepEqual(Array.from(sandbox.result), ['esm', 'cjs', true]);
    } finally {
      await projectBuild.close();
      resolver.finish();
    }
    // Verify scope-capture recorder keys and metadata on Windows backslash paths on every host.
    const { default: LivelyRollup } = await import('../src/bundler.js');
    const windowsModuleId = String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\lively-polyfill-fixture\node_modules\local-process-esm\index.js`;
    const windowsSource = "const process = { env: { MODE: 'esm' } };\nexport function mode () { return process.env.MODE; }\n";
    const windowsResolver = {
      setStatus () {},
      detectFormatFromSource () {},
      resolveModuleId: id => id,
      resolvePackage: () => ({ name: 'local-process-esm', version: '1.0.0' }),
      pathInPackageFor: () => String.raw`.\index.js`,
      dontTransform: (_, globals) => globals,
      load: async () => windowsSource,
      ensureFileFormat: id => id,
      finish () {}
    };
    const windowsBundler = new LivelyRollup({
      resolver: windowsResolver, asBrowserModule: true, minify: false, compress: false, includeLivelyAssets: false
    });
    const repoRoot = path.resolve(__dirname, '..', '..');
    assert.equal(
      windowsBundler.normalizedId(`${repoRoot}\\lively.morphic\\lively-world.js`),
      'lively.morphic/lively-world.js'
    );
    assert.equal(
      windowsBundler.normalizedId(windowsModuleId),
      'C:/Users/RUNNER~1/AppData/Local/Temp/lively-polyfill-fixture/node_modules/local-process-esm/index.js'
    );
    const transformedWindows = await windowsBundler.transform(windowsSource, windowsModuleId);
    const transformedCode = typeof transformedWindows === 'string' ? transformedWindows : transformedWindows.code;
    const windowsSandbox = { module: { id: 'windows-fixture', exports: {} } };
    windowsSandbox.window = windowsSandbox;
    windowsSandbox.__contextModule__ = windowsSandbox.module;
    vm.runInNewContext(`(${runtimeDefinition})()`, windowsSandbox);
    const [winMode, winPath] = vm.runInNewContext(
      transformedCode.replace(/export\s*\{[^}]*\};?/g, '') + '\n[mode(), __moduleMeta__.pathInPackage()];',
      windowsSandbox
    );
    assert.equal(winMode, 'esm');
    assert.equal(winPath, String.raw`.\index.js`);

    const sourceMapBundler = new LivelyRollup({
      resolver: windowsResolver, asBrowserModule: true, sourceMap: true, minify: false, compress: false, includeLivelyAssets: false
    });
    sourceMapBundler.moduleSources[windowsModuleId] = windowsSource;
    const sourceMapTransformed = await sourceMapBundler.transform(windowsSource, windowsModuleId);
    assert.ok(sourceMapTransformed.code.includes(JSON.stringify(windowsBundler.normalizedId(windowsModuleId))));

    const resurrectionBundler = new LivelyRollup({
      resolver: windowsResolver, asBrowserModule: true, useSwc: true, isResurrectionBuild: true
    });
    const swcOptions = resurrectionBundler.getSwcTransformOptions(windowsModuleId, windowsSource, { instrumentClasses: false });
    assert.equal(swcOptions.moduleId, windowsBundler.normalizedId(windowsModuleId));
    assert.equal(swcOptions.declarationWrapper, `__varRecorder__[${JSON.stringify(swcOptions.moduleId + '__define__')}]`);
    console.log('Legacy Lively transforms bundle dependencies that declare their own Node globals.');
  } finally {
    process.chdir(previousDirectory);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
