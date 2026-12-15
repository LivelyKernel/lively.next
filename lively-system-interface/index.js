/* global $world */
import { Interface } from './interface-base.js';
import { LocalCoreInterface } from './interfaces/local-system.js';
import { HTTPCoreInterface } from './interfaces/http-interface.js';
import { L2LCoreInterface } from './interfaces/l2l-interface.js';

export { Interface };

export function systemInterfaceNamed (interfaceSpec) {
  if (!interfaceSpec) interfaceSpec = 'local';

  let systemInterface;

  if (interfaceSpec.isSystemInterface) {
    systemInterface = interfaceSpec;
  } else {
    if (typeof interfaceSpec === 'string' && interfaceSpec.startsWith('l2l ')) {
      interfaceSpec = { type: 'l2l', id: interfaceSpec.split(' ')[1] };
    }

    if (typeof interfaceSpec !== 'string') {
      if (interfaceSpec.type === 'l2l') {
        systemInterface = l2lInterfaceFor(interfaceSpec.id, interfaceSpec.info);
      }
    }

    if (typeof interfaceSpec !== 'string') {
      $world.setStatusMessage(`Unknown system interface ${interfaceSpec}`);
      interfaceSpec = 'local';
    }

    if (!systemInterface) {
      systemInterface = !interfaceSpec || interfaceSpec === 'local'
        ? localInterface
        : serverInterfaceFor(interfaceSpec);
    }
  }

  return systemInterface;
}

export var localInterface = new Interface(new LocalCoreInterface());
const httpInterfaces = {};
export var serverInterfaceFor = url => httpInterfaces[url] || (httpInterfaces[url] = new Interface(new HTTPCoreInterface(url)));
const l2lInterfaces = {};
export var l2lInterfaceFor = (targetId, peer) => l2lInterfaces[targetId] || (l2lInterfaces[targetId] = new Interface(new L2LCoreInterface(targetId, peer)));
