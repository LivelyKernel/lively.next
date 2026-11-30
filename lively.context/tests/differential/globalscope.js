// Names that debugged code neither declares nor binds as module variables are globals, as in compiled module code:
// typeof of names that the code that compiles debugged functions declares, such as src, evalJS and Closure, and
// sloppy assignments without a declaration, which create globals, before and after a stop.
function readFreeNames () { return [typeof src, typeof evalJS, typeof Closure, typeof once, typeof delay]; }

export const scenarios = {
  freeNames: log => { const names = readFreeNames(); debugger; return [names, readFreeNames()]; },
  freeNamesInScenario: log => { const names = [typeof src, typeof evalJS, typeof Closure]; debugger; return names; },
  assignmentWithoutDeclaration: log => {
    src = 'written';
    debugger;
    const outcome = [typeof globalThis.src, globalThis.src];
    delete globalThis.src;
    return outcome;
  },
  loopWithoutDeclaration: log => {
    for (src = 0; src < 3; src++) log.push(src);
    debugger;
    const outcome = [typeof globalThis.src, globalThis.src];
    delete globalThis.src;
    return outcome;
  }
};
