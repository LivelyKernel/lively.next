/* global System */
import { arr, num, string, graph } from 'lively.lang';
import { ObjectPool } from './object-pool.js';
import {
  lookupPath, modifyProperty,
  removeUnreachableObjects,
  referenceGraph,
  findPathFromToId
} from './snapshot-navigation.js';
import ClassHelper from './class-helper.js';

export class SnapshotInspector {
  static forSnapshot (snapshot) {
    return new this(snapshot).processSnapshot();
  }

  static forPoolAndSnapshot (snapshot, pool) {
    return new this(snapshot).processPool(pool);
  }

  constructor (snapshot) {
    this.snapshot = snapshot;
    this.classes = {};
    this.expressions = {};
  }

  processSnapshot () {
    let { snapshot } = this;
    if (snapshot.snapshot) snapshot = snapshot.snapshot;
    let pool = ObjectPool.fromSnapshot(snapshot);
    return this.processPool(pool);
  }

  processPool (pool) {
    let { expressions, classes } = this;
    this.pool = pool;

    pool.objectRefs().forEach(ref => {
      let snap = ref.currentSnapshot;
      let { className } = snap[ClassHelper.classMetaForSerializationProp] || {};

      let propNames = Object.keys(snap.props);
      if (className == null) {
        if (propNames.length > 3) className = '{' + propNames.slice(0, 3).join(', ') + ', ...}';
        else className = '{' + propNames.join(', ') + '}';
      }

      if (!classes[className]) { classes[className] = { count: 0, bytes: 0, name: className, objects: [] }; }
      classes[className].count++;
      classes[className].bytes += JSON.stringify(snap).length;
      classes[className].objects.push([ref.id, snap]);

      propNames.forEach(key => {
        let value = snap.props[key].value;
        if (!value || typeof value !== 'string' ||
         !pool.expressionSerializer.isSerializedExpression(value)) return;

        let { __expr__ } = pool.expressionSerializer.exprStringDecode(value);
        let expr = expressions[__expr__];
        if (!expr) { expr = expressions[__expr__] = { count: 0, bytes: 0, name: __expr__, objects: [] }; }
        expr.count++;
        expr.bytes += value.length;
        expr.objects.push([[ref.id, key], value]);
      });
    });

    return this;
  }

  explainId (id) {
    let s = this.snapshot;
    if (s.snapshot) s = s.snapshot;

    let ref = s[id];
    if (!ref) return null;
    let { className } = ref[ClassHelper.classMetaForSerializationProp] || { className: 'Object' };
    let propNames = Object.keys(ref.props);
    if (className == 'Object') {
      if (propNames.length > 3) className = '{' + propNames.slice(0, 3).join(', ') + ', ...}';
      else className = '{' + propNames.join(', ') + '}';
    }
    return className;
  }

  sorted (prop) {
    return arr.sortBy(
      Object.keys(this[prop]).map(key => this[prop][key]),
      tuple => isNaN(tuple.bytes) ? 0 : tuple.bytes).reverse();
  }

  report (prop) {
    let items = [
      ['#bytes', '#objs', 'avg', prop],
      ...this.sorted(prop).map(tuple =>
        [num.humanReadableByteSize(tuple.bytes),
          tuple.count,
          num.humanReadableByteSize(tuple.bytes / tuple.count),
          string.truncate(tuple.name, 300)])];
    return string.printTable(items, { separator: ' | ' });
  }

  toString () {
    let { snapshot } = this;
    let bytesAltogether = JSON.stringify(snapshot).length;
    let objCount = Object.keys(snapshot).length;
    return string.format('Total: %s (%s objs - %s per obj)',
      num.humanReadableByteSize(bytesAltogether), objCount,
      num.humanReadableByteSize(bytesAltogether / objCount)) +
        '\nclasses:\n' + this.report('classes') +
        '\nexpressions:\n' + this.report('expressions');
  }

  biggestObjectsOfType (typeString) {
    return arr.sortBy(
      this.classes[typeString].objects.map(([id, obj]) => JSON.stringify(obj)),
      ea => ea.length).reverse()
      .map(ea => JSON.parse(ea));
  }

  toCSV () {
    let lines = ['type,size,size in bytes,count,size per object,size perobject in bytes'];
    this.sorted('classes').forEach(tuple => {
      lines.push([tuple.name, num.humanReadableByteSize(tuple.bytes), tuple.bytes, tuple.count,
        num.humanReadableByteSize(tuple.bytes / tuple.count), tuple.bytes / tuple.count].join(','));
    });
    return lines.join('\n');
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  findPathFromToId (fromId, toId, options = {}) {
    // findPathFromToId(snapshot, id, "A9E157AB-E863-400C-A15C-677CE90098B0")
    // findPathFromToId(snapshot, id, "A9E157AB-E863-400C-A15C-677CE90098B0", {hideId: false, showClassNames: true})
    let s = this.snapshot;
    if (s.snapshot) s = s.snapshot;
    return findPathFromToId(s, fromId, toId, options);
  }

  referenceGraph () {
    let s = this.snapshot;
    if (s.snapshot) s = s.snapshot;
    return referenceGraph(s);
  }

  referenceCounts () {
    let invertedG = graph.invert(this.referenceGraph()); let counts = {};
    Object.keys(invertedG).forEach(key => counts[key] = invertedG[key].length);
    return counts;
  }

  lookupPath (fromId, path) {
    // given a path like "submorphs.1.submorphs.0" and a starting id (root
    // object), try to resolve the path, returning the serialized object of
    // this.snapshot
    let s = this.snapshot;
    if (s.snapshot) s = s.snapshot;
    return lookupPath(s, fromId, path);
  }

  idsReferencingId (id) {
    return graph.invert(this.referenceGraph())[id];
  }

  modifyProperty (objId, pathToProperty, modifyFn) {
    // modifyFn: function(obj, key, val)
    let { snapshot } = this;
    if (snapshot.snapshot) snapshot = snapshot.snapshot;
    return modifyProperty(snapshot, objId, pathToProperty, modifyFn);
  }

  replaceReferencesTo (id, replaceFn) {
    // replaceFn(obj, key, val) => newVal
    let refs = graph.invert(this.referenceGraph())[id];
    for (let refId of refs) {
      let localPath = this.findPathFromToId(refId, id);
      this.modifyProperty(refId, localPath, replaceFn);
    }
  }

  removeUnreachableObjects (rootId) {
    let { snapshot } = this;
    if (!rootId) rootId = this.snapshot.id;
    if (!rootId) throw new Error('Cannot find root id');
    if (snapshot.snapshot) snapshot = snapshot.snapshot;
    return removeUnreachableObjects([rootId], snapshot);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  reportAboutObject (id, refs, invertedRefs) {
    refs = refs || this.referenceGraph();
    invertedRefs = invertedRefs || graph.invert(refs);
    let refsTo = (invertedRefs[id] || []).map(refId =>
      [refId, this.findPathFromToId(refId, id), this.explainId(refId)]);
    let refsFrom = (refs[id] || []).map(refId =>
      [refId, this.findPathFromToId(id, refId), this.explainId(refId)]);

    return `${id}\n` +
           ` is a ${this.explainId(id)} object\n` +
           ` path from root: ${this.findPathFromToId(this.snapshot.id, id)}\n` +
           ` references \n${string.indent(string.printTable(refsFrom), '  ', 2)}\n` +
           ` referenced by:\n${string.indent(string.printTable(refsTo), '  ', 2)}\n`;
  }

  reportAboutObjects (ids) {
    let refs = this.referenceGraph();
    let invertedRefs = graph.invert(refs);
    return ids.map(id => this.reportAboutObject(id, refs, invertedRefs)).join('\n');
  }

  rootObjectName () {
    var { snapshot } = this; let name = '';
    if (snapshot.snapshot) {
      var { id, snapshot } = snapshot;
      if (snapshot[id].props.name) { name = snapshot[id].props.name.value; }
    }
    return name;
  }

  openSummary () {
    let name = this.rootObjectName();
    return $world.execCommand('open text window', {
      content: this.toString(),
      title: 'serialization debug' + (name ? ' for ' + name : ''),
      fontFamily: 'IBM Plex Mono'
    });
  }

  openConnectionsList () {
    let name = this.rootObjectName();
    let conns = (this.classes.AttributeConnection || {}).objects || [];
    let report = conns
      .map(c => {
        let [connId, { props: { sourceObj, sourceAttrName, targetObj, targetMethodName } }] = c;
        return (
              `${this.explainId(sourceObj.value.id)}.${sourceAttrName.value} => ` +
            `${this.explainId(targetObj.value.id)}.${targetMethodName.value}\n` +
            `  ${sourceObj.value.id} => ${targetObj.value.id}\n` +
            `  connection id: ${connId}\n`
        );
      }).join('\n');

    return $world.execCommand('open text window', {
      content: report,
      title: 'serialized connections' + (name ? ' for ' + name : ''),
      fontFamily: 'IBM Plex Mono'
    });
  }

  openObjectReport () {
    let { snapshot } = this; let name = this.rootObjectName();
    if (snapshot.snapshot) snapshot = snapshot.snapshot;
    $world.execCommand('open text window', {
      title: 'object report' + (name ? ' for ' + name : ''),
      content: this.reportAboutObjects(Object.keys(snapshot)),
      fontFamily: 'IBM Plex Mono'
    });
  }
}

