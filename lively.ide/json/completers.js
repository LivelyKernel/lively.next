import {
  CachingStore,
  MemoryStore,
  JsonStore,
  ProxyStore,
  defaultHttpStore
} from 'lively.resources';
import { Path } from 'lively.lang';

const npmSearchStore = new CachingStore(
  new MemoryStore(),
  new JsonStore(new ProxyStore(null, defaultHttpStore)),
  { ttlMs: 30 * 1000 }
);

export async function searchNPMPackages (query) {
  const url = `https://registry.npmjs.com/-/v1/search?text=${encodeURIComponent(query)}&size=50`;
  const found = await npmSearchStore.get(url);
  return found.objects.map(p => {
    const { package: { name, version } } = p;
    return {
      isListItem: true,
      string: `${name}@${version}`,
      value: p
    };
  });
}

export class PackageJSONCompleter {
  isValidPrefix (prefix) {
    return !!prefix;
  }

  async compute (textMorph, prefix) {
    textMorph.editorPlugin.parse();
    const isInDef = !!textMorph.editorPlugin.tokenAt(textMorph.cursorPosition).find(m =>
      ['dependencies', 'devDependencies'].includes(Path('key.value').get(m)));
    if (!isInDef) return [];
    const pkgs = await searchNPMPackages(prefix);
    return pkgs.map(pkg => {
      const [completion, info] = pkg.string.split('@');
      return {
        info: `@${info}`,
        completion,
        customInsertionFn: (complString, prefix, textMorph, { start, end }) => {
          textMorph.replace(textMorph.lineRange(), `"${completion}": "${info}"`);
        }
      };
    });
  }
}
