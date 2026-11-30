/* global it, describe, beforeEach, afterEach */
import { expect } from 'mocha-es6';
import { module } from 'lively.modules';
import { promise } from 'lively.lang';
import { serializeMorph } from 'lively.morphic/serialization.js';
import ShellEditorPlugin from 'lively.ide/shell/editor-plugin.js';
import Workspace from 'lively.ide/shell/workspace.js';

describe('shell editor plugin', () => {
  // Each test replaces the server lookup of the default directory and clears the plugin's cached one.
  const shellInterface = module('lively.ide/shell/shell-interface.js');
  const plugin = module('lively.ide/shell/editor-plugin.js');
  let original, requests;

  beforeEach(() => {
    const { defaultDir, defaultDirRequest } = plugin.recorder;
    original = { defaultDirectory: shellInterface.recorder.defaultDirectory, defaultDir, defaultDirRequest };
    requests = 0;
    plugin.recorder.defaultDir = plugin.recorder.defaultDirRequest = undefined;
    shellInterface.define('defaultDirectory', async () => { requests++; return '/server/default'; });
  });

  afterEach(() => {
    shellInterface.define('defaultDirectory', original.defaultDirectory);
    Object.assign(plugin.recorder, { defaultDir: original.defaultDir, defaultDirRequest: original.defaultDirRequest });
  });

  it('requests the default directory of the server when the directory chooser opens', async () => {
    let offered, preselect;
    const shell = new ShellEditorPlugin();
    shell.textMorph = {
      getWindow: () => null,
      world: () => ({
        async editListPrompt (label, dirs, options) {
          offered = dirs;
          preselect = options.preselect;
          return { status: 'canceled', list: dirs, selections: [] };
        }
      })
    };
    expect(requests, 'constructing the plugin does not request it').equals(0);
    await shell.changeCwdInteractively();
    expect(requests).equals(1);
    expect([offered[0], preselect]).deep.equals(['/server/default', 0]);
  });

  it('names and saves a shell workspace with the default directory it requests when it opens', async () => {
    const workspace = new Workspace();
    expect(await promise.waitFor(1000, () => workspace.cwd, '')).equals('/server/default');
    workspace.shellPlugin.updateWindowTitle();
    expect(workspace.title).equals('Shell Workspace - /server/default');
    const { id, snapshot } = serializeMorph(workspace);
    expect(snapshot[id].props._serializedState.value.cwd).equals('/server/default');
    expect(requests).equals(1);
  });
});
