/* global readFileFn,writeFileFn */
import { fun, arr, string, obj } from 'lively.lang';
import { OptionalLocalStorageStore } from 'lively.resources';
import { defaultDirectory, runCommand } from './shell-interface.js';

const gitUserStore = new OptionalLocalStorageStore();

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// generic shell interface

let isPublicServer = false;

async function runCommands (commands) {
  // commands is an array of command spec objects like [
  //   {name: "cmd1", command: "ls -l"},
  //   {name: "cmd2", command: "echo ls: ${cmd1}"},
  // ];
  // simple reference of outputs is supported as seen above to allow
  // constructing commands out of former results
  /*
  lively.ide.CommandLineInterface.runAll([
    {name: "cmd1", command: "du -sh ."},
    {name: "cmd2", command: "echo dir size ${cmd1}"},
   ], function(err, commands) { show(Object.values(commands).invoke('resultString').join('\n')); })
  lively.ide.CommandLineInterface.runAll([{name: "cmd1", command: "ls ."}], function(err, commands) { show(commands.cmd1.resultString()); });
  */

  let results = {}; let group = 'lively.shell-default-command-group-' + string.newUUID();

  let runCommandFn = runCommand;

  let i = 0;
  for (let { name, command, options, transform, readFile, writeFile, content } of commands) {
    options = options || {};
    if (!group) options.group = group;

    if (readFile) {
      runCommandFn = readFileFn;
      command = readFile;
    } else if (writeFile) {
      runCommandFn = writeFileFn;
      command = writeFile;
      options = options || {};
      if (content) options.content = content;
    }

    if (!readFile && !writeFile) {
      command = command.replace(/\$\{([^\}]+)\}/g, (_, variable) =>
        results[variable] && results[variable].isShellCommand
          ? results[variable].output
          : (results[variable] || ''));
    }

    console.log(`Running ${command} with options`, options);

    let cmd = await runCommandFn(command, options);
    await cmd.whenDone();

    name = name || String(i++);
    results[name] = typeof transform === 'function' ? transform(cmd) : cmd;
  }

  return results;
}

export async function runGitCommands (commands, options = { cwd: null }) {
  let defaultOptions = ['--no-pager'];

  // 1. determine working directory
  let cwd = options.cwd ? options.cwd : await defaultDirectory();

  // 2. prepare commands
  let cmds = commands.map(ea => {
    if (ea.gitCommand) {
      if (Array.isArray(ea.gitCommand)) ea.gitCommand = ea.gitCommand.join(' ');
      ea.command = ['git'].concat(defaultOptions).concat([ea.gitCommand]).join(' ');
    }
    ea.options = { cwd, group: 'lively-git-interface', ...ea.options };
    return ea;
  }).filter(Boolean);

  if (!options.dryRun) {
    var result = await runCommands(commands);
    result = Object.keys(result || {}).reduce((result, name) => {
      let cmd = result[name];
      if (!cmd || !cmd.isShellCommand) return result;
      result['cmd' + string.capitalize(name)] = cmd;
      result[name] = cmd.output;
      return result;
    }, result);
  }

  return result;
}

export async function fileStatus (dir, options = {}) {
  /*
  var results = await fileStatus("/Users/robert/Lively/lively-dev/lively.morphic");
  */

  dir = dir || await defaultDirectory();

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // 1. run git status
  let commands = [{
    name: 'status',
    gitCommand: 'status --porcelain',
    transform: cmd => cmd.output
  }];

  try {
    let mapping = await runGitCommands(commands, { cwd: dir });
    let lines = mapping && mapping.status.split('\n');
    var fileObjects = (lines || []).flatMap(line => {
      if (!line) return [];
      let m; let results = [];
      if (m = line.match(/^(\s[A-Z]|[A-Z]{2})(.*)/)) results.push({ status: 'unstaged', statusString: m[0] });
      if (m = line.match(/^[A-Z]{1,2}(.*)/)) results.push({ status: 'staged', statusString: m[0] });
      if (m = line.match(/^\s*\?\?(.*)/)) results.push({ status: 'untracked', statusString: m[0] });
      return results;
    }).filter(Boolean);
  } catch (e) {
    new Error('failed to run git status on ' + dir + '\n' + e);
  }

  return fileObjects.map(addFilenameAndChange);

  function addFilenameAndChange (fileObject) {
    // statusString looks like "R  bar.txt -> foo.txt"
    //        +o   ' ' = unmodified
    //        +o    _M = modified
    //        +o    _A = added
    //        +o    _D = deleted
    //        +o    _R = renamed
    //        +o    _C = copied
    //        +o    _U = updated but unmerged
    //
    //        Ignored files are not listed, unless --ignored option is in effect, in
    //        which case XY are !!.
    //
    //            X          Y     Meaning
    //            -------------------------------------------------
    //                      [MD]   not updated
    //            M        [ MD]   updated in index
    //            A        [ MD]   added to index
    //            D         [ M]   deleted from index
    //            R        [ MD]   renamed in index
    //            C        [ MD]   copied in index
    //            [MARC]           index and work tree matches
    //            [ MARC]     M    work tree changed since index
    //            [ MARC]     D    deleted in work tree
    //            -------------------------------------------------
    //            D           D    unmerged, both deleted
    //            A           U    unmerged, added by us
    //            U           D    unmerged, deleted by them
    //            U           A    unmerged, added by them
    //            D           U    unmerged, deleted by us
    //            A           A    unmerged, both added
    //            U           U    unmerged, both modified
    //            -------------------------------------------------
    //            ?           ?    untracked
    //            !           !    ignored
    //            -------------------------------------------------

    let statusString = fileObject.statusString;
    let type = fileObject.status;
    let change = '';
    let fileName = statusString.slice(3);
    let statusFlags = statusString.slice(0, 2); // git status --porcelain format
    let statusFlagIndex = statusFlags[0];
    let statusFlagWorkTree = statusFlags[1];
    let statusFlag = type === 'unstaged' ? statusFlagWorkTree : statusFlagIndex;

    // for unmerged changes the status flags can be interpreted as follows:
    if (statusFlags === 'DD') change = 'unmerged, deleted locally and remotely';
    else if (statusFlags === 'AU') change = 'unmerged, added locally and modified remotely';
    else if (statusFlags === 'UD') change = 'unmerged, modified locally and deleted remotely';
    else if (statusFlags === 'UA') change = 'unmerged, modified locally and added remotely';
    else if (statusFlags === 'DU') change = 'unmerged, deleted locally and modified remotely';
    else if (statusFlags === 'AA') change = 'unmerged, added locally and remotely';
    else if (statusFlags === 'UU') change = 'unmerged, modified locally and remotely';
    else if (statusFlag === 'M') change = 'modfied';
    else if (statusFlag === 'R') change = 'renamed';
    else if (statusFlag === 'C') change = 'copied';
    else if (statusFlag === 'A') change = 'added';
    else if (statusFlag === 'D') change = 'deleted';

    if (change === 'renamed' || change === 'copied') { fileName = fileName.split('->').last().trim(); }

    fileObject.change = change;
    fileObject.fileName = fileName;
    return fileObject;
  }
}

// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
// committing, staging
// -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

export async function applyPatchesFromEditor (action, diffEditor, options = {}) {
  // takes an editor with a git patch string (produced by `git diff`) and
  // figures out how to apply this patch based on the currently selected lines
  // and the state of the repo at options.cwd or the actual cwd.
  // If the editor has a selection that the patch that will be produced will
  // only for applying the selected lines.

  // 1. read files and patch
  let mode = diffEditor.pluginFind(p => p.isDiffEditorPlugin);

  if (!mode) throw new Error(`Editor ${diffEditor} has no diff mode`);

  let hasSelection = !diffEditor.selection.isEmpty(); let patches;

  if (!hasSelection) {
    let patchInfo = mode.getPatchAtCursor(diffEditor);
    let { patch, hunk } = patchInfo || {};
    if (hunk) {
      patch = patch.copy();
      patch.hunks = [hunk];
    }
    patches = patch ? [patch] : null;
  } else {
    patches = mode.getPatchesFromSelection(diffEditor);
    patches[0].createPatchString();
  }

  if (!patches) throw new Error('Could not read patches');

  // 2. git apply patches
  return await applyPatches(action, patches, options);
}

export async function applyPatches (action, patches, options = {}) {
  // action = "stage" || "unstage"
  // patches should be lively.ide.FilePatch objects

  console.assert(action === 'stage' || action === 'unstage' || action === 'discard' || action === 'apply' || action === 'reverseApply', action + ' is not expected action');
  console.assert(patches, 'gitApply needs patches');

  let args = [];
  if (action === 'unstage' || action === 'discard' || action === 'reverseApply') args.push('--reverse');
  if (action === 'stage' || action === 'unstage' || action === 'discard') args.push('--cached');

  let commands = [{
    name: 'gitApply',
    options: { stdin: arr.invoke(patches, 'createPatchString').join('\n') },
    command: 'git apply ' + args.join(' ') + ' -'
  }];

  if (action === 'discard') {
    commands.push({
      name: 'gitApply',
      options: { stdin: arr.invoke(patches, 'createPatchString').join('\n') },
      command: 'git apply --reverse -'
    });
  }

  let results = await runGitCommands(commands, options);
  if (results.hasOwnProperty('gitApply') && results.cmdGitApply.exitCode > 0) { throw new Error('Could not apply patch:\n' + results.cmdGitApply.stderr); }

  return { commands: results, patches };
}

export async function stageOrUnstageOrDiscardFiles (action, fileObjects, options = {}) {
  // action = "stage" || "unstage"
  // fileObjects come from git.fileStatus and should have a fileName and status property
  // patches should be lively.ide.FilePatch objects
  // EITHER fileObjects or patches are needed. patches take precdence

  console.assert(action === 'stage' || action === 'unstage' || action === 'discard', action + ' is not expected action');
  console.assert(fileObjects, 'stageOrUnstage needs file status objects');

  let filter;
  if (action === 'stage') filter = fo => fo.status === 'unstaged';
  if (action === 'unstage') filter = fo => fo.status === 'staged';
  if (action === 'discard') filter = fo => true;

  let cmdGroups = fileObjects.reduce(function (cmds, fo) {
    if (!filter(fo)) return cmds;
    let groups = [];
    if (action === 'unstage' || action === 'discard') groups.push(cmds.reset);
    if (action === 'discard') groups.push(cmds.checkout);
    if ((action === 'unstage' || action === 'discard') && fo.status === 'staged' && fo.change === 'added') groups.push(cmds.rmCached);
    if (action === 'stage' && fo.status === 'unstaged' && fo.change === 'deleted') groups.push(cmds.rm);
    else if (action === 'stage') groups.push(cmds.add);
    arr.invoke(groups, 'push', fo.fileName);
    return cmds;
  }, { checkout: [], reset: [], rmCached: [], rm: [], add: [] });

  let commands = [];
  if (cmdGroups.rm.length) commands.push({ name: 'rm', gitCommand: 'rm -- ' + cmdGroups.rm.join(' ') });
  if (cmdGroups.rmCached.length) commands.push({ name: 'rm', gitCommand: 'rm --cached -- ' + cmdGroups.rmCached.join(' ') });
  if (cmdGroups.add.length) commands.push({ name: 'add', gitCommand: 'add -- ' + cmdGroups.add.join(' ') });
  if (cmdGroups.reset.length) commands.push({ name: 'reset', gitCommand: 'reset -- ' + cmdGroups.reset.join(' ') });
  if (cmdGroups.checkout.length) commands.push({ name: 'checkout', gitCommand: 'checkout -- ' + cmdGroups.checkout.join(' ') });

  let results = await runGitCommands(commands, options);

  return { commands: results, fileObjects };
}

export async function commit (opts) {
  opts = { askForCommitInLively: false, ...opts };

  let world = $world; // FIXME

  let { user, email } = await checkForUserNameAndEmail(opts);
  let { cmdCommit: { exitCode, stderr, output } } = await doCommit(opts, user, email);
  if (exitCode) throw new Error('Commit failed: ' + stderr);

  return output;

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  function commitCmd (message, author, email) {
    let cmdString = 'commit';
    if (isPublicServer) {
      author = author || 'unknown-author';
      email = email || author + '@' + document.location.hostname;
      cmdString += string.format(' --author=\'%s <%s>\'', author, email);
    }
    if (message) cmdString += ' -m "' + message.replace(/"/g, '\\"') + '"';
    return cmdString;
  }

  async function doCommit (options, username, email) {
    if (opts.askForCommitInLively) {
      let message = await world./* edit */prompt('Please enter a commit message:', { textMode: 'text', historyId: 'lively.git.commit', input: 'empty commit message' });
      if (!message) throw new Error('No commit message, commit aborted.');
      var commands = [{
        name: 'commit',
        gitCommand: commitCmd(message, username, email),
        options
      }];
      return runGitCommands(commands);
    } else {
      // git will ask us for message via shell integration
      var commands = [{
        name: 'commit',
        gitCommand: commitCmd(null, username, email),
        options
      }];
      return runGitCommands(commands);
    }
  }

  async function checkForUserNameAndEmail (opts) {
    var { user, email } = opts;
    if (user && email) return { user, email };

    // await env()

    // var shellEnv = lively.Config.get("shellEnvVars");
    // if (shellEnv["GIT_AUTHOR_NAME"] && shellEnv["GIT_AUTHOR_EMAIL"]) {
    //   return thenDo(null, shellEnv["GIT_AUTHOR_NAME"], shellEnv["GIT_AUTHOR_EMAIL"]);
    // }

    if (!isPublicServer) { var { user, email } = await testForUserAndEmail(opts); }

    if (!user) user = await askForGitUserName();
    if (!email) email = await askForGitEmail();

    if (!isPublicServer) await setUserAndEmail(user, email, opts);

    return { user, email };

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

    async function testForUserAndEmail (options) {
      // is user name / email already set?
      let commands = [
        { name: 'get username', gitCommand: 'config --get user.name', options },
        { name: 'get email', gitCommand: 'config --get user.email', options }];
      let mapping = await runGitCommands(commands);
      let email = mapping ? mapping['get email'].trim() : '';
      let user = mapping ? mapping['get username'].trim() : '';
      return { user, email };
    }

    async function askForGitUserName () {
      const name = await world.prompt(
        'Git does not yet know your name. Please enter it here:',
        { input: gitUserStore.getSync('GitUserName') || '' });
      if (!name || !name.length) throw new Error('Missing username');
      gitUserStore.putSync('GitUserName', name);
      return name;
    }

    async function askForGitEmail (next) {
      const email = await world.prompt(
        'Please also enter your email:',
        { input: gitUserStore.getSync('GitUserEmail') || '' });
      if (!email || !email.length) throw new Error('Missing email');
      gitUserStore.putSync('GitUserEmail', email);
      return email;
    }

    function setUserAndEmail (user, email, options) {
      let commands = [
        { name: 'set username', gitCommand: 'config user.name "' + user + '"', options },
        { name: 'set email', gitCommand: 'config user.email "' + email + '"', options }];
      return runGitCommands(commands);
    }
  }
}
