import { resource } from 'lively.resources';

function fileURLToPathname (url) {
  const parsed = new URL(url);
  const pathname = parsed.pathname
    .replace(/%2f/ig, match => `%25${match.slice(1)}`)
    .replace(/%5c/ig, match => `%25${match.slice(1)}`);
  let decodedPath = decodeURIComponent(pathname);
  if (parsed.host) decodedPath = `//${parsed.host}${decodedPath}`;
  return decodedPath.replace(/^\/([a-z]:\/)/i, '$1').replace(/\\/g, '/');
}

function toNodeFilename (System, url) {
  if (!url.startsWith('file://')) return url;
  try {
    const urlMod = System?._nodeRequire?.('node:url');
    if (typeof urlMod?.fileURLToPath === 'function') return urlMod.fileURLToPath(url);
  } catch (_) {}
  return fileURLToPathname(url);
}

function ensureParent (currentModule, name, parent) {
  if (parent) return parent;

  let { id, System } = currentModule;
  let idForNode = toNodeFilename(System, id);
  let module = System._nodeRequire('module');
  let path = System._nodeRequire('node:path');

  parent = module.Module._cache[id] || module.Module._cache[idForNode];
  if (parent) return parent;
  const paths = typeof module.Module._nodeModulePaths === 'function'
    ? module.Module._nodeModulePaths(path.dirname(idForNode)).slice()
    : [];
  parent = { id: idForNode, filename: idForNode, paths };
  let p = currentModule.package();
  if (p) {
    const pkgNodeModules = toNodeFilename(System, resource(p.url).join('node_modules/').url);
    if (pkgNodeModules && !parent.paths.includes(pkgNodeModules)) {
      parent.paths.unshift(pkgNodeModules);
    }
  }
  return parent;
}

function relative (module, name) {
  return toNodeFilename(module.System, resource(module.id).parent().join(name).url);
}

export function _require (currentModule, name, parent) {
  parent = ensureParent(currentModule, name);
  let { System } = currentModule;
  let module = System._nodeRequire('module');
  if (name.startsWith('.')) name = relative(currentModule, name);
  return module._load(name, parent);
}

export function _resolve (currentModule, name, parent) {
  parent = ensureParent(currentModule, name);
  let { System } = currentModule;
  let module = System._nodeRequire('module');
  if (name.startsWith('.')) name = relative(currentModule, name);
  return module._resolveFilename(name, parent);
}
