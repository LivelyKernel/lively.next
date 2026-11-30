// A module without interception that reads the exports of intercepted modules and calls the functions that they
// export under other names than their variables and as anonymous default exports.
import { total, status } from './modules.js';
import { Event } from './dep.js';
import tenfoldPlusOne, { double } from './defaults.js';
import plusHundred from './varfuncs.js';
import savedTwice, { alias as savedAlias, name as savedName } from './saved.js';
export function read () { return [total, status]; }
export function makeEvent (type) { return new Event(type).type; }
export function callDefault (n) { return tenfoldPlusOne(n); }
export function callDouble (n) { return double(n); }
export function exportedDouble () { return double; }
export function callDefaultArrow (n) { return plusHundred(n); }
export function callSavedDefault (n) { return savedTwice(n); }
export function callSavedAlias (n) { return savedAlias(n); }
export function readSavedName () { return savedName; }
