/* global System, describe, it, beforeEach, afterEach */
import { expect } from 'mocha-es6';
import { NodeModuleTranslationCache, ModuleTranslationCache } from '../src/cache.js';

const isNode = System.get('@system-env').node;

if (isNode) {
  describe('NodeModuleTranslationCache', function () {
    this.timeout(15000);

    const fs = System._nodeRequire('fs');
    const os = System._nodeRequire('os');
    const path = System._nodeRequire('path');
    let tmpDir, cache;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lively-mod-cache-test-'));
      cache = new NodeModuleTranslationCache(tmpDir);
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('stores, fetches, and deletes module translations atomically', async () => {
      const moduleId = 'file:///virtual-pkg/src/demo.js';
      const source = 'System.register([], function () { return { execute: function () {} }; });';
      const exportsList = [{ type: 'function', exported: 'foo', local: 'foo', fromModule: null }];
      const sourceMap = { version: 3, mappings: 'AAAA' };

      await cache.cacheModuleSource(moduleId, 'hash-1', source, exportsList, sourceMap);
      const stored = await cache.fetchStoredModuleSource(moduleId);

      expect(stored).to.not.be.null;
      expect(stored.hash).equals('hash-1');
      expect(stored.source).equals(source);
      expect(stored.sourceMap).deep.equals(sourceMap);
      expect(stored.exports).deep.equals(exportsList);
      expect(stored.timestamp).to.be.at.least(ModuleTranslationCache.earliestDate);

      expect(await cache.deleteCachedData(moduleId)).equals(true);
      expect(await cache.fetchStoredModuleSource(moduleId)).equals(null);
      expect(await cache.deleteCachedData(moduleId)).equals(false);
    });

    it('never exposes truncated or mismatched entries under concurrent writes, reads, and deletes', async () => {
      const moduleId = 'file:///virtual-pkg/src/racy.js';
      const variants = Array.from({ length: 6 }, (_, i) => {
        const tag = `variant-${i}`;
        const body = `/* ${tag} */ ` + 'x'.repeat(32 * 1024) + ` /* end-${tag} */`;
        return {
          hash: `hash-${tag}`,
          source: body,
          sourceMap: { version: 3, file: `${tag}.js` },
          exports: [{ type: 'const', exported: tag, local: tag, fromModule: null }]
        };
      });
      const byHash = new Map(variants.map(v => [v.hash, v]));

      const writers = variants.map(async (variant, idx) => {
        for (let i = 0; i < 20; i++) {
          const v = variants[(idx + i) % variants.length];
          await cache.cacheModuleSource(moduleId, v.hash, v.source, v.exports, v.sourceMap);
        }
      });

      const readers = Array.from({ length: 4 }, async () => {
        for (let i = 0; i < 60; i++) {
          const entry = await cache.fetchStoredModuleSource(moduleId);
          if (!entry) continue;
          const expected = byHash.get(entry.hash);
          expect(expected, `unexpected hash ${entry.hash}`).to.not.be.undefined;
          expect(entry.source).equals(expected.source, 'source must match hash without truncation or tearing');
          expect(entry.sourceMap).deep.equals(expected.sourceMap);
          expect(entry.exports).deep.equals(expected.exports);
        }
      });

      const deleters = [async () => {
        for (let i = 0; i < 15; i++) {
          await cache.deleteCachedData(moduleId);
        }
      }];

      await Promise.all([...writers, ...readers, ...deleters.map(fn => fn())]);

      // No leftover temporary files in the cache directory.
      const entryDir = path.dirname(cache._cacheFilePath('virtual-pkg/src/racy.js'));
      const leftover = fs.readdirSync(entryDir).filter(name => name.includes('.tmp.'));
      expect(leftover).deep.equals([]);
    });

    it('treats legacy raw-JS or corrupt entries as misses and atomically replaces them', async () => {
      const moduleId = 'file:///virtual-pkg/src/legacy.js';
      const target = cache._cacheFilePath('virtual-pkg/src/legacy.js');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'System.register([], function () {}); // legacy non-json', 'utf8');

      expect(await cache.fetchStoredModuleSource(moduleId)).equals(null);

      await cache.cacheModuleSource(moduleId, 'hash-new', 'new-source');
      const stored = await cache.fetchStoredModuleSource(moduleId);
      expect(stored.hash).equals('hash-new');
      expect(stored.source).equals('new-source');
    });
  });
}
