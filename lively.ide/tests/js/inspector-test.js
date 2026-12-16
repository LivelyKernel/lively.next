/* global describe, it, afterEach */
import { expect } from 'mocha-es6';
import * as morphic from 'lively.morphic';

describe('inspect helper', function () {
  this.timeout(30000);
  const windows = [];
  afterEach(() => {
    while (windows.length) windows.pop()?.remove();
  });

  it('opens an inspector on repeated calls through the live module binding and world command', async () => {
    const firstTarget = morphic.morph({ name: 'inspect-target-first' });
    const secondTarget = morphic.morph({ name: 'inspect-target-second' });
    const thirdTarget = morphic.morph({ name: 'inspect-target-third' });

    const first = await morphic.inspect(firstTarget);
    windows.push(first.getWindow());
    expect(first.targetObject).equals(firstTarget);
    expect(first.getWindow().title).equals('Inspector for inspect-target-first');

    const second = await morphic.inspect(secondTarget);
    windows.push(second.getWindow());
    expect(second.targetObject).equals(secondTarget);
    expect(second.getWindow().title).equals('Inspector for inspect-target-second');

    const third = await $world.execCommand('open object inspector', { target: thirdTarget });
    windows.push(third.getWindow());
    expect(third.targetObject).equals(thirdTarget);
    expect(third.getWindow().title).equals('Inspector for inspect-target-third');
  });

  it('opens an inspector for an unnamed or null target without throwing on window title', async () => {
    const unnamed = { value: 42 };
    const i1 = await morphic.inspect(unnamed);
    windows.push(i1.getWindow());
    expect(i1.targetObject).equals(unnamed);
    expect(i1.getWindow().title).equals('Inspector');

    const i2 = await morphic.inspect(null);
    windows.push(i2.getWindow());
    expect(i2.targetObject).equals(null);
    expect(i2.getWindow().title).equals('Inspector');
  });
});
