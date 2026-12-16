/* global System, describe, before, it */
import { expect } from 'mocha-es6';
import ExpressionSerializer, { serializeSpec } from '../plugins/expression-serializer.js';

describe('text expression serialization', function () {
  let morph;

  before(async function () {
    if (System.get('@system-env').node) return this.skip();
    ({ morph } = await System.import('lively.morphic'));
  });

  for (const text of ['line1\nline2', 'a\r\nb', 'C:\\temp\nnext']) {
    it('round-trips line terminators ' + JSON.stringify(text), () => {
      const label = morph({ type: 'label', textAndAttributes: [text, { fontWeight: 'bold' }] });
      const expression = serializeSpec(label, { asExpression: true });
      const restored = new ExpressionSerializer().deserializeExprObj(expression);

      expect(restored.textString, 'serializeSpec/deserializeExprObj must preserve ' + JSON.stringify(text))
        .equals(text);
      expect(restored.textAndAttributes, 'line terminators and formatting must round-trip together')
        .deep.equals(label.textAndAttributes);
    });
  }

  it('round-trips a label containing backslashes without pre-escaping its text', () => {
    const text = 'C:\\temp\\file.txt';
    const label = morph({ type: 'label', textAndAttributes: [text, { fontWeight: 'bold' }] });
    const expression = serializeSpec(label, { asExpression: true });
    const restored = new ExpressionSerializer().deserializeExprObj(expression);

    expect(restored.textString, 'label text must survive expression serialization exactly').equals(text);
    expect(restored.textAndAttributes, 'text attributes must survive with the backslash text')
      .deep.equals(label.textAndAttributes);
  });
});
