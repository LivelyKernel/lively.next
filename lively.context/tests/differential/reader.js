// A module without interception that reads the exports of an intercepted module.
import { total, status } from './modules.js';
export function read () { return [total, status]; }
