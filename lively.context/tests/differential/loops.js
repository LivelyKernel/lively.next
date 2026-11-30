// continue and break in for…of loops of functions that the debugger interprets, with and without labels and head
// patterns, and stops in the heads and bodies of inner loops that run once per iteration of an outer loop.
class Cell {
  constructor (log, v, stops = false) { this.log = log; this.v = v; this.stops = stops; }
  get value () { this.log.push('value ' + this.v); if (this.stops) debugger; return this.v; }
}
const cells = (log, stopAt) => [1, 2, 3].map(v => new Cell(log, v, v === stopAt));
function plainContinue (log) { if (log.never) debugger; const out = []; for (const c of cells(log, 0)) { if (c.v === 1) continue; out.push(c.v); } return out; }
function patternContinue (log) { if (log.never) debugger; const out = []; for (const { v } of cells(log, 0)) { if (v === 1) continue; out.push(v); } return out; }
function labelledContinue (log) { if (log.never) debugger; const out = []; outer: for (const c of cells(log, 0)) { if (c.v === 1) continue; out.push(c.v); } return out; }
function labelledContinueLabel (log) { if (log.never) debugger; const out = []; outer: for (const c of cells(log, 0)) { if (c.v === 1) continue outer; out.push(c.v); } return out; }
function labelledBreak (log) { if (log.never) debugger; const out = []; outer: for (const c of cells(log, 0)) { if (c.v === 2) break; out.push(c.v); } return out; }
function labelledIndexedContinue (log) { if (log.never) debugger; const out = []; outer: for (let i = 0; i < 3; i++) { if (i === 0) continue; out.push(i); } return out; }
function labelledWhileContinue (log) { if (log.never) debugger; const out = []; let i = 0; outer: while (i < 3) { i++; if (i === 1) continue; out.push(i); } return out; }
function labelledBlockBreak (log) { if (log.never) debugger; const out = []; block: { out.push(1); if (out.length) break block; out.push(2); } return out; }
function nestedContinueOuter (log) { if (log.never) debugger; const out = []; outer: for (const c of cells(log, 0)) { for (const d of [1, 2]) { if (d === 2) continue outer; out.push(c.v * 10 + d); } } return out; }
function nestedStopInInnerHead (log) {
  if (log.never) debugger;
  const out = [];
  for (const outer of [1, 2, 3]) for (const { value } of cells(log, outer === 2 ? 3 : 0)) out.push(outer * 10 + value);
  return out;
}
function nestedStopInInnerBody (log) {
  if (log.never) debugger;
  const out = [];
  for (const outer of [1, 2, 3]) for (const c of cells(log, 0)) { if (outer === 2 && c.v === 3) debugger; out.push(outer * 10 + c.v); }
  return out;
}
function nestedStopInInnerHeadIndexed (log) {
  if (log.never) debugger;
  const out = [];
  for (let outer = 1; outer <= 3; outer++) for (const { value } of cells(log, outer === 2 ? 3 : 0)) out.push(outer * 10 + value);
  return out;
}
function nestedStopInInnerHeadBlock (log) {
  if (log.never) debugger;
  const out = [];
  for (const outer of [1, 2, 3]) { for (const { value } of cells(log, outer === 2 ? 3 : 0)) { out.push(outer * 10 + value); } }
  return out;
}
function stopInHeadGetterSingleLoop (log) {
  if (log.never) debugger;
  const out = [];
  for (const { value } of cells(log, 2)) out.push(value);
  out.push('after');
  return out;
}
function stopBetweenInnerLoops (log) {
  if (log.never) debugger;
  const out = [];
  for (const a of [1, 2]) { for (const b of [1, 2]) { if (a === 1 && b === 2) debugger; out.push(a * 10 + b); } out.push('end ' + a); }
  return out;
}
// The head of the inner loop throws in the first round, which the try statement around the loop catches.
function innerHeadThrowsThenStop (log) {
  if (log.never) debugger;
  const out = [], items = round => { log.push('items ' + round); return [{ get v () { if (round === 1) throw new Error('head'); return round; } }]; };
  for (const round of [1, 2]) {
    try { for (const { v } of items(round)) out.push(v); } catch (error) { out.push(error.message); }
    if (round === 1) debugger;
  }
  return out;
}

// A generator delegates in each round of its loop to a generator that the debugger interprets, and the delegation of
// the first round throws, which it catches.
function* inner (log, round) { if (log.never) debugger; log.push('inner ' + round); if (round === 1) throw new Error('first'); yield round; }
function* delegateRounds (log, stopInHandler) {
  if (log.never) debugger;
  for (const round of [1, 2]) { try { yield* inner(log, round); } catch (error) { if (stopInHandler) debugger; yield error.message; } }
}
function consumeRounds (log, stopInHandler) { if (log.never) debugger; const out = []; for (const v of delegateRounds(log, stopInHandler)) out.push(v); return out; }

export const scenarios = {
  plainContinue: log => plainContinue(log),
  patternContinue: log => patternContinue(log),
  labelledContinue: log => labelledContinue(log),
  labelledContinueLabel: log => labelledContinueLabel(log),
  labelledBreak: log => labelledBreak(log),
  labelledIndexedContinue: log => labelledIndexedContinue(log),
  labelledWhileContinue: log => labelledWhileContinue(log),
  labelledBlockBreak: log => labelledBlockBreak(log),
  nestedContinueOuter: log => nestedContinueOuter(log),
  nestedStopInInnerHead: log => nestedStopInInnerHead(log),
  nestedStopInInnerBody: log => nestedStopInInnerBody(log),
  nestedStopInInnerHeadIndexed: log => nestedStopInInnerHeadIndexed(log),
  nestedStopInInnerHeadBlock: log => nestedStopInInnerHeadBlock(log),
  stopInHeadGetterSingleLoop: log => stopInHeadGetterSingleLoop(log),
  stopBetweenInnerLoops: log => stopBetweenInnerLoops(log),
  innerHeadThrowsThenStop: log => innerHeadThrowsThenStop(log),
  delegationEndedByException: log => consumeRounds(log, false),
  stopAfterDelegationEndedByException: log => consumeRounds(log, true)
};
