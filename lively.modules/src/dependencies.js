import { arr } from 'lively.lang';
import { loadedModules } from './system.js';

function computeRequireMap (System) {
  const store = System.loads || {};
  const modNames = arr.uniq(Object.keys(loadedModules(System)).concat(Object.keys(store)));
  return modNames.reduce((requireMap, k) => {
    const depMap = store[k]?.depMap || {};
    requireMap[k] = Object.keys(depMap).map(localName => {
      const resolvedName = depMap[localName];
      if (resolvedName === '@empty') return `${resolvedName}/${localName}`;
      return resolvedName;
    });
    return requireMap;
  }, {});
}

export { computeRequireMap };
