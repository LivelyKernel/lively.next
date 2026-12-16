/*global describe, it, beforeEach, afterEach*/
import { expect } from "mocha-es6";

import { connect } from "lively.bindings";



describe('clone test', function() {

  it("clone", function() {
    var obj1 = {}, obj2 = {};
    connect(obj1, 'a', obj2, 'a');
    var orig = obj1.attributeConnections[0];
    var clone = orig.clone();
    expect().assert(clone.isSimilarConnection(orig));
    expect(orig).deep.equals(clone);
  });

});
