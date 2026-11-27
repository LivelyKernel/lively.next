// A module without interception that reads the exports of an intercepted module.
import { total, status } from './modules.js';
import { Event } from './dep.js';
export function read () { return [total, status]; }
export function makeEvent (type) { return new Event(type).type; }
