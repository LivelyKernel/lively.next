/* global describe, it, afterEach */
import { expect } from 'mocha-es6';
import * as moduleManager from 'lively.modules';
import { part } from 'lively.morphic';
import { createMorphSnapshot, loadMorphFromSnapshot } from 'lively.morphic/serialization.js';
import { SearchField } from '../inputs.cp.js';

describe('search field placeholder', function () {
  this.timeout(30000);
  const opened = [];
  afterEach(() => {
    while (opened.length) opened.pop().remove();
  });

  it('syncs and preserves viewModel.placeholder across snapshot roundtrips', async () => {
    const fromInit = part(SearchField, {
      name: 'search-from-init',
      viewModel: { placeholder: 'Filter items' }
    }).openInWorld();
    const fromAssign = part(SearchField, { name: 'search-from-assign' }).openInWorld();
    fromAssign.viewModel.placeholder = 'find me';
    opened.push(fromInit, fromAssign);

    expect(fromInit.viewModel.placeholder).equals('Filter items');
    expect(fromInit.viewModel.ui.placeholder.textString).equals('Filter items');
    expect(fromAssign.viewModel.placeholder).equals('find me');
    expect(fromAssign.viewModel.ui.placeholder.textString).equals('find me');

    const snapshot = await createMorphSnapshot($world, { moduleManager });
    const restoredWorld = await loadMorphFromSnapshot(snapshot, { moduleManager });

    const restoredInit = restoredWorld.get('search-from-init');
    const restoredAssign = restoredWorld.get('search-from-assign');
    expect(restoredInit.viewModel.placeholder).equals('Filter items');
    expect(restoredInit.viewModel.ui.placeholder.textString).equals('Filter items');
    expect(restoredAssign.viewModel.placeholder).equals('find me');
    expect(restoredAssign.viewModel.ui.placeholder.textString).equals('find me');
  });

  it('keeps custom placeholder submorph text and attributes when viewModel.placeholder stays default', () => {
    const search = part(SearchField, {
      name: 'search-custom-submorph',
      submorphs: [{
        name: 'search input',
        submorphs: [{
          name: 'placeholder',
          textAndAttributes: ['Search Projects', { fontSize: 22 }]
        }]
      }]
    }).openInWorld();
    opened.push(search);

    expect(search.viewModel.ui.placeholder.textAndAttributes).deep.equals(['Search Projects', { fontSize: 22 }]);
  });
});
