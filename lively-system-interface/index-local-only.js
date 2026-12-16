import { Interface } from './interface-base.js';
import { LocalCoreInterface } from './interfaces/local-system.js';

export { Interface };
export var localInterface = new Interface(new LocalCoreInterface());
