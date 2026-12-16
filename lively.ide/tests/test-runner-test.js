/* global describe, it */
import { expect } from 'mocha-es6';
import TestRunner from '../test-runner.js';

function createStubRunner (loadedTests, runTestFileImpl) {
  const runner = new TestRunner();
  runner.state = {
    grep: null,
    loadedTests,
    collapsedSuites: {}
  };
  runner.update = () => Promise.resolve();
  runner.scrollIntoView = async () => {};
  runner.runTestFile = runTestFileImpl;
  return runner;
}

describe('TestRunner.runSuite / runTest', () => {
  it('honors explicit file when another loaded file shares the same fullTitle', async () => {
    const calls = [];
    const runner = createStubRunner([
      {
        file: 'file:///pkg/a-test.js',
        tests: [
          { fullTitle: 'utils works', type: 'test', state: 'succeeded' },
          { fullTitle: 'utils other', type: 'test', state: 'succeeded' }
        ]
      },
      {
        file: 'file:///pkg/b-test.js',
        tests: [
          { fullTitle: 'utils existing', type: 'test', state: 'succeeded' }
        ]
      }
    ], async (file, grep) => {
      calls.push({ file, grep });
      const rec = {
        file,
        tests: [
          { fullTitle: 'utils existing', type: 'test', state: grep.test('utils existing') ? 'succeeded' : undefined },
          { fullTitle: 'utils works', type: 'test', state: grep.test('utils works') ? 'succeeded' : undefined }
        ]
      };
      const idx = runner.state.loadedTests.findIndex(ea => ea.file === file);
      if (idx >= 0) runner.state.loadedTests[idx] = rec;
      else runner.state.loadedTests.push(rec);
      return rec;
    });

    await runner.runTest('utils works', 'file:///pkg/b-test.js');
    expect(calls).to.have.length(1);
    expect(calls[0].file).equals('file:///pkg/b-test.js');

    const aRec = runner.state.loadedTests.find(ea => ea.file === 'file:///pkg/a-test.js');
    const bRec = runner.state.loadedTests.find(ea => ea.file === 'file:///pkg/b-test.js');
    expect(aRec.tests.map(t => t.state)).deep.equals(['succeeded', 'succeeded']);
    expect(bRec.tests).deep.equals([
      { fullTitle: 'utils existing', type: 'test', state: 'succeeded' },
      { fullTitle: 'utils works', type: 'test', state: 'succeeded' }
    ]);
  });

  it('preserves prior test states when running a newly added test in an already-loaded file', async () => {
    const runner = createStubRunner([
      {
        file: 'file:///pkg/b-test.js',
        tests: [
          { fullTitle: 'utils existing', type: 'test', state: 'succeeded' },
          { fullTitle: 'utils failing', type: 'test', state: 'failed' }
        ]
      }
    ], async (file, grep) => {
      const rec = {
        file,
        tests: [
          { fullTitle: 'utils existing', type: 'test', state: grep.test('utils existing') ? 'succeeded' : undefined },
          { fullTitle: 'utils failing', type: 'test', state: grep.test('utils failing') ? 'succeeded' : undefined },
          { fullTitle: 'utils brand new', type: 'test', state: grep.test('utils brand new') ? 'succeeded' : undefined }
        ]
      };
      const idx = runner.state.loadedTests.findIndex(ea => ea.file === file);
      runner.state.loadedTests[idx] = rec;
      return rec;
    });

    await runner.runTest('utils brand new', 'file:///pkg/b-test.js');
    const bRec = runner.state.loadedTests.find(ea => ea.file === 'file:///pkg/b-test.js');
    expect(bRec.tests).deep.equals([
      { fullTitle: 'utils existing', type: 'test', state: 'succeeded' },
      { fullTitle: 'utils failing', type: 'test', state: 'failed' },
      { fullTitle: 'utils brand new', type: 'test', state: 'succeeded' }
    ]);
  });

  it('escapes regex metacharacters and matches exact tests vs suite prefixes', async () => {
    const calls = [];
    const runner = createStubRunner([], async (file, grep) => {
      calls.push({ file, grep });
      const rec = { file, tests: [] };
      runner.state.loadedTests.push(rec);
      return rec;
    });

    await runner.runTest('suite (a+b) [c]*? $1 ^x.y$', 'file:///pkg/meta-test.js');
    expect(calls[0].grep.test('suite (a+b) [c]*? $1 ^x.y$')).equals(true);
    expect(calls[0].grep.test('suite (a+b) [c]*? $1 ^xZy$')).equals(false);
    expect(calls[0].grep.test('suite (a+b) [c]*? $1 ^x.y$ extra')).equals(false);

    await runner.runSuite('outer inner (v2)', 'file:///pkg/nested-test.js');
    expect(calls[1].grep.test('outer inner (v2) test 1')).equals(true);
    expect(calls[1].grep.test('outer inner (v2)')).equals(true);
    expect(calls[1].grep.test('outer inner (v2)2 test 1')).equals(false);
  });

  it('falls back to matching loadedTests by fullTitle when file is omitted', async () => {
    const calls = [];
    const runner = createStubRunner([
      {
        file: 'file:///pkg/only-test.js',
        tests: [
          { fullTitle: 'suite one', type: 'test', state: 'succeeded' },
          { fullTitle: 'suite two', type: 'test', state: 'succeeded' }
        ]
      }
    ], async (file, grep) => {
      calls.push({ file, grep });
      const rec = {
        file,
        tests: [
          { fullTitle: 'suite one', type: 'test', state: grep.test('suite one') ? 'failed' : undefined },
          { fullTitle: 'suite two', type: 'test', state: grep.test('suite two') ? 'failed' : undefined }
        ]
      };
      runner.state.loadedTests[0] = rec;
      return rec;
    });

    await runner.runTest('suite one');
    expect(calls[0].file).equals('file:///pkg/only-test.js');
    expect(runner.state.loadedTests[0].tests).deep.equals([
      { fullTitle: 'suite one', type: 'test', state: 'failed' },
      { fullTitle: 'suite two', type: 'test', state: 'succeeded' }
    ]);
  });
});
