/* eslint no-console: 0 */
/* global System,Map,WeakMap,Shapes,Intersection */
import { Rectangle, Point, rect, Color, pt } from 'lively.graphics';
import { string, obj, fun, promise, arr } from 'lively.lang';
import { signal, disconnect } from 'lively.bindings';
import { num } from 'lively.lang';
import { morph, touchInputDevice, sanitizeFont } from '../helpers.js';
import config from '../config.js';
import { Morph } from '../morph.js';
import { Selection, MultiSelection } from './selection.js';
import Document, { objectReplacementChar } from './document.js';
import { Anchor } from './anchors.js';
import { Range } from './range.js';
import { eqPosition, lessPosition } from './position.js';
import KeyHandler from '../events/KeyHandler.js';
import { UndoManager } from '../undo.js';
import Layout from './layout.js';
import textCommands from './commands.js';
import { textAndAttributesWithSubRanges } from './attributes.js';
import { serializeMorph, deserializeMorph } from '../serialization.js';
import { getSvgVertices } from '../rendering/property-dom-mapping.js';
import { getClassName } from 'lively.serializer2';
import { Icon, Icons } from './icons.js';
import { ShadowObject } from '../rendering/morphic-default.js';
import { editingCommand } from 'lively.ide/text/rich-text-commands.js';
import { fontWeightNameToNumeric } from '../rendering/font-metric.js';
import { DefaultValueStore, JsonStore, OptionalLocalStorageStore } from 'lively.resources';
import { availableFonts } from '../rendering/fonts.js';

const doitLogStore = new DefaultValueStore(
  () => [],
  new JsonStore(new OptionalLocalStorageStore(), { safe: true, defaultValue: [] })
);

/**
 * A Morph to display and edit text.
 * Most of the time, this will just work for you. To toggle between a state where editing is possible and impossible, use the `readOnly` property.
 * When interactive editing is activated, you can use all features of text in lively, such as markers (think: syntax highlighting).
 * When interactive editing is deactivated, you can enable native selection of text.
 * Mode switches retain inactive documents and string-only static lines by default.
 * Use `clearModeSwitchCache()` to release them, or `cacheModeSwitches = false` to disable retention.
 *
 * **SOME TECHNICAL NOTES**
 * You should refrain from manipulating the Document of a Text manually, if you are not exactly sure what you are doing.
 * `backWithDocument` and `removeDocument` are also not to be called directly in most use cases.
 * If you need a Document but no interactive editing (e.g. `Tree`s), use the `needsDocument` property instead.
 */
export class Text extends Morph {
  static makeLabel (value, props) {
    return new morph({
      type: 'text',
      value,
      fontFamily: 'IBM Plex Sans',
      fontColor: Color.almostBlack,
      fontSize: 11,
      ...props
    });
  }

  static get defaultTextStyle () {
    if (this._defaultTextStyle) return this._defaultTextStyle;
    const { properties } = this.prototype.propertiesAndPropertySettings();
    const propNames = this.defaultTextStyleProps;
    const style = {};
    for (let i = 0; i < propNames.length; i++) {
      const name = propNames[i];
      style[name] = properties[name].defaultValue;
    }
    return (this._defaultTextStyle = style);
  }

  static get defaultTextStyleProps () {
    if (this._defaultTextStyleProps) return this._defaultTextStyleProps;
    const { properties } = this.prototype.propertiesAndPropertySettings(); const styleProps = [];
    for (const prop in properties) { if (properties[prop].isDefaultTextStyleProp) styleProps.push(prop); }
    return (this._defaultTextStyleProps = styleProps);
  }

  async interactivelySetIcon () {
    const res = await this.world().filterableListPrompt('Select Icon', Object.keys(Icons).map(iconName => {
      return { isListItem: true, label: [...Icon.textAttribute(iconName, { paddingRight: '10px' }), iconName, {}], value: iconName };
    }));
    const [iconName] = res.selected;
    if (iconName) {
      this.withMetaDo({ reconcileChanges: true }, () => {
        this.textAndAttributes = Icon.textAttribute(iconName);
      });
    }
  }

  static get properties () {
    return {
      defaultRenderingState: {
        get () {
          return {
            ...super.prototype.defaultRenderingState,
            textAndAttributesToDisplay: null,
            renderedTextAndAttributes: [],
            lineIds: {},
            currLineId: 0,
            renderedLines: [],
            visibleLines: [],
            needsFit: true,
            firstVisibleRow: 0,
            lastVisibleRow: 0,
            heightBefore: 0,
            cursorNodes: [],
            selectionNodes: []
          };
        }
      },

      renderingState: {
        before: ['textAndAttributes']
      },

      layout: {
        readOnly: true,
        get () {
          return null;
        },
        doc: 'Setting a layout on Text is forbidden/not applied. This specification is to explicitly override the inherited Morph behavior'
      },

      clipMode: {
        isStyleProp: true,
        defaultValue: 'visible',
        set (value) {
          this.setProperty('clipMode', value);
        }
      },

      debug: {
        group: '_debugging',
        isStyleProp: true,
        after: ['textLayout'],
        defaultValue: false,
        set (value) {
          if (!this.document && value) {
            $world.setStatusMessage('Debug Layer only available when Text is backed by Document.');
            return;
          }
          this.setProperty('debug', value);
        },
        doc: 'For visualizing and debugging text layout and rendering'
      },

      fontMetric: {
        group: '_rendering',
        serialize: false,
        get () {
          return this.getProperty('fontMetric') || this.env.fontMetric;
        }
      },

      undoManager: {
        group: 'core',
        before: ['document'],
        initialize () {
          this.ensureUndoManager();
        }
      },

      displacingMorphMap: {
        group: '_rendering',
        initialize () {
          this.displacingMorphMap = new Map();
        }
      },

      embeddedMorphMap: {
        group: '_rendering',
        initialize () {
          this.embeddedMorphMap = new Map();
        }
      },

      embeddedMorphs: {
        group: 'text',
        derived: true,
        readOnly: true,
        after: ['embeddedMorphMap'],
        get () {
          return this.embeddedMorphMap ? Array.from(this.embeddedMorphMap.keys()) : [];
        }
      },

      document: {
        group: '_rendering',
        after: ['readOnly'],
        initialize () {
          if (!this.readOnly || this.needsDocument || this.showLineNumbers) this.backWithDocument();
        }
      },

      textLayout: {
        group: '_rendering'
      },

      draggable: { defaultValue: false },

      useSoftTabs: {
        group: 'text',
        isStyleProp: true,
        defaultValue: config.text.useSoftTabs !== undefined ? config.text.useSoftTabs : true
      },

      tabWidth: {
        group: 'text',
        isStyleProp: true,
        defaultValue: config.text.tabWidth || 2
      },

      tab: {
        group: 'text',
        after: ['useSoftTabs', 'tabWidth'],
        readOnly: true,
        derived: true,
        get () { return this.useSoftTabs ? ' '.repeat(this.tabWidth) : '\t'; }
      },

      autoInsertPairs: {
        group: 'text',
        defaultValue: true
      },

      extent: {
        get () {
          if (
            !this._measuringTextBox &&
              (!this.fixedWidth || !this.fixedHeight) &&
              !this._initializing && this.renderingState.needsFit &&
            !this.env.changeManager.defaultMeta.doNotFit
          ) {
            this._measuringTextBox = true;
            this.withMetaDo({ metaInteraction: true }, () => {
              this.fit();
            });
            this._measuringTextBox = false;
          }
          this.renderingState.cursorChange = true;
          return this.getProperty('extent');
        }
      },

      fixedWidth: {
        group: 'text',
        isStyleProp: true,
        after: ['clipMode', 'renderingState'],
        defaultValue: false,
        get () {
          if (this.owner?.layout?.resizesMorphHorizontally(this)) return true;
          return this.getProperty('fixedWidth');
        }
      },

      fixedHeight: {
        group: 'text',
        isStyleProp: true,
        after: ['clipMode', 'renderingState'],
        defaultValue: false,
        get () {
          if (this.owner?.layout?.resizesMorphVertically(this)) return true;
          return this.getProperty('fixedHeight');
        }
      },

      autofit: {
        derived: true,
        get () {
          return !this.fixedHeight && !this.fixedWidth;
        }
      },

      cacheModeSwitches: {
        group: 'text',
        defaultValue: true,
        after: ['renderingState'],
        before: ['readOnly'],
        set (enabled) {
          this.setProperty('cacheModeSwitches', enabled);
          if (!enabled) this.clearModeSwitchCache();
        },
        doc: 'Retain inactive documents and string-only static lines across mode switches. Disabling releases existing caches.'
      },

      readOnly: {
        group: 'text',
        defaultValue: true,
        after: ['borderWidth', 'borderColor', 'borderRadius', 'borderStyle'],
        set (readOnly) {
          if (!readOnly) {
            if (!this.showLineNumbers || this.selectionMode !== 'lively') this.backedUpSelectionMode = this.selectionMode;
            this.backWithDocument();
            this.selectionMode = 'lively';
            this.backedUpNativeCursor = this.nativeCursor;
            this.nativeCursor = 'text';
          } else {
            if (!this.needsDocument && !this.showLineNumbers) {
              this.removeDocument();
              if (this.backedUpSelectionMode) this.selectionMode = this.backedUpSelectionMode;
              else this.selectionMode = 'none';
            }
            if (this.backedUpNativeCursor) this.nativeCursor = this.backedUpNativeCursor;
            else this.nativeCursor = 'auto';
          }
          this.setProperty('readOnly', readOnly);
          if (this.renderingState.adaptScrollAfterDocumentAddition) {
            setTimeout(() => {
              this.alignRowAtTop(this.renderingState.adaptScrollAfterDocumentAddition - 1);
              delete this.renderingState.adaptScrollAfterDocumentAddition;
            });
          }
        }
      },

      needsDocument: {
        defaultValue: false,
        after: ['borderWidth', 'borderStyle', 'borderColor', 'borderRadius', 'fixedWidth', 'fixedHeight'],
        set (needsDocument) {
          if (needsDocument) {
            this.backWithDocument();
          }
          this.setProperty('needsDocument', needsDocument);
        }
      },

      showLineNumbers: {
        group: 'text',
        isStyleProp: true,
        defaultValue: false,
        after: ['readOnly', 'needsDocument'],
        set (value) {
          this.setProperty('showLineNumbers', value);
          if (value) {
            this.backWithDocument();
            if (this.selectionMode === 'native') {
              this.backedUpSelectionMode = 'native';
              this.selectionMode = 'lively';
            }
          } else if (this.readOnly && !this.needsDocument && this.document) {
            this.removeDocument();
            this.selectionMode = this.backedUpSelectionMode || 'none';
          }
        },
        doc: 'Show one-based document line numbers in a gutter that stays fixed when scrolling horizontally.'
      },

      selectable: {
        group: 'selection',
        derived: true,
        get () {
          return this.selectionMode === 'lively';
        }
      },

      padding: {
        group: 'styling',
        type: 'Rectangle',
        isStyleProp: true,
        after: ['textLayout', 'renderingState'],
        defaultValue: Rectangle.inset(0),
        set (value) {
          this.setProperty(
            'padding',
            typeof value === 'number' ? Rectangle.inset(value) : value
          );
        }
      },

      haloShadow: {
        group: 'styling',
        type: 'Shadow',
        isStyleProp: true,
        defaultValue: null
      },

      highlightWhenFocused: {
        group: 'styling',
        defaultValue: false,
        after: ['haloShadow'],
        set (val) {
          this.setProperty('highlightWhenFocused', val);
          if (val && !this.haloShadow) {
            this.withMetaDo({ metaInteraction: true }, () => {
              this.haloShadow = {
                blur: 6,
                color: Color.rgb(52, 152, 219),
                distance: 0,
                rotation: 45
              };
            });
          }
        }
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      // selection

      cursorPosition: {
        group: 'selection',
        derived: true,
        after: ['selection', 'selectionMode', 'readOnly', 'textString'],
        get () {
          return this.selection.lead;
        },
        set (p) {
          if (this.readOnly || !this.selectable) return;
          this.selection.range = { start: p, end: p };
        }
      },

      cursorWidth: {
        defaultValue: 1,
        type: 'Number'
      },

      selection: {
        group: 'selection',
        derived: true,
        after: ['document', 'anchors', 'selectable'],
        get () {
          let sel = this.getProperty('selection');
          if (sel) return sel;
          sel = new (config.text.useMultiSelect ? MultiSelection : Selection)(this);
          this.setProperty('selection', sel);
          return sel;
        },
        set (selOrRange) {
          if (this._isDeserializing || this._isDowngrading || this._isUpgrading || !selOrRange) {
            this.setProperty('selection', null);
            return;
          }
          if (!this.document) this.backWithDocument();
          // if (this._isDeserializing && this._initializedByCachedBounds) { this.textLayout.restore(this._initializedByCachedBounds, this); }
          const currentSel = this.getProperty('selection');
          if (!selOrRange && currentSel) {
            if (currentSel.isMultiSelection) {
              currentSel.disableMultiSelect();
            }
            currentSel.collapse();
          } else if (selOrRange.isSelection) {
            this.setProperty('selection', selOrRange);
          } else if (currentSel) {
            currentSel.range = selOrRange;
          }
        }
      },

      selections: {
        group: 'selection',
        derived: true,
        after: ['selection'],
        get () {
          return this.selection.isMultiSelection ? this.selection.selections : [this.selection];
        },

        set (sels) {
          this.selection = sels[0];
          if (!this.selection.isMultiSelection) return;
          sels.slice(1).forEach(ea => this.selection.addRange(ea));
        }
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      // content

      textString: {
        group: 'text',
        after: ['document', 'textAndAttributes'],
        derived: true,
        get () {
          return this.document ? this.document.textString : this.textAndAttributes.map((text, i) => i % 2 === 0 ? (text?.isMorph ? objectReplacementChar : text) : '').join('');
        },
        set (value) {
          if (this.document) value = (value !== null) ? String(value) : '';
          if (!this.isTextChangeAllowed(null, value)) {
            if (this.env.changeManager._textCaptureActive) throw new Error('Text change rejected by a text plugin');
            return;
          }
          if (this.document) {
            this.replace(this.documentRange, value, false);
          } else {
            this.textAndAttributes = [String(value), null];
          }
        }
      },

      value: {
        group: 'text',
        after: ['document', 'embeddedMorphMap', 'textAndAttributes'],
        derived: true,
        get () {
          const { textAndAttributes } = this;
          if (textAndAttributes.length === 1) {
            const [text, style] = textAndAttributes[0];
            if (!Object.keys(style || {}).length) return text;
          }
          return textAndAttributes;
        },
        set (value) {
          if (!value && value !== '') return;
          typeof value === 'string'
            ? (this.textString = value)
            : (this.textAndAttributes = value);
        }
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      textAndAttributes: {
        group: 'text',
        after: ['document', 'submorphs'],
        renderSynchronously: true,
        get () {
          if (this.document && !this._isUpgrading) return this.document.textAndAttributes;
          else {
            let val = this.getProperty('textAndAttributes');
            if (!val || val.length < 1) val = ['', null];
            return val;
          }
        },
        set (textAndAttributes) {
          if (!this.isTextChangeAllowed(null, textAndAttributes)) {
            if (this.env.changeManager._textCaptureActive) throw new Error('Text change rejected by a text plugin');
            return;
          }
          if (this.env.changeManager._textCaptureActive) {
            this.env.changeManager._assignText(this, textAndAttributes);
            return;
          }
          if (!this._isDowngrading) {
            delete this.renderingState.cachedStaticLines;
            this.invalidateDocumentBackup();
          }
          if (obj.isArray(textAndAttributes) && textAndAttributes.find(m => m?.doit)) { this.needsDocument = true; }
          const previousTextAndAttributes = this._isDowngrading ? [] : !this.document && this.textAndAttributes;
          if (this.document) {
            this.withMetaDo({ partOfTextAndAttributesAssignment: true }, () =>
              this.replace(
                { start: { row: 0, column: 0 }, end: this.documentEndPosition },
                textAndAttributes,
                false
              ));
            this.setProperty('textAndAttributes', textAndAttributes);
          } else {
            if (textAndAttributes.length === 0) textAndAttributes = ['', null];
            if (typeof textAndAttributes === 'string') textAndAttributes = [textAndAttributes, null];
            this.renderingState.needsFit = true;
            this.groupChangesWhile(null, () => {
              this.setProperty('textAndAttributes', textAndAttributes);
              this.withMetaDo({ partOfTextAndAttributesAssignment: true }, () =>
                this._updateEmbeddedMorphsDuringReplace(
                  textAndAttributes.filter((part, i) => i % 2 === 0 && part?.isMorph),
                  { start: { row: 0, column: 0 } }, textAndAttributes, previousTextAndAttributes));
            });
          }
          if (this.world()) this.whenFontLoaded().then(() => this.fit());
        }
      },

      // valueAndAnnotation is a way to put rich text content followed by a right
      // aligned annotation into a label. It simply is using textAndAttributes with
      // the convention that the last string/attribute pair in textAndAttributes is the
      // annotation (the attribute includes the textStyleClass "annotation")
      valueAndAnnotation: {
        derived: true,
        after: ['textAndAttributes'],
        get () {
          let value = this.textAndAttributes; let annotation = null;
          if (value.length > 2) {
            const [string, props] = value.slice(-2);
            if (props && props.textStyleClasses && props.textStyleClasses.includes('annotation')) {
              value = value.slice(0, -2);
              annotation = [string, props];
            }
          }
          return { value, annotation };
        },

        set (valueAndAnnotation) {
          let { value, annotation } = valueAndAnnotation;

          // Ensure value is in the right format for being the prefix in textAndAttributes
          if (!value) value = '';
          if (typeof value === 'string') value = [value, null];
          if (!Array.isArray(value)) value = [String(value), null];

          const textAndAttributes = value.slice();

          // convert and add the annotation
          if (annotation) {
            if (typeof annotation === 'string') annotation = [annotation, null];
            let annAttr = annotation[1];
            if (!annAttr) annAttr = annotation[1] = {};
            textAndAttributes.push(...annotation);
            annAttr.textStyleClasses = (annAttr.textStyleClasses || []);
            if (!annAttr.textStyleClasses.includes('annotation')) { annAttr.textStyleClasses.push('annotation'); }
          }
          this.textAndAttributes = textAndAttributes;
        }
      },

      scroll: {
        renderSynchronously: true,
        set (val) {
          const maxScroll = this.scrollExtent.subXY(this.width, this.height);
          this.setProperty('scroll', val.minPt(maxScroll).maxPt(pt(0, 0)));
          Morph.prototype.makeDirty.call(this);
        }
      },

      defaultTextStyleProps: {
        group: '_internal',
        readOnly: true,
        derived: true,
        get () {
          return this.constructor.defaultTextStyleProps;
        }
      },

      defaultTextStyle: {
        group: 'styling',
        after: ['renderingState'],
        derived: true,
        get () {
          return obj.select(this, this.defaultTextStyleProps);
        },
        set (style) {
          Object.assign(this, style);
        }
      },

      customizedTextStyle: {
        group: 'styling',
        readOnly: true,
        derived: true,
        get () {
          const style = {};
          const props = this.defaultTextStyleProps;
          const defaultStyle = this.constructor.defaultTextStyle;
          for (let i = 0; i < props.length; i++) {
            const name = props[i]; const val = this[name];
            if (val !== defaultStyle[name]) style[name] = val;
          }
          return style;
        }
      },

      nativeCursor: {
        isDefaultTextStyleProp: true,
        initialize () { this.readOnly ? 'auto' : 'text'; }
      },

      selectionMode: {
        type: 'Enum',
        values: ['none', 'native', 'lively'],
        defaultValue: 'none',
        after: ['document', 'needsDocument', 'showLineNumbers'],
        isStyleProp: true,
        set (mode) {
          if (mode === 'native') {
            if (this.document && !this.readOnly === true) {
              $world.setStatusMessage('Only possible for non-editable texts.');
              return;
            }
            if (this.needsDocument || this.showLineNumbers) {
              // mixing documents with native selection does not work,
              // since it is obstructing the scroll
              if (this.showLineNumbers) this.backedUpSelectionMode = 'native';
              this.selectionMode = 'lively';
              return;
            }
            this.stealFocus = true;
          }
          if (mode === 'lively') {
            if (!this.document && !this.needsDocument) {
              this.selectionMode = 'native';
              return;
            }
            this.stealFocus = false;
          }
          if (mode === 'none') {
            if (this.getProperty('selection') && !this.selection.isEmpty()) this.selection.collapse();
            this.stealFocus = false;
          }
          this.setProperty('selectionMode', mode);
          this.setupSelectionColorCSSRuleForColor(this.selectionColor);
        }
      },

      fontFamily: {
        group: 'text styling',
        type: 'Enum',
        values: availableFonts().map(f => f.name),
        defaultValue: sanitizeFont('IBM Plex Sans'),
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle'],
        set (fontFamily) {
          let sanitizedFontFamily;
          if (fontFamily in config.fonts.genericFonts) sanitizedFontFamily = sanitizeFont(config.fonts.genericFonts[fontFamily]);
          else sanitizedFontFamily = sanitizeFont(fontFamily);

          if (!availableFonts().map(f => sanitizeFont(f.name)).includes(sanitizedFontFamily)) {
            $world.logError(`Invalid Font Name: ${sanitizedFontFamily} on morph ${this.name}!`);
          }
          this.setProperty('fontFamily', sanitizedFontFamily);
          if (this._fontFamilyToRender === sanitizedFontFamily) return;
          const needsFontLoad = !this.fontMetric?.isFontSupported(sanitizedFontFamily, this.fontWeight, this.fontStyle);
          Promise.resolve(needsFontLoad && document.fonts.load(`${this.fontStyle} ${this.fontWeight} 12px ${sanitizedFontFamily}`))
            .then(() => {
              this._fontFamilyToRender = this.fontFamily;
            });
        }
      },

      // This property is the one that is actually used to determine the fontFamily that is rendered.
      // To ensure that no artifacts of the font loading are visible to users, we change the rendered font when the font to be used is actually loaded and thus available for the browser to be used.
      // In order to not break the assumption that morph properties are changed synchronously, we use this internal property so that `fontFamily` is updated immediately.
      _fontFamilyToRender: {
        defaultValue: 'IBM Plex Sans'
      },

      fontSize: {
        group: 'text styling',
        type: 'Number',
        min: 1,
        unit: 'pt',
        defaultValue: 12,
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },

      selectionColor: {
        group: 'text styling',
        type: 'Color',
        defaultValue: Color.rgba(212, 230, 241, 0.8),
        isStyleProp: true,
        doc: 'Changes the color of lively selections.',
        after: ['defaultTextStyle'],
        set (val) {
          this.setupSelectionColorCSSRuleForColor(val);
          this.setProperty('selectionColor', val);
        }
      },

      cursorColor: {
        group: 'text styling',
        type: 'Color',
        isStyleProp: true,
        after: ['defaultTextStyle'],
        defaultValue: Color.black
      },

      dynamicCursorColoring: {
        group: 'text styling',
        type: 'Boolean',
        isStyleProp: true,
        defaultValue: false
      },

      fill: {
        group: 'styling',
        after: ['document'],
        isStyleProp: true,
        defaultValue: Color.transparent
      },

      acceptsDrops: {
        group: 'styling',
        after: ['document'],
        isStyleProp: true,
        defaultValue: false,
        initialize () {
          this.withMetaDo({ metaInteraction: true }, () => {
            this.acceptsDrops = !!this.document;
          });
        }
      },

      fontColor: {
        group: 'text styling',
        type: 'Color',
        defaultValue: Color.black,
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },

      fontWeight: {
        group: 'text styling',
        type: 'Enum',
        values: ['bold', 'bolder', 'light', 'lighter', 'normal'],
        defaultValue: 'normal',
        set (weight) {
          this.setProperty('fontWeight', weight);
          if (this._fontWeightToRender === weight) return;
          // only do this if not already loaded
          const needsFontLoad = !this.fontMetric?.isFontSupported(this.fontFamily, weight, this.fontStyle);
          Promise.resolve(needsFontLoad && document.fonts.load(`${this.fontStyle} ${weight} 12px ${this.fontFamily}`))
            .then(() => this._fontWeightToRender = weight);
        },
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },

      // This property is the one that is actually used to determine the fontWeight that is rendered.
      // To ensure that no artifacts of the font loading are visible to users, we change the rendered font when the font to be used is actually loaded and thus available for the browser to be used.
      // In order to not break the assumption that morph properties are changed synchronously, we use this internal property so that `fontWeight` is updated immediately.
      _fontWeightToRender: {
        defaultValue: 'normal'
      },

      fontStyle: {
        group: 'text styling',
        type: 'Enum',
        values: ['normal', 'italic', 'oblique'],
        set (style) {
          this.setProperty('fontStyle', style);
          if (this._fontStyleToRender === style) return;
          const needsFontLoad = !this.fontMetric?.isFontSupported(this.fontFamily, this.fontWeight, style);
          Promise.resolve(needsFontLoad && document.fonts.load(`${style} ${this.fontWeight} 12px ${this.fontFamily}`))
            .then(() => this._fontStyleToRender = style);
        },
        defaultValue: 'normal',
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },

      // This property is the one that is actually used to determine the fontStyle that is rendered.
      // To ensure that no artifacts of the font loading are visible to users, we change the rendered font when the font to be used is actually loaded and thus available for the browser to be used.
      // In order to not break the assumption that morph properties are changed synchronously, we use this internal property so that `fontStyle` is updated immediately.
      _fontStyleToRender: {
        defaultValue: 'normal'
      },

      textDecoration: {
        group: 'text styling',
        type: 'Enum',
        values: ['none', 'underline'],
        defaultValue: 'none',
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },
      textDecorationColor: {
        group: 'text styling',
        type: 'Color',
        defaultValue: null,
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },
      textOverflow: {
        group: 'text',
        type: 'Enum',
        values: ['clip', 'ellipsis'],
        defaultValue: 'clip',
        isStyleProp: true,
        doc: 'Displays ellipsis for overflowing lines in statically rendered, fixed-width text.'
      },
      textStyleClasses: {
        group: 'text styling',
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },
      backgroundColor: {
        group: 'text styling',
        type: 'Color',
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['defaultTextStyle']
      },
      textAlign: {
        group: 'text styling',
        type: 'Enum',
        values: ['center', 'justify', 'left', 'right'],
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['document', 'defaultTextStyle', 'renderingState']
      },
      lineHeight: {
        group: 'text styling',
        type: 'Number',
        min: 1,
        isFloat: true,
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        defaultValue: 1.4,
        after: ['document', 'defaultTextStyle', 'renderingState']
      },
      letterSpacing: {
        group: 'text styling',
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        defaultValue: 0,
        after: ['document', 'defaultTextStyle', 'renderingState']
      },
      wordSpacing: {
        group: 'text styling',
        isStyleProp: true,
        isDefaultTextStyleProp: true,
        after: ['document', 'defaultTextStyle', 'renderingState']
      },

      lineWrapping: {
        // possible values:
        // no-wrap: no line wrapping, lines are as long as authored
        // by-words: break lines at word boundaries. If not possible break line
        // only-by-words: break lines at word boundaries. If not possible, line will be
        // wider than text
        // by-chars: Break line whenever character sequence reaches text width
        group: 'text',
        type: 'Enum',
        values: ['no-wrap', 'by-words', 'only-by-words', 'by-chars'],
        isStyleProp: true,
        defaultValue: 'no-wrap',
        before: ['extent'],
        after: ['document', 'renderingState'],
        get () {
          if (!this.fixedWidth) return 'no-wrap';
          if (this.owner?.layout?.getResizeWidthPolicyFor?.(this) === 'shrink' && this.getProperty('lineWrapping') === 'no-wrap') return 'by-words';
          return this.getProperty('lineWrapping');
        }
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      // anchors – positions in text that move when text is changed
      anchors: {
        group: 'core',
        defaultValue: [],
        set (anchors) {
          const newAnchors = arr.withoutAll(anchors, this.anchors);
          const toRemove = arr.withoutAll(this.anchors, anchors);
          toRemove.forEach(ea => this.removeAnchor(ea));
          newAnchors.forEach(ea => this.addAnchor(ea));
        }
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      // markers
      markers: {
        renderSynchronously: true,
        group: 'core',
        defaultValue: []
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      // marks
      savedMarks: {
        group: 'core',
        defaultValue: [],
        after: ['anchors'],
        set (val) {
          val = val.map(
            ea =>
              ea.isAnchor ? ea : this.addAnchor({ ...ea, id: 'saved-mark-' + string.newUUID() })
          );
          const toRemove = this.savedMarks.filter(ea => !val.includes(ea));
          if (val > config.text.markStackSize) { toRemove.push(...val.splice(0, val.length - config.text.markStackSize)); }
          toRemove.map(ea => this.removeAnchor(ea));
          return this.setProperty('savedMarks', val);
        }
      },

      activeMarkPosition: {
        group: '_internal',
        after: ['activeMark'],
        derived: true,
        get () {
          const m = this.activeMark;
          return m ? m.position : null;
        }
      },

      activeMark: {
        group: 'core',
        after: ['anchors'],
        set (val) {
          if (val) {
            val = this.addAnchor(
              val.isAnchor ? val : { ...val, id: 'saved-mark-' + string.newUUID() }
            );
          } else {
            const m = this.activeMark;
            if (!this.savedMarks.includes(m)) this.removeAnchor(m);
          }
          this.setProperty('activeMark', val);
        }
      },

      // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
      // plugins
      plugins: {
        group: 'plugins',
        defaultValue: [],
        after: ['value'],
        set (plugins) {
          const prevPlugins = this.getProperty('plugins');
          const removed = arr.withoutAll(prevPlugins, plugins);
          removed.forEach(p => p && this.removePlugin(p));
          plugins.forEach(p => p && this.addPlugin(p));
        }
      },

      editorModeName: {
        group: 'plugins',
        derived: true,
        after: ['plugins'],
        get () {
          const p = this.editorPlugin;
          return p ? p.shortName : null;
        },
        set (nameOrMode) { this.changeEditorMode(nameOrMode); }
      }

    };
  }

  setupSelectionColorCSSRuleForColor (color) {
    if (obj.isNumber(this._ruleIndex)) {
      document.styleSheets[0].deleteRule(this._ruleIndex);
      delete this._ruleIndex;
    }
    if (this.selectionMode === 'native') this._ruleIndex = document.styleSheets[0].insertRule(`#${this.id} > div > .line > span::selection { background: ${color.toCSSString()}; }`, 0);
  }

  renderStyles (styleProps) {
    if (this.document && this.isClip()) {
      styleProps.overflow = 'hidden';
    }
    return styleProps;
  }

  constructor (props = {}) {
    this._initializing = true;
    const {
      position,
      rightCenter,
      leftCenter,
      topCenter,
      bottom,
      top,
      right,
      left,
      bottomCenter,
      bottomLeft,
      bottomRight,
      topRight,
      topLeft,
      center
    } = props;
    super(props);

    this.undoManager.reset();

    // Update position after fit
    if (position !== undefined) this.position = position;
    if (rightCenter !== undefined) this.rightCenter = rightCenter;
    if (leftCenter !== undefined) this.leftCenter = leftCenter;
    if (topCenter !== undefined) this.topCenter = topCenter;
    if (bottom !== undefined) this.bottom = bottom;
    if (top !== undefined) this.top = top;
    if (right !== undefined) this.right = right;
    if (left !== undefined) this.left = left;
    if (bottomCenter !== undefined) this.bottomCenter = bottomCenter;
    if (bottomLeft !== undefined) this.bottomLeft = bottomLeft;
    if (bottomRight !== undefined) this.bottomRight = bottomRight;
    if (topRight !== undefined) this.topRight = topRight;
    if (topLeft !== undefined) this.topLeft = topLeft;
    if (center !== undefined) this.center = center;
    this._initializing = false;
  }

  __deserialize__ (snapshot, objRef, serializedMap, pool) {
    super.__deserialize__(snapshot, objRef, serializedMap, pool);

    this.markers = [];
    this.ensureUndoManager();
    if (snapshot.cachedLineBounds) {
      this._initializedByCachedBounds = snapshot.cachedLineBounds;
    }
    this._isDeserializing = true;
  }

  __after_deserialize__ (snapshot, objRef, pool) {
    super.__after_deserialize__(snapshot, objRef, pool);
    this._isDeserializing = false;
  }

  get __only_serialize__ () {
    return arr.withoutAll(super.__only_serialize__, [
      'document',
      'undoManager',
      'markers',
      'textLayout',
      'embeddedMorphMap',
      this.displacingMorphMap.size ? '' : 'displacingMorphMap'
    ]);
  }

  __additionally_serialize__ (snapshot, objRef, pool, addFn) {
    super.__additionally_serialize__(snapshot, objRef, pool, addFn);
    snapshot.props.selections = {
      key: 'selections',
      verbatim: true,
      value: (this.selection.isMultiSelection
        ? this.selection.ranges
        : [this.selection.range]).map(ea => obj.select(ea, ['start', 'end']))
    };

    // filter the anchors
    if (snapshot.props.anchors && this.selection.isEmpty()) {
      snapshot.props.anchors.value = snapshot.props.anchors.value.filter(ref => {
        return !ref.id?.includes('selection-');
      });
    }

    snapshot.props.textAndAttributes = {
      key: 'textAndAttributes',
      value: this.textAndAttributes.map(m => {
        if (!m) return m;
        if (m.isMorph) return pool.ref(m).asRefForSerializedObjMap();
        if (obj.isObject(m)) {
          const bindings = {};
          const exprs = {};
          let stringified = JSON.stringify(m, (k, v) => {
            if (v && v.__serialize__) {
              v = v.__serialize__();
              const uuid = string.newUUID();
              exprs[uuid] = v.__expr__;
              Object.assign(bindings, v.bindings);
              return uuid;
            }
            return v;
          });
          for (let key in exprs) {
            stringified = stringified.replace(JSON.stringify(key), exprs[key]);
          }
          return pool.expressionSerializer.exprStringEncode({
            __expr__: `(${stringified})`, // incorporate the bindings of each of the sub expressions
            bindings
          });
        }
        return m;
      })
    };

    if (this.document) {
      const cachedLineBounds = [];
      for (const line of this.document.lines) {
        // line = this.document.lines[810]
        const lineBounds = this.textLayout.lineCharBoundsCache.get(line);
        if (!lineBounds) continue;
        const compactBounds = [];
        let prevRect;
        let sameRectCount = 0;
        if (lineBounds) {
          for (const charBounds of lineBounds) {
            if (prevRect) {
              if (num.roundTo(prevRect.width, 0.001) === num.roundTo(charBounds.width || 0, 0.001) && charBounds.height === prevRect.height) {
                sameRectCount++;
                continue;
              }
              compactBounds.push([sameRectCount, num.roundTo(prevRect.width || 0, 0.001), prevRect.height || 0]);
            }
            sameRectCount = 1;
            prevRect = charBounds;
          }
        }
        if (prevRect) compactBounds.push([sameRectCount, num.roundTo(prevRect.width || 0, 0.001), prevRect.height || 0]);
        cachedLineBounds.push([line.row, compactBounds.flat()]);
      }

      snapshot.cachedLineBounds = cachedLineBounds;
    }
  }

  /**
   * Returns all used font configurations of this text morph as an deduplicated array.
   * The elements of this array will be css font strings (https://developer.mozilla.org/en-US/docs/Web/CSS/font).
   */
  usedFonts () {
    return arr.uniq(this.textAndAttributes.map((attr, i) => {
      if (i % 2) {
        let fontWeight = attr?.fontWeight || String(this.fontWeight);
        if (String(fontWeight).endsWith('0') || ['normal', 'bold', 'lighter', 'bolder'].includes(fontWeight)) undefined;
        else fontWeight = fontWeightNameToNumeric().get(fontWeight);
        return {
          fontStyle: (attr && attr.fontStyle) || this.fontStyle,
          fontVariant: 'normal',
          fontWeight: fontWeight,
          fontStretch: 'normal',
          fontSize: (attr && attr.fontSize) || this.fontSize || '12',
          lineHeight: (attr && attr.lineHeight) || this.lineHeight,
          // Although we do not officially support it, this code can handle `fontFamily` values enumerating multiple fonts with comman.
          // Otherwise, old components could nuke the whole session.
          fontFamily: ((attr && attr.fontFamily) || this.fontFamily).split(',')[0]
        };
      }
    }).filter(Boolean).map(fontObj => '' + fontObj.fontStyle + ' ' + fontObj.fontVariant + ' ' + fontObj.fontWeight + ' ' + fontObj.fontStretch + ' ' + (String(fontObj.fontSize).includes('%') ? fontObj.fontSize : fontObj.fontSize + 'px') + ' /' + fontObj.lineHeight + ' ' + fontObj.fontFamily));
  }

  allFontsLoaded () {
    if (this._allFontsLoaded) return true;
    // cache the result for as long as the font properties are not reset
    const fm = this.fontMetric;
    this._allFontsLoaded = this.usedFonts().every(fontString => fm.supportedFontCache.has(fontString) || (document.LIVELY_FONTS_LOADED && document.fonts.check(fontString) && !!fm.supportedFontCache.add(fontString)));
    return this._allFontsLoaded;
  }

  async whenFontLoaded () {
    if (this.allFontsLoaded()) return true;
    const usedFonts = this.usedFonts();
    const success = await Promise.all(usedFonts.map(fontString => this.fontMetric.supportedFontCache.has(fontString) || document.fonts.load(fontString)));
    if (success) usedFonts.forEach(fontString => this.fontMetric.supportedFontCache.add(fontString));
    return success;
  }

  spec (skipIfUnchangedFromDefault) {
    const spec = super.spec(skipIfUnchangedFromDefault);
    spec.textString = this.textString;
    if (this.tmpEdit) {
      spec.readOnly = this.prevReadOnly;
      spec.reactsToPointer = this.prevReactsToPointer;
      if (skipIfUnchangedFromDefault && spec.readOnly === true) {
        delete spec.readOnly;
      }
    }
    if (this.backedUpSelectionMode && spec.selectionMode) {
      spec.selectionMode = this.backedUpSelectionMode;
      if (skipIfUnchangedFromDefault && spec.selectionMode === 'none') {
        delete spec.selectionMode;
      }
    }
    if (this.backedUpNativeCursor && spec.nativeCursor) {
      spec.nativeCursor = this.backedUpNativeCursor;
      if (skipIfUnchangedFromDefault && spec.nativeCursor === 'auto') {
        delete spec.nativeCursor;
      }
    }
    return obj.dissoc(spec, [
      'anchors', 'embeddedMorphMap', 'plugins', 'savedMarks', 'textLayout', 'textRenderer',
      'renderingState', 'undoManager', 'metadata', 'document', 'displacingMorphMap'
    ]);
  }

  get isText () {
    return true;
  }

  get isLabel () {
    return !this.document;
  }

  makeDirty () {
    if (this._positioningSubmorph) return;
    this.renderingState.needsRemeasure = true;
    super.makeDirty();
  }

  requestTextLayoutMeasuring () {
    this.renderingState.needsRemeasure = true;
    if (this.document || this.renderingState.needsScrollLayerRemoved) this.renderingState.renderedTextAndAttributes = null;
  }

  static icon (iconName, props = { prefix: '', suffix: '' }) {
    return Icon.makeLabel(iconName, props);
  }

  onChange (change) {
    const { prop, selector, meta } = change;
    // Layout changes the text's extent and position, not its unwrapped width.
    if (!['extent', 'position', 'scroll'].includes(prop)) {
      this.env.renderer?._intrinsicTextWidths?.delete(this);
    }
    const wraps = this.lineWrapping !== 'no-wrap';
    let textChange = false;
    let viewChange = false;
    let softLayoutChange = false;
    let hardLayoutChange = false;
    let enforceFit = false;
    // let displacementChange = false;

    if (selector) {
      textChange = selector === 'replace';
      if (textChange) delete this.renderingState.cachedStaticLines;
      if (textChange && (!this.fixedHeight || !this.fixedWidth)) { enforceFit = true; }
      hardLayoutChange = selector === 'addTextAttribute';
      if (textChange || hardLayoutChange) delete this._allFontsLoaded;
      // displacementChange = !this._displacing && textChange;
    } else {
      switch (prop) {
        case 'scroll': viewChange = true; break;
        case 'extent':
          const delta = change.prevValue.subPt(change.value);
          const resizedHorizontally = delta.x !== 0;
          const resizedVertically = delta.y !== 0;
          const horizontalRefitNeeded = !this.fixedWidth && resizedHorizontally;
          const verticalRefitNeeded = !this.fixedHeight && resizedVertically;
          softLayoutChange = this.fixedWidth && this.lineWrapping !== 'no-wrap' && resizedHorizontally;
          enforceFit = softLayoutChange || (horizontalRefitNeeded || verticalRefitNeeded);
          if (softLayoutChange) {
            this.requestTextLayoutMeasuring();
          }
          viewChange = true;
          break;
        case 'wordSpacing':
        case 'letterSpacing':
        case 'tabWidth': if (wraps) hardLayoutChange = true; break;
        case 'fontFamily':
          delete this._allFontsLoaded;
        case 'fontSize':
        case 'lineHeight':
        case 'textAlign':
        case 'fontWeight':
          delete this._allFontsLoaded;
        case 'fontStyle':
          delete this._allFontsLoaded;
        case 'textStyleClasses':
        case 'fixedWidth':
          hardLayoutChange = change.prevValue !== change.value;
          break;
        case 'lineWrapping':
        case 'showLineNumbers': hardLayoutChange = true; break;
        case 'borderWidth':
          this.renderingState.cursorChange = true;
        case 'fixedHeight':
          softLayoutChange = change.prevValue !== change.value;
          break;
        case 'padding': softLayoutChange = true; break;
      }
    }

    super.onChange(change);

    const updateTextEngine = () => {
      this._textChange = true;

      if (this.document && (hardLayoutChange ||
          enforceFit ||
          (softLayoutChange && !meta.styleSheetChange))) {
        this.invalidateTextLayout(
          hardLayoutChange || softLayoutChange /* reset char bounds */,
          hardLayoutChange /* reset line heights */);
      }

      if (softLayoutChange || hardLayoutChange || textChange) {
        // instead of just marking them as estimated, check if this morph can
        // be measured via canvas and if so, directly measure all visible lines now
        if (this.document && this.world()) this.document.lines.forEach(l => l.hasEstimatedExtent = true);
        if (this.document && this.canBeMeasuredViaCanvas) {
          for (let line of arr.sortBy(this.whatsVisible.lines, line => -line.width)) {
            this.env.renderer.updateLineHeightOfNode(this, line);
          }
        }
      }

      if (enforceFit) {
        if (this.allFontsLoaded()) this.fit();
        else this.whenFontLoaded().then(() => this.fit());
      }

      // if (displacementChange) {
      //   this.displacingMorphMap.forEach((_, m) => {
      //     this.updateTextDisplacementFor(m);
      //   });
      // }

      if (textChange) signal(this, 'textChange', change);
      if (viewChange) signal(this, 'viewChange', change);
      this._textChange = false;
    };

    // if there is an animation in progress, we need to wait until that
    // is finished animating, so that our dom measurement is not fucked up.
    if (meta?.animation) { promise.delay(meta.animation.duration).then(updateTextEngine); } else {
      this.ownerChain().every(m => m.visible) && updateTextEngine();
    }
  }

  async onSubmorphChange (change, submorph) {
    if (change.prop !== 'position' && this.embeddedMorphMap.has(submorph)) this.env.renderer?._intrinsicTextWidths?.delete(this);
    if (change.meta && change.meta.styleSheetChange) return;
    super.onSubmorphChange(change, submorph);
    if (change.meta?.animation) {
      await change.meta.animation.asPromise();
    }
    if (this._textChange || this._positioningSubmorph === submorph) {
      return;
    }
    const { prop } = change;
    const isGeometricTransform = prop === 'position' ||
                               prop === 'extent' ||
                               prop === 'scale' ||
                               prop === 'rotation' ||
                               prop === 'origin';

    // update the displacement shape if the bounds of a displacing morph changed
    if (this.displacingMorphMap.get(submorph) &&
        isGeometricTransform) {
      [...this.displacingMorphMap.keys()]
        .filter(m => m.top >= submorph.top)
        .forEach(m => {
          this._intersectionShapeCache && this._intersectionShapeCache.delete(m);
          this.updateTextDisplacementFor(m);
        });
    }

    const { anchor: submorphAnchor } = this.embeddedMorphMap.get(submorph) || {};
    if (this.embeddedMorphMap.has(submorph) &&
        isGeometricTransform) {
      if (prop === 'position') {
        // embedded morphs are fixed, so we just revert the position and are done
        if (submorphAnchor) {
          this._positioningSubmorph = submorph;
          submorph.position = change.prevValue;
          this._positioningSubmorph = null;
        }
        return;
      }
      if (submorphAnchor) {
        const line = this.document.getLine(submorphAnchor.position.row);
        this.textLayout.resetLineCharBoundsCacheOfLine(line);
        line.hasEstimatedExtent = true;
        // Inline styling already reflows the live line; rebuilding it reloads iframes.
        this.renderingState.renderedTextAndAttributes = null;
      } else {
        this.renderingState.needsRemeasure = true;
        delete this._cachedBounds;
      }
      this.makeDirty();
    }
  }

  removeMorph (morph, invalidateTextLayout = true) {
    const { embeddedMorphMap, displacingMorphMap, textAndAttributes } = this;
    if (displacingMorphMap && displacingMorphMap.has(morph)) {
      this.toggleTextWrappingAround(morph, false);
    }
    if (!this.document) {
      const idx = textAndAttributes.findIndex(m => m === morph);
      if (idx !== -1) {
        const removeCount = idx !== textAndAttributes.length - 1 ? 2 : 1;
        const next = textAndAttributes.slice();
        next.splice(idx, removeCount);
        this.textAndAttributes = next;
      }
    }
    if (embeddedMorphMap && embeddedMorphMap.has(morph)) {
      const { anchor } = embeddedMorphMap.get(morph);
      if (anchor) {
        const { position: { row, column } } = anchor;
        this.replace({ start: { row, column }, end: { row, column: column + 1 } }, [],
          true, invalidateTextLayout);
        this.replace;
      }
      embeddedMorphMap.delete(morph);
    }
    return super.removeMorph(morph);
  }

  toggleTextWrappingAround (submorph, wrapActive) {
    /*
      There are three ways to embedd morphs into a text morph:
      1.- the plain submorph, where the submorph floats above the text
      2.- the embedded morph, where the submorph is inline with the text, treated like
          another character
      3.- plain submorphs that wrap the text of the text morph depending
          on their shape (float around)
      This function is for toggling the 3rd way on a given submorph.
      If the given submorph is found to be currently inline with the text,
      it is removed from the text and added again as a plain submorph with
      wrapping enabled/disabled;
    */
    if (wrapActive) {
      if (this.displacingMorphMap.has(submorph)) return;
      if (this.embeddedMorphMap.has(submorph)) {
        this.addMorph(submorph.remove());
      }
      this.displacingMorphMap.set(submorph, []);
      this.updateTextDisplacementFor(submorph);
    } else {
      const displacementMorphs = this.displacingMorphMap.get(submorph);
      if (displacementMorphs) {
        this._displacing = true;
        displacementMorphs.forEach(dm => this.removeMorph(dm));
        this._displacing = false;
        this.displacingMorphMap.delete(submorph);
      }
    }
  }

  updateTextDisplacementFor (submorph) {
    if (this._displacing) return;
    this._displacing = true;
    const morphs = this.displacingMorphMap.get(submorph);
    const rects = this.computeDisplacementRectsFor(submorph).values();
    const curr = [];

    morphs.forEach(m => this.removeMorph(m, false));
    this.textLayout.resetLineCharBoundsCacheOfRange(this, submorph._displacementRange);
    let prevTop;
    for (const bounds of rects) {
      const m = morphs.shift() || morph({
        visible: true,
        reactsToPointer: false,
        isDisplacementMorph: true
      });
      const pos = this.textLayout.textPositionFromPoint(this, bounds.leftCenter());
      m.setBounds(bounds);
      this.insertText([m, {}], pos);
      this.renderingState.needsFit = false;
      if (prevTop === m.top) {
        m.remove();
        continue;
      }
      prevTop = m.top;
      curr.push(m);
    }
    morphs.forEach(m => this.removeMorph(m, false));
    this.displacingMorphMap.set(submorph, curr);
    this._displacing = false;
  }

  computeDisplacementRectsFor (submorph) {
    // check what line ranges are overlapped by the morph
    const tl = this.textLayout;
    const startPos = tl.textPositionFromPoint(this, submorph.topLeft);
    const endPos = tl.textPositionFromPoint(this, submorph.bottomLeft);
    const lineRanges = [];
    const bufferDist = 15;
    const computeIntersectionShape = (submorph) => {
      if (submorph.isPath) {
        return Shapes.path(getSvgVertices(submorph.vertices));
      } else if (getClassName(submorph) === 'Ellipse') {
        return Shapes.ellipse(
          submorph.center.x,
          submorph.center.y,
          submorph.width / 2,
          submorph.height / 2);
      } else {
        return Shapes.rectangle(
          submorph.left, submorph.top,
          submorph.width, submorph.height);
      }
    };

    submorph._displacementRange = Range.fromPositions(startPos, endPos);

    for (let row = startPos.row; row < endPos.row + 1; row++) {
      lineRanges.push(...tl.rangesOfWrappedLine(this, row));
    }
    if (!this._intersectionShapeCache) this._intersectionShapeCache = new Map();
    const hit = this._intersectionShapeCache.get(submorph);
    const intersectionShape = hit || computeIntersectionShape(submorph);
    this._intersectionShapeCache.set(submorph, intersectionShape);

    const width = this.width; const extrusionMap = new Map();
    for (const r of lineRanges) {
      const { height, y } = tl.computeMaxBoundsForLineSelection(this, r);
      const lineRect = Shapes.rectangle(width, height, 0, y);
      const is = Intersection.intersect(lineRect, intersectionShape);
      if (is.points.length < 1) continue;
      const displacementRect = Rectangle.unionPts(is.points.map(Point.fromLiteral));
      displacementRect.y = y;
      displacementRect.height = height;
      displacementRect.x -= bufferDist;
      displacementRect.width += 2 * bufferDist;
      extrusionMap.set(r, displacementRect);
    }
    return extrusionMap;
  }

  rejectsInput () {
    return this.readOnly; /* || !this.isFocused() */
  }

  /** A null range preflights a whole-value assignment before its individual edits. */
  isTextChangeAllowed (range, replacement) {
    return (this.plugins || []).every(plugin => {
      if (typeof plugin?.isTextChangeAllowed !== 'function') return true;
      if (!range) {
        range = this.documentRange;
        if (!this.document) {
          const { ranges } = textAndAttributesWithSubRanges(range.start, this.textAndAttributes);
          range.end = arr.last(ranges)?.end || range.start;
        }
      }
      return plugin.isTextChangeAllowed(range, replacement) !== false;
    });
  }

  addAnchor (anchor) {
    if (!anchor) return;

    if (typeof anchor === 'string') {
      anchor = { id: anchor, row: 0, column: 0 };
    }

    if (!anchor.isAnchor) {
      const { id, column, row, insertBehavior } = anchor;
      anchor = new Anchor(
        id,
        typeof row === 'number' && typeof column === 'number' ? { row, column } : undefined,
        insertBehavior || 'move'
      );
    }

    const existing = anchor.id && this.anchors.find(ea => ea.id === anchor.id);
    if (existing) return Object.assign(existing, anchor);

    this.anchors.push(anchor);
    return anchor;
  }

  removeAnchor (anchor) {
    // anchor can be anchor object or anchor id (string)
    const { anchors } = this; let removed;
    for (let i = anchors.length; i--;) {
      const a = anchors[i];
      if (a.id === anchor || a === anchor) {
        removed = a;
        anchors.splice(i, 1);
      }
    }
    return removed;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // markers, text ranges with styles that are rendered over/below the text and
  // do not influence the text appearance themselves
  addMarker (marker) {
    // id, range, style
    this.removeMarker(marker.id);
    this.markers.push(marker);
    this.makeDirty();
    return marker;
  }

  removeMarker (marker) {
    const id = typeof marker === 'string' ? marker : marker.id;
    this.markers = this.markers.filter(ea => ea.id !== id);
    this.makeDirty();
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // marks: text position that are saved and can be retrieved
  // the activeMark affects movement commands: when it's active movement will
  // select

  saveMark (p = this.cursorPosition, activate) {
    const prevMark = this.activeMark;
    if (prevMark && prevMark !== p && !prevMark.equalsPosition(p)) { this.savedMarks = this.savedMarks.concat(prevMark); }
    if (activate) this.activeMark = p;
    else this.savedMarks = this.savedMarks.concat(p);
  }

  saveActiveMarkAndDeactivate () {
    const m = this.activeMark;
    if (m) {
      this.saveMark(m);
      this.activeMark = null;
    }
  }

  popSavedMark () {
    const mark = this.activeMark;
    if (mark) {
      this.activeMark = null;
      return mark;
    }
    const last = arr.last(this.savedMarks);
    this.savedMarks = this.savedMarks.slice(0, -1);
    return last;
  }

  get lastSavedMark () {
    return this.activeMark || arr.last(this.savedMarks);
  }

  savedMarkForSelection (replacement) {
    // find the mark in $emacsMarkRing corresponding to the current
    // selection
    const { selection: sel, savedMarks } = this;
    const multiRangeLength = this.multiSelect ? this.multiSelect.getAllRanges().length : 1;
    const selIndex = sel.index || 0;
    const markIndex = savedMarks.length - (multiRangeLength - selIndex);
    const lastMark = savedMarks[markIndex] || sel.anchor;
    if (replacement && 'row' in replacement && 'column' in replacement) {
      this.savedMarks = savedMarks
        .slice(0, markIndex)
        .concat(replacement)
        .concat(savedMarks.slice(markIndex + 1));
    }
    return lastMark;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // plugins: objects that can attach/detach to/from text objects and react to
  // text changes as well as modify text however they see fit

  addPlugin (plugin) {
    if (!this.plugins.includes(plugin)) {
      this.plugins.push(plugin);
      this._cachedKeyhandlers = null;
      typeof plugin.attach === 'function' && plugin.attach(this);
    }
    return plugin;
  }

  removePlugin (plugin) {
    if (!this.plugins.includes(plugin)) return false;
    this._cachedKeyhandlers = null;
    arr.remove(this.plugins, plugin);
    typeof plugin.detach === 'function' && plugin.detach(this);
    return true;
  }

  pluginCollect (method, result = []) {
    this.plugins.forEach(p => typeof p[method] === 'function' && (result = p[method](result)));
    return result;
  }

  pluginInvokeFirst (method, ...args) {
    const plugin = this.pluginFind(p => typeof p[method] === 'function');
    return plugin ? plugin[method](...args) : undefined;
  }

  pluginFind (iterator) {
    return this.plugins.slice().reverse().find(iterator);
  }

  get editorPlugin () {
    return this.pluginFind(ea => ea.isEditorPlugin);
  }

  async lookupEditorPluginNamed (modeName) {
    // let modeName = "js"
    modeName = config.ide.modes.aliases[modeName] || modeName;
    const isAbsURL = /^[^:\\]+:\/\//.test(modeName);
    const url = isAbsURL ? modeName : `lively.ide/${modeName}/editor-plugin.js`;
    if (!await lively.modules.doesModuleExist(url)) return null;
    const { default: Mode } = await lively.modules.module(url).load();
    return Mode;
  }

  async changeEditorMode (nameOrMode) {
    // let nameOrMode = "js"

    const pluginsWithoutModes = this.plugins.filter(ea => !ea.isEditorPlugin);

    if (!nameOrMode) {
      // disbale
      this.plugins = pluginsWithoutModes;
      return null;
    }

    if (typeof nameOrMode === 'string') {
      const Mode = await this.lookupEditorPluginNamed(nameOrMode);
      if (!Mode) throw new Error(`Cannot find editor mode ${nameOrMode}`);
      nameOrMode = new Mode(config.codeEditor.defaultTheme);
      if (this.evalEnvironment) nameOrMode.evalEnvironment = this.evalEnvironment;
    }

    this.plugins = pluginsWithoutModes.concat(nameOrMode);
    return nameOrMode;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  invalidateTextLayout (resetCharBoundsCache = false, resetLineHeights = false) {
    const rs = this.renderingState;
    if (!this.fixedWidth || !this.fixedHeight) rs.needsFit = true;
    const tl = this.textLayout;
    if (tl) {
      if (resetCharBoundsCache) tl.resetLineCharBoundsCache(this);
      tl.estimateLineExtents(this, resetLineHeights);
    }
  }

  textBounds () {
    if (this.document) {
      return this.measureDynamicTextBounds();
    } else { // label mode
      return this.measureStaticTextBounds();
    }
  }

  measureDynamicTextBounds () {
    if (!this.env.renderer.getNodeForMorph(this)) this.env.renderer.renderMorph(this);

    return this.textLayout.textBounds(this);
  }

  measureStaticTextBounds () {
    return this.env.renderer.measureStaticTextBoundsFor(this);
  }

  defaultCharExtent () { return this.textLayout.defaultCharExtent(this); }

  get lineNumberGutterWidth () {
    if (!this.showLineNumbers || !this.document) return 0;
    const digits = Math.max(2, String(this.document.rowCount).length);
    return Math.ceil(this.fontMetric.sizeFor(this.defaultTextStyle, '8'.repeat(digits), true).width) + 12;
  }

  get textPadding () {
    const padding = this.padding;
    const gutterWidth = this.lineNumberGutterWidth;
    return gutterWidth
      ? Rectangle.inset(padding.left() + gutterWidth, padding.top(), padding.right(), padding.bottom())
      : padding;
  }

  get scrollExtent () {
    let domExtent;
    if (!this.document && !this.renderingState.scrollLayer && ['auto', 'scroll'].includes(this.clipMode)) {
      const node = this.env.renderer?.getNodeForMorph(this);
      const clientWidth = node?.isConnected ? node.clientWidth : 0;
      const clientHeight = clientWidth ? node.clientHeight : 0;
      if (clientWidth && clientHeight) {
        domExtent = this.extent.addXY(node.scrollWidth - clientWidth, node.scrollHeight - clientHeight);
        if (!this.renderingState.needsRemeasure &&
            this.renderingState.renderedTextAndAttributes === this.textAndAttributes) return domExtent;
      }
    }
    // rms: See: morph>>scrollExtent
    const modelExtent = this.textBounds()
      .extent()
      .addPt(this.textPadding.topLeft())
      .addPt(this.textPadding.bottomRight())
      .addPt(this.scrollbarOffset)
      .maxPt(super.scrollExtent);
    return domExtent ? domExtent.maxPt(modelExtent) : modelExtent;
  }

  get scrollbarVisible () {
    if (!this.document && !this.renderingState.scrollLayer && !this.hideScrollbars && this.clipMode === 'auto') {
      const node = this.env.renderer?.getNodeForMorph(this);
      const clientWidth = node?.isConnected ? node.clientWidth : 0;
      const clientHeight = clientWidth ? node.clientHeight : 0;
      if (clientWidth && clientHeight) {
        return { horizontal: node.scrollWidth > clientWidth, vertical: node.scrollHeight > clientHeight };
      }
    }
    return super.scrollbarVisible;
  }

  get commands () {
    if (!(this.document && this.textLayout)) return [editingCommand];
    return this.pluginCollect('getCommands', (this._commands || []).concat(textCommands).concat([editingCommand]));
  }

  execCommand (commandOrName, args, count, evt) {
    const { command } = this.lookupCommand(commandOrName) || {};
    if (!command) return undefined;

    const multiSelect = this.inMultiSelectMode();
    const multiSelectAction = command.hasOwnProperty('multiSelectAction')
      ? command.multiSelectAction
      : 'forEach';

    // first we deal with multi select, if the command doesn't handle it
    // itsself. From inside here we just set the selection to each range in the
    // multi selection and then let the comand run normally
    if (multiSelect && multiSelectAction === 'forEach') {
      const origSelection = this.selection;
      const selections = this.selection.selections.slice().reverse();
      this.selection = selections[0];
      this._multiSelection = origSelection;
      let result;
      try {
        result = this.execCommand(commandOrName, args, count, evt);
      } catch (err) {
        this.selection = origSelection;
        this._multiSelection = null;
        this.selection.mergeSelections();
        throw err;
      }

      if (!result) return result;
      const results = [result];

      if (typeof result.then === 'function' && typeof result.catch === 'function') {
        return promise.finally(
          promise
            .chain(
              [() => result].concat(
                selections.slice(1).map(sel => () => {
                  this.selection = sel;
                  return Promise.resolve(
                    this.execCommand(commandOrName, args, count, evt)
                  ).then(result => results.push(result));
                })
              )
            )
            .then(() => results),
          () => {
            this.selection = origSelection;
            this._multiSelection = null;
            this.selection.mergeSelections();
          }
        );
      } else {
        try {
          for (const sel of selections.slice(1)) {
            this.selection = sel;
            results.push(this.execCommand(commandOrName, args, count, evt));
          }
        } finally {
          this.selection = origSelection;
          this._multiSelection = null;
          this.selection.mergeSelections();
        }
        return results;
      }
    }

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
    // Here we know that we don't have to deal with multi select and directly
    // call the command handler

    let result = this.commandHandler.exec(commandOrName, this, args, count, evt);

    if (result) {
      if (typeof result.then === 'function' && typeof result.catch === 'function') { result.then(() => cleanupScroll(this)); } else cleanupScroll(this); // eslint-disable-line no-use-before-define
    }

    return result;

    function cleanupScroll (morph) {
      const scrollCursorIntoView = command.hasOwnProperty('scrollCursorIntoView')
        ? command.scrollCursorIntoView
        : true;
      if (scrollCursorIntoView) {
        fun.debounceNamed('execCommand-scrollCursorIntoView-' + morph.id, 1, () =>
          morph.scrollCursorIntoView()
        )();
      }
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // document changes

  changeDocument (doc, resetStyle = false) {
    let defaultTextStyle;
    if (this.document) defaultTextStyle = this.defaultTextStyle;
    else resetStyle = false;
    delete this.renderingState.cachedStaticLines;
    delete this._documentBackup;
    delete this._documentBackupEndPosition;
    this.document = doc;
    this.document.lines.forEach(line => line.lineNeedsRerender = true);
    this.textLayout.reset();
    if (resetStyle) this.defaultTextStyle = defaultTextStyle;
    this.makeDirty();
    this.consistencyCheck();
  }

  textInRange (range) {
    return this.document.textInRange(range);
  }

  charRight ({ row, column } = this.cursorPosition) {
    return this.getLine(row).slice(column, column + 1);
  }

  charLeft ({ row, column } = this.cursorPosition) {
    return this.getLine(row).slice(column - 1, column);
  }

  indexToPosition (index) {
    return this.document.indexToPosition(index);
  }

  positionToIndex (position) {
    return this.document.positionToIndex(position);
  }

  getVisibleLine (row = this.cursorPosition.row) {
    return this.textLayout.wrappedLines(this)[row].text;
  }

  isLineVisible (row = this.cursorPosition.row) {
    return this.textLayout.isLineVisible(this, row);
  }

  isLineFullyVisible (row = this.cursorPosition.row) {
    return this.textLayout.isLineFullyVisible(this, row);
  }

  getLine (row = this.cursorPosition.row) {
    return this.document.getLineString(row);
  }

  lineCount () {
    return this.document.rowCount;
  }

  isLineEmpty (row) {
    return !this.getLine(row).trim();
  }

  isAtLineEnd (pos = this.cursorPosition) {
    const line = this.getLine(pos.row);
    return pos.column === line.length;
  }

  wordsOfLine (row = this.cursorPosition.row) {
    return this.document.wordsOfLine(row);
  }

  wordAt (pos = this.cursorPosition) {
    return this.document.wordAt(pos);
  }

  wordLeft (pos = this.cursorPosition) {
    return this.document.wordLeft(pos);
  }

  wordRight (pos = this.cursorPosition) {
    return this.document.wordRight(pos);
  }

  lineRange (row = this.cursorPosition.row, ignoreLeadingWhitespace = true) {
    if (typeof row !== 'number') this.cursorPosition.row;
    const line = this.getLine(row);
    const range = { start: { column: 0, row }, end: { column: line.length, row } };
    const leadingSpace = line.match(/^\s*/);
    if (leadingSpace[0].length && ignoreLeadingWhitespace) { range.start.column += leadingSpace[0].length; }
    return new Range(range);
  }

  screenLineRange (pos = this.cursorPosition, ignoreLeadingWhitespace = true) {
    return this.textLayout.screenLineRange(this, pos, ignoreLeadingWhitespace);
  }

  insertTextAndSelect (text, pos = null) {
    text = String(text);
    if (pos) this.selection.range = this.insertText(text, pos);
    else this.selection.text = text;
  }

  append (text) {
    return this.saveExcursion(() => this.insertText(text, this.documentEndPosition));
  }

  insertText (
    textOrtextAndAttributes,
    pos = this.cursorPosition,
    extendTextAttributes = true,
    invalidateTextLayout = true
  ) {
    return this.replace(
      { start: pos, end: pos },
      textOrtextAndAttributes,
      extendTextAttributes,
      invalidateTextLayout);
  }

  deleteText (range, invalidateTextLayout = true) {
    const removedTextAndAttributes = this.textAndAttributesInRange(range);
    this.replace(range, [], false, invalidateTextLayout);
    return removedTextAndAttributes;
  }

  replace (
    range,
    textOrtextAndAttributes,
    extendTextAttributes = true,
    invalidateTextLayout = true,
    undoGroup = true,
    consistencyCheck = true
  ) {
    range = range.isRange ? range : new Range(range);
    if (!this.isTextChangeAllowed(range, textOrtextAndAttributes)) {
      if (this.env.changeManager._textCaptureActive) throw new Error('Text change rejected by a text plugin');
      return Range.at(range.start);
    }
    if (this.env.changeManager._textCaptureActive) {
      return this.env.changeManager._replaceText(this, range.toLiteral(), textOrtextAndAttributes, { extendTextAttributes, invalidateTextLayout, consistencyCheck });
    }
    const prevTextAndAttributes = this.env.changeManager.hasCommittedListenerFor(this)
      ? this.textAndAttributes : null;
    // convert insertion into text and attibutes
    const textAndAttributes = typeof textOrtextAndAttributes === 'string'
      ? [textOrtextAndAttributes, null]
      : Array.isArray(textOrtextAndAttributes)
        ? textOrtextAndAttributes
        : [String(textOrtextAndAttributes || ''), null];

    const nothingToInsert =
      !textAndAttributes.length || (textAndAttributes.length === 2 && !textAndAttributes[0]);
    const nothingToDelete = range.isEmpty();

    if (nothingToInsert && nothingToDelete) return range;

    let attrToExtend;
    if (extendTextAttributes) {
      attrToExtend = this.textAttributeAt({
        row: range.start.row,
        column: range.start.column - (range.start.column > 0 ? 1 : 0)
      });
    }

    const morphsInAddedText = [];
    for (let i = 0; i < textAndAttributes.length; i = i + 2) {
      const content = textAndAttributes[i];
      if (!content) break;
      const attrs = textAndAttributes[i + 1];
      if (content.isMorph) morphsInAddedText.push(content);
      if (attrToExtend) textAndAttributes[i + 1] = { ...attrToExtend, ...attrs };
    }

    undoGroup && this.undoManager.undoStart(this, 'replace');

    const removedTextAndAttributes = this.textAndAttributesInRange(range);
    const { inserted: insertedRange } = this.document.replace(
      range,
      textAndAttributes,
      this.debug && this.debugHelper(this.debug));

    this.addMethodCallChangeDoing(
      {
        target: this,
        selector: 'replace',
        args: [range, textAndAttributes],
        meta: prevTextAndAttributes ? { prevTextAndAttributes } : {},
        undo: {
          target: this,
          selector: 'replace',
          args: [insertedRange, removedTextAndAttributes, false]
        }
      },
      () => {
        if (invalidateTextLayout) {
          this.invalidateTextLayout(false, false);
          this.textLayout.resetLineCharBoundsCacheOfRange(this, insertedRange);
        }
        if (!eqPosition(range.end, insertedRange.end)) {
          if (lessPosition(insertedRange.end, range.end)) {
            const [removedRange] = new Range(range).subtract(insertedRange);
            this.anchors.forEach(ea => ea.onDelete(removedRange));
          } else {
            const [addedRange] = new Range(insertedRange).subtract(range);
            this.anchors.forEach(ea => ea.onInsert(addedRange));
          }
          // When auto multi select commands run, we replace the actual selection
          // with individual normal selections
          if (this.selectable) {
            if (this._multiSelection) this._multiSelection.updateFromAnchors();
            else if (this.getProperty('selection')) {
              this.selection.updateFromAnchors();
            }
          }
        }

        this._updateEmbeddedMorphsDuringReplace(
          morphsInAddedText,
          insertedRange,
          textAndAttributes,
          removedTextAndAttributes);

        if (consistencyCheck) { this.consistencyCheck(); }
      });

    undoGroup && this.undoManager.undoStop();

    return insertedRange;
  }

  _updateEmbeddedMorphsDuringReplace (
    morphsInAddedText,
    insertedRange,
    newTextAndAttributes,
    removedTextAndAttributes
  ) {
    const { embeddedMorphMap } = this;
    for (let i = 0; i < removedTextAndAttributes.length; i = i + 2) {
      const content = removedTextAndAttributes[i];
      if (content && content.isMorph && !morphsInAddedText.includes(content)) {
        if (embeddedMorphMap) {
          const existing = embeddedMorphMap.get(content);
          if (existing && existing.anchor) {
            this.removeAnchor(existing.anchor);
            disconnect(existing.anchor, 'position', content, 'position');
          }
          embeddedMorphMap.delete(content);
        }
        if (content.owner === this) content.remove();
      }
    }
    if (morphsInAddedText.length) {
      const { ranges, textAndAttributes } = textAndAttributesWithSubRanges(
        insertedRange.start,
        newTextAndAttributes
      );

      for (let i = 0; i < ranges.length; i++) {
        const morph = textAndAttributes[i * 2];
        if (!morph.isMorph) continue;
        console.assert(morphsInAddedText.includes(morph), '????');
        const { start } = ranges[i];

        if (morph.owner !== this) {
          if (morph.owner) { arr.remove(morph.owner.renderingState.renderedMorphs, morph); }
          this.addMorph(morph);
        }
        // anchor are not able to move correctly, if we replace text and attributes
        // with new positions of the morphs, which may be arbitrary (oftentimes not possible
        // to infer the movement). We therefore need to replace these anchor at all times

        if (embeddedMorphMap) {
          if (!this.document) {
            embeddedMorphMap.set(morph, { anchor: null });
            continue;
          }
          let anchor;
          if (embeddedMorphMap.has(morph)) {
            ({ anchor } = embeddedMorphMap.get(morph));
            if (anchor) {
              anchor.position = start;
              continue;
            }
          }
          anchor = this.addAnchor({ id: 'embedded-' + morph.id, ...start });
          embeddedMorphMap.set(morph, { anchor });
          anchor.embeddedMorph = morph;
        }
      }

      // let {start, end} = insertedRange, found;
      // while (start && (found = this.search(objectReplacementChar, {inRange: {start, end}}))) {
      //   let {range} = found,
      //       morph = this.textAndAttributesInRange(range)[0];
      //   start = lessPosition(range.end, end) ? range.end : null;
      //   if (!morph.isMorph) {
      //     console.warn(`[inserting morph into text] content marked as morph is not a morph: ${morph}`);
      //     continue;
      //   }
      //   if (morph.owner !== this) this.addMorph(morph);
      //   if (embeddedMorphMap && !embeddedMorphMap.has(morph)) {
      //     let anchor = this.addAnchor({id: "embedded-" + morph.id, ...range.start});
      //     connect(anchor, 'position', morph, 'position', {
      //       converter: function(textPos) {
      //         return this.targetObj.owner.charBoundsFromTextPosition(textPos).topLeft();
      //       }
      //     }).update(anchor.position);
      //     embeddedMorphMap.set(morph, {anchor});
      //   }
      // }
    }
  }

  applyJsDiffPatch (patch) {
    const self = this; const changes = []; let pos = 0; let offset = 0;
    for (const change of patch) {
      if (change.removed) {
        offset = remove(pos, pos + change.count, offset, changes); // eslint-disable-line no-use-before-define
      } else if (change.added) {
        offset = insert(pos, change.value, offset, changes); // eslint-disable-line no-use-before-define
      }
      pos += change.count;
    }
    return changes;

    function remove (startI, endI, offset, changes) {
      const start = self.indexToPosition(startI + offset);
      const end = self.indexToPosition(endI + offset);
      changes.push(self.deleteText({ start, end }));
      return offset - (endI - startI);
    }
    function insert (atI, text, offset, changes) {
      changes.push(self.insertText(text, self.indexToPosition(atI + offset)));
      return offset;
    }
  }

  applyTextChanges (changes, offset = 0, extendTextAttributes = true, invalidateTextLayout) {
    // format:
    // [
    //   ["remove", {row, column}, {row, column}],
    //   ["insert", {row, column}, "string"],
    // ]

    const changed = [];
    for (let [type, start, endOrText] of changes) {
      // 1. Apply offset
      if (offset) {
        const startIndex = typeof start === 'number' ? start : this.positionToIndex(start);
        start = startIndex + offset;
        if (endOrText && (typeof endOrText !== 'string' && !Array.isArray(endOrText))) {
          const endIndex = typeof endOrText === 'number' ? endOrText : this.positionToIndex(endOrText);
          endOrText = endIndex + offset;
        }
        start = startIndex + offset;
      }

      const startPos = typeof start === 'number' ? this.indexToPosition(start) : start;

      switch (type) {
        case 'delete': case 'remove':
          let endPos = typeof endOrText === 'number' ? this.indexToPosition(endOrText) : endOrText;
          changed.push(this.deleteText({ start: startPos, end: endPos }, invalidateTextLayout));
          break;
        case 'insert':
          changed.push(this.insertText(endOrText, startPos, extendTextAttributes, invalidateTextLayout));
          break;
        default:
          console.warn(`[applyTextChanges] unknown type: ${type}`);
      }
    }

    return changed;
  }

  modifyLines (startRow, endRow, modifyFn) {
    const lines = arr.range(startRow, endRow).map(row => this.getLine(row));
    const modifiedText = lines.map(modifyFn).join('\n') + '\n';
    this.deleteText(
      { start: { row: startRow, column: 0 }, end: { row: endRow + 1, column: 0 } },
      false
    );
    this.insertText(modifiedText, { row: startRow, column: 0 });
  }

  modifySelectedLines (modifyFn) {
    const range = this.selection.isEmpty()
      ? this.lineRange(undefined, false)
      : this.selection.range;
    return this.modifyLines(range.start.row, range.end.row, modifyFn);
  }

  withLinesDo (startRow, endRow, doFunc) {
    return arr.range(startRow, endRow).map(row => {
      const line = this.getLine(row); const range = Range.create(row, 0, row, line.length);
      return doFunc(line, range);
    });
  }

  withSelectedLinesDo (doFunc) {
    const range = this.selection.isEmpty()
      ? this.lineRange(undefined, false)
      : this.selection.range;
    const { start: { row: startRow }, end: { row: endRow, column: endColumn } } = range;
    // if selection is only in the beginning of last line don't include it
    return this.withLinesDo(
      startRow,
      endColumn === 0 && endRow > startRow ? endRow - 1 : endRow,
      doFunc
    );
  }

  joinLine (row = this.cursorPosition.row) {
    // joins line identified by row with following line
    // returns the position inside the joined line where the join happened
    const firstLine = this.getLine(row);
    const otherLine = this.getLine(row + 1);
    const joined = firstLine + otherLine.replace(/^\s+/, '') + this.document.constructor.newline;
    this.replace({ start: { column: 0, row }, end: { column: 0, row: row + 2 } }, joined, true);
    return { row, column: firstLine.length };
  }

  get whatsVisible () {
    return this.textLayout.whatsVisible(this);
  }

  flash (range = this.selection.range, options) {
    options = { time: 1000, fill: Color.orange, ...options };
    const id = options.id || 'flash' + string.newUUID();
    this.addMarker({
      id,
      range: range,
      style: {
        'background-color': options.fill.toCSSString(),
        'pointer-events': 'none'
      }
    });
    fun.debounceNamed('flash-' + id, options.time, () => this.removeMarker(id))();
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // TextAttributes
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  /**
   * Release inactive mode-switch caches without changing content, anchors or the
   * active document/DOM. Future switches may cache again unless cacheModeSwitches is false.
   */
  clearModeSwitchCache () {
    if (this._documentBackup) this._documentBackupEndPosition = this._documentBackup.endPosition;
    delete this._documentBackup;
    delete this.renderingState.cachedStaticLines;
    // A visible Line retains its whole document tree through its parent links.
    if (!this.document) this.renderingState.visibleLines = [];
  }

  invalidateDocumentBackup () {
    const end = this._documentBackup?.endPosition || this._documentBackupEndPosition;
    if (this.document || !end) return;
    const range = { start: { row: 0, column: 0 }, end };
    this.anchors.forEach(anchor => anchor.onDelete(range));
    delete this._documentBackup;
    delete this._documentBackupEndPosition;
  }

  /**
   * Switch to static text, removing the active Document and TextLayout.
   * The inactive Document is retained for reuse when cacheModeSwitches is enabled.
   * This is an internal function and you should probably not call it yourself!
   */
  removeDocument () {
    if (!this.document) return;

    this._isDowngrading = true;
    const textAndAttributes = this.document.textAndAttributes;
    this._documentBackup = this.document;
    this.getProperty('selection')?.uninstall();
    for (const [embedded, entry] of this.embeddedMorphMap) {
      if (!entry.anchor) continue;
      this.removeAnchor(entry.anchor);
      disconnect(entry.anchor, 'position', embedded, 'position');
      entry.anchor.embeddedMorph = null;
      entry.anchor = null;
    }
    this.document = null;
    if (!this.cacheModeSwitches) this.clearModeSwitchCache();
    delete this.renderingState.needsScrollLayerAdded;
    this.renderingState.needsScrollLayerRemoved = true;
    this.requestTextLayoutMeasuring();
    this.textLayout = null;
    this.selection = null;
    this.textAndAttributes = textAndAttributes;
    this._isDowngrading = false;
  }

  /**
   * This adds a Document and a TextLayout to a Text.
   * There are necessary for features like interactive editing, but are expensive.
   * Thus, we try to only keep them around when they are necessary.
   * This is an internal function and you should probably not call it yourself!
   */
  backWithDocument () {
    if (this.document) return;

    this._isUpgrading = true;
    delete this._documentBackupEndPosition;
    if (this._documentBackup) {
      this.document = this._documentBackup;
      delete this._documentBackup;
    } else {
      this.document = Document.fromString('', {
        maxLeafSize: 50,
        minLeafSize: 25,
        maxNodeSize: 35,
        minNodeSize: 7
      });
      this.document.insertTextAndAttributes(this.textAndAttributes, { row: 0, column: 0 });
    }

    this.textLayout = new Layout();
    this.textLayout.estimateLineExtents(this, true);

    delete this.renderingState.needsScrollLayerRemoved;
    this.renderingState.needsScrollLayerAdded = true;
    this.renderingState.needsLinesToBeCleared = true;
    this._isUpgrading = false;
    const textAndAttributes = this.document.textAndAttributes;
    this._updateEmbeddedMorphsDuringReplace(
      textAndAttributes.filter((part, i) => i % 2 === 0 && part?.isMorph),
      { start: { row: 0, column: 0 } }, textAndAttributes, []);
    if (this.env.renderer) {
      this.env.forceUpdate(this);
    } else {
      this.whenEnvReady().then(() => {
        this.env.forceUpdate(this);
      });
    }
  }

  addTextAttribute (attr, range = this.selection) {
    if (this.env.changeManager._textCaptureActive) {
      this.env.changeManager._changeTextAttributes(this, range, attr, 'add');
      return attr;
    }
    const plainRange = { start: range.start, end: range.end };
    this.undoManager.undoStart(this, 'addTextAttribute');
    this.addMethodCallChangeDoing(
      {
        target: this,
        selector: 'addTextAttribute',
        args: [attr, plainRange],
        undo: {
          target: this,
          selector: 'removeTextAttribute',
          args: [attr, plainRange]
        }
      },
      () => {
        this.document.mixinTextAttribute(attr, plainRange);
        this.onAttributesChanged(plainRange);
        this.consistencyCheck();
      }
    );
    this.undoManager.undoStop();
    return attr;
  }

  hasMixedTextAttributes (attr) {
    let firstSeen = this[attr];
    let hasMixed = false;
    this.textAndAttributes.forEach(ta => {
      if (hasMixed) return;
      if (ta && ta[attr]) {
        if (!firstSeen) firstSeen = ta[attr];
        else if (firstSeen !== ta[attr]) hasMixed = true;
      }
    });
    return hasMixed;
  }

  removePlainTextAttribute (attr, value = null) {
    let changed = false;
    this.textAndAttributes.forEach((ta, i) => {
      if (i % 2 === 0 || !ta || !Object.prototype.hasOwnProperty.call(ta, attr) || value && ta[attr] !== value) return;
      delete ta[attr];
      changed = true;
    });
    if (changed) this.onAttributesChanged(this.documentRange);
  }

  removeTextAttribute (attr, range = this.selection) {
    if (this.env.changeManager._textCaptureActive) {
      this.env.changeManager._changeTextAttributes(this, range, attr, 'remove');
      return;
    }
    const plainRange = { start: range.start, end: range.end };
    this.undoManager.undoStart(this, 'removeTextAttribute');
    this.addMethodCallChangeDoing(
      {
        target: this,
        selector: 'removeTextAttribute',
        args: [attr, plainRange],
        undo: {
          target: this,
          selector: 'addTextAttribute',
          args: [attr, plainRange]
        }
      },
      () => {
        this.document.mixoutTextAttribute(attr, plainRange);
        this.onAttributesChanged(plainRange);
        this.consistencyCheck();
      }
    );
    this.undoManager.undoStop();
  }

  setTextAttributesWithSortedRanges (textAttributesAndRanges) {
    if (this.env.changeManager._textCaptureActive) {
      for (let i = 0; i < textAttributesAndRanges.length; i += 2) {
        this.env.changeManager._changeTextAttributes(this, textAttributesAndRanges[i], textAttributesAndRanges[i + 1], 'set');
      }
      return;
    }
    // textAttributesAndRanges is expected to be a flat list of pairs,
    // first element is a range {start: {row, column}, end: {row, column}} and
    // second element is an attribute:
    // [range1, attr1, range2, attr2, ...]
    // ranges are expected to be sorted and non-overlapping!!!
    this.document.setTextAttributesWithSortedRanges(textAttributesAndRanges);
    delete this._allFontsLoaded;
    this.consistencyCheck();
    let i = 0;
    const invariantProps = ['fontColor'];
    while (i < textAttributesAndRanges.length) {
      const attrs = textAttributesAndRanges[i + 1] || {};
      const resetLayout = !arr.isSubset(obj.keys(attrs), invariantProps);
      this.onAttributesChanged(textAttributesAndRanges[i], resetLayout);
      i += 2;
    }
  }

  textAttributeAt (textPos) {
    const { document: d } = this;
    return d.textAttributeAt(textPos);
  }

  textAttributeAtPoint (point) {
    return this.textAttributeAt(this.textLayout.textPositionFromPoint(this, point));
  }

  textAndAttributesInRange (range = this.selection.range) {
    return this.document.textAndAttributesInRange(range);
  }

  resetTextAttributes () {
    if (this.env.changeManager._textCaptureActive) {
      this.env.changeManager._changeTextAttributes(this, this.documentRange, null, 'set');
      return;
    }
    this.document.resetTextAttributes();
    this.onAttributesChanged(this.documentRange);
    this.consistencyCheck();
  }

  onAttributesChanged (range, resetLayout = true) {
    delete this.renderingState.cachedStaticLines;
    if (!this.document) {
      this.invalidateDocumentBackup();
      this.renderingState.renderedTextAndAttributes = null;
    }
    if (resetLayout) this.invalidateTextLayout(false, false);
    if (this.document) {
      for (let i of arr.range(range.start.row, range.end.row, 1)) {
        const line = this.document.lines[i];
        const potentiallyChangedTAs = this.document.getTextAndAttributesOfLine(i);
        if (obj.isArray(potentiallyChangedTAs) && potentiallyChangedTAs.find(m => m?.doit)) { this.needsDocument = true; }
        line.lineNeedsRerender = true;
      }
    }
    this.makeDirty();
  }

  styleAt (point) {
    const chunk = this.textLayout.chunkAtPos(this, point);
    return chunk ? chunk.style : { ...this.defaultTextStyle };
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // text styles (ranges)
  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  getStyleInRange (range = this.selection, compareWithBaseProps = false) {
    const attrs = this.textAndAttributesInRange(range).filter((ea, i) => i % 2 !== 0);
    return attrs.reduce((all, ea) => {
      for (const key in ea) {
        const val = ea[key];
        if (all.hasOwnProperty(key)) {
          if (val === undefined || val === null) continue;
          else {
            all[`${key}Mixed`] = true;
          }
        }
        all[key] = val;
      }
      return all;
    }, compareWithBaseProps ? { ...obj.select(this, ['fontSize', 'lineHeight', 'letterSpacing', 'fontColor', 'fontFamily', 'fontWeight', 'textAlign', 'textDecoration', 'textDecorationColor', 'fontStyle']) } : {});
  }

  setStyleInRange (attr, range = this.selection) {
    if (this.env.changeManager._textCaptureActive) {
      this.env.changeManager._changeTextAttributes(this, range, attr, 'set');
      return;
    }
    // record the existing attributes for undo...
    const textAndAttributes = this.textAndAttributesInRange(range);
    let currentRange = { start: { ...range.start }, end: { ...range.start } };
    const rangesAndAttributes = [];
    for (let i = 0; i < textAndAttributes.length; i = i + 2) {
      let text = textAndAttributes[i]; const attr = textAndAttributes[i + 1]; let newlineIndex = -1;
      if (typeof text !== 'string') text = objectReplacementChar;
      while ((newlineIndex = text.indexOf('\n')) > -1) {
        if (newlineIndex > 0) {
          currentRange.end.column = currentRange.end.column + newlineIndex;
          rangesAndAttributes.push(currentRange, attr);
        }
        const pos = { row: currentRange.end.row + 1, column: 0 };
        currentRange = { start: pos, end: { ...pos } };
        text = text.slice(newlineIndex + 1);
      }
      currentRange.end.column += text.length;
      rangesAndAttributes.push(currentRange, attr);
      currentRange = { start: { ...currentRange.end }, end: { ...currentRange.end } };
    }

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

    this.undoManager.undoStart(this, 'setStyleInRange');
    this.addMethodCallChangeDoing(
      {
        target: this,
        selector: 'setStyleInRange',
        args: [attr, range],
        undo: {
          target: this,
          selector: 'setTextAttributesWithSortedRanges',
          args: [rangesAndAttributes]
        }
      },
      () => {
        this.document.setTextAttribute(attr, range);
        this.consistencyCheck();
        this.onAttributesChanged(range);
      }
    );
    this.undoManager.undoStop();
  }

  resetStyleInRange (range = this.selection) {
    const textAndAttrs = this.document.textAndAttributesInRange(range); const mixout = {};
    for (let i = 0; i < textAndAttrs.length; i = i + 2) { Object.assign(mixout, textAndAttrs[i + 1]); }
    this.removeTextAttribute(mixout, range);
  }

  changeStyleProperty (propName, newValueFn, range = this.selection) {
    // gets the property specified by propName. Figures out what the values of
    // those property is in the specified range and gives its value as parameter
    // to newValueFn. The function is then expected to produce a new value for
    // property.
    // Example: text.changeStyleProperty("fontSize", size => size ? size+10 : 20);
    const oldValue = this.getStyleInRange(range)[propName]; const newValue = newValueFn(oldValue);
    this.selections.forEach(sel => this.addTextAttribute({ [propName]: newValue }, sel));
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // selection

  inMultiSelectMode () {
    return this.selection.selections && this.selection.selections.length > 1;
  }

  selectionBounds () {
    return this.selections
      .map(sel => {
        const start = this.charBoundsFromTextPosition(sel.start);
        const end = this.charBoundsFromTextPosition(sel.end);
        return sel.start.row === sel.end.row
          ? start.union(end)
          : rect(
            pt(this.textPadding.left(), start.top()),
            pt(this.width - this.textPadding.left(), end.bottom())
          );
      })
      .reduce((all, ea) => ea.union(all));
  }

  get documentEndPosition () {
    return this.document ? this.document.endPosition : { row: 0, column: 0 };
  }

  isAtDocumentEnd () {
    return eqPosition(this.cursorPosition, this.documentEndPosition);
  }

  get documentRange () {
    return { start: { row: 0, column: 0 }, end: this.documentEndPosition };
  }

  cursorUp (n = 1) {
    return this.selection.goUp(n);
  }

  cursorDown (n = 1) {
    return this.selection.goDown(n);
  }

  cursorLeft (n = 1) {
    return this.selection.goLeft(n);
  }

  cursorRight (n = 1) {
    return this.selection.goRight(n);
  }

  getPositionAboveOrBelow (
    n = 1,
    pos = this.cursorPosition,
    useScreenPosition = false,
    goalColumn,
    goalX
  ) {
    // n > 0 above, n < 0 below
    if (n === 0) return pos;

    // raw char bounds are without text padding so subtract it from goalX as well
    if (typeof goalX === 'number') goalX -= this.textPadding.left();

    let nextRow = pos.row; let nextCol = pos.column;

    if (!useScreenPosition || !this.lineWrapping) {
      nextRow = Math.min(Math.max(0, pos.row - n), this.lineCount() - 1);
      if (typeof goalX === 'number') {
        const charBounds = this.textLayout.charBoundsOfRow(this, nextRow);
        nextCol = columnInCharBoundsClosestToX(charBounds, goalX); // eslint-disable-line no-use-before-define
      }
    } else {
      // up / down in screen coordinates is a little difficult, there are a
      // number of requirements to observe:
      // When going up and down "goalX" should be observed, that is
      // the x offset from the (screen!) line start that the cursor should
      // be placed at. If the (screen) line is shorter than that then the cursor
      // should be placed at line end. Important here is that the line end for
      // wrapped lines is actually not the column value after the last char but
      // the column before the last char (b/c there is no newline the cursor could
      // be placed between). For actual line ends the last column value is after
      // the last char.

      const ranges = this.textLayout.rangesOfWrappedLine(this, pos.row);

      if (!ranges.length) return pos;

      const currentRangeIndex =
        ranges.length -
        1 -
        ranges.slice().reverse().findIndex(({ start }) => start.column <= pos.column);
      let nextRange;

      if (n >= 1) {
        const isFirst = currentRangeIndex === 0;
        nextRange = isFirst
          ? pos.row <= 0
            ? null
            : arr.last(this.textLayout.rangesOfWrappedLine(this, pos.row - 1))
          : ranges[currentRangeIndex - 1];
        if (!nextRange) return pos;
      } else if (n <= -1) {
        const isLast = ranges.length - 1 === currentRangeIndex;
        const nextRanges = isLast
          ? pos.row >= this.lineCount() - 1
            ? []
            : this.textLayout.rangesOfWrappedLine(this, pos.row + 1)
          : ranges.slice(currentRangeIndex + 1);
        nextRange = nextRanges[0];
        if (!nextRange) return pos;
      }

      nextRow = nextRange.start.row;
      const charBounds = this.textLayout
        .charBoundsOfRow(this, nextRow)
        .slice(nextRange.start.column, nextRange.end.column + 1);
      nextCol = nextRange.start.column + columnInCharBoundsClosestToX(charBounds, goalX); // eslint-disable-line no-use-before-define
    }

    const newPos = { row: nextRow, column: nextCol };
    return Math.abs(n) > 1
      ? this.getPositionAboveOrBelow(
        n + (n > 1 ? -1 : 1),
        newPos,
        useScreenPosition,
        goalColumn,
        goalX
      )
      : newPos;

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
    // helper

    function columnInCharBoundsClosestToX (charBounds, goalX) {
      // find the index of the bounds in charBounds whose x offset is nearest to goalX
      charBounds = charBounds.slice();
      charBounds.push({ x: arr.last(charBounds).x + arr.last(charBounds).width });
      let closestColumn = 0; let distToGoalX = Infinity;
      for (let i = 0; i < charBounds.length; i++) {
        const { x } = charBounds[i]; const dist = Math.abs(x - goalX);
        if (dist < distToGoalX) {
          distToGoalX = dist;
          closestColumn = i;
        }
      }
      return closestColumn;
    }
  } /* already as wrapped column */

  collapseSelection () {
    this.selection.collapse(this.selection.lead);
    return this.selection;
  }

  selectAll () {
    this.selection.selectAll();
    return this.selection;
  }

  selectLine (row = this.cursorPosition.row, includingLineEnd = false) {
    this.selection.selectLine(row, includingLineEnd);
    return this.selection;
  }

  selectionOrLineString () {
    const { text, start } = this.selection;
    return text || this.getLine(start.row);
  }

  scrollCursorIntoView () {
    this.scrollPositionIntoView(this.cursorPosition);
  }

  centerRange (range = this.selection.range, offset = pt(0, 0), alignAtTopIfLarger = true) {
    const t = this.charBoundsFromTextPosition(range.start).top();
    const b = this.charBoundsFromTextPosition(range.end).bottom();
    const height = b - t;

    if (height < this.height || alignAtTopIfLarger === false) {
      const centerY = t + height / 2;
      this.scroll = this.scroll.withY(centerY - this.height / 2).addPt(offset);
    } else {
      this.scroll = this.scroll.withY(t).addPt(offset);
    }
  }

  centerRow (row = this.cursorPosition.row, offset = pt(0, 0)) {
    return this.alignRowAtTop(row, offset.addXY(0, -this.height / 2));
  }

  alignRowAtTop (row = this.cursorPosition.row, offset = pt(0, 0)) {
    const charBounds = this.charBoundsFromTextPosition({ row, column: 0 });
    const pos = charBounds.topLeft().addXY(-this.textPadding.left(), 0);
    this.scroll = pos.addPt(offset);
  }

  alignRowAtBottom (row = this.cursorPosition.row, offset = pt(0, 0)) {
    const charHeight = this.charBoundsFromTextPosition({ row, column: 0 }).height;
    this.alignRowAtTop(row, offset.addXY(0, -this.textPageHeight() + charHeight));
  }

  scrollPositionIntoView (pos, offset = pt(0, 0)) {
    if (!this.isClip()) return;

    const { scroll } = this;
    const viewBounds = this.innerBounds()
      .translatedBy(scroll)
      .insetByRect(this.textPadding)
      .insetBy(this.borderWidth);
    let charBounds = this.charBoundsFromTextPosition(pos);

    // if we are close to the bottom, make sure bottom of char is visible:
    const corner = viewBounds.bottom() - charBounds.bottom() > 20 ? 'bottomLeft' : 'topLeft';
    const delta = charBounds[corner]()
      .subPt(viewBounds.translateForInclusion(charBounds)[corner]())
      .addPt(offset);

    if (delta.x !== 0 || delta.y !== 0) {
      this.scroll = this.scroll.addPt(delta).addPt(offset);
      if (this.isFocused()) this.ensureKeyInputHelperAtCursor();
    }
  }

  keepPosAtSameScrollOffsetWhile (doFn, pos = this.cursorPosition) {
    // doFn has some effect on the text that might change the scrolled
    // position, like changing the font size. This function ensures that the
    // text position given will be at the same scroll offset after running the doFn
    var { scroll, selection: { lead: pos } } = this; // eslint-disable-line no-var
    const offset = this.charBoundsFromTextPosition(pos).y - scroll.y;
    let isPromise = false;
    const cleanup = () =>
      (this.scroll = this.scroll.withY(this.charBoundsFromTextPosition(pos).y - offset));

    let result;
    try {
      result = doFn();
      isPromise = result && result instanceof Promise;
    } finally {
      !isPromise && cleanup();
    }
    if (isPromise) promise.finally(result, cleanup);
    return result;
  }

  saveExcursion (doFn, opts) {
    // run doFn that can change the morph arbitrarily and keep selection /
    // scroll as it was before doFn.
    // if opts = {useAnchors: true} is used then use anchors to mark selection.
    // subsequent text modifications will move anchors around. useful for
    // insertText / deleteText but not helpful when entire textString changes.
    opts = { useAnchors: false, ...opts };
    const sels = this.selection.isMultiSelection
      ? this.selection.selections.map(ea => ea.directedRange)
      : [this.selection];
    const anchors = opts.useAnchors
      ? sels.map(({ start, end }) => [
        this.addAnchor({ ...start, id: 'save-excursion-' + string.newUUID() }),
        this.addAnchor({ ...end, id: 'save-excursion-' + string.newUUID() })
      ])
      : null;
    let isPromise = false;
    const cleanup = opts.useAnchors
      ? () => {
          const sels = anchors.map(([{ position: start }, { position: end }]) => ({ start, end }));
          this.selections = sels;
          anchors.forEach(([a, b]) => {
            this.removeAnchor(a);
            this.removeAnchor(b);
          });
        }
      : () => (this.selections = sels);
    let result;
    try {
      result = this.keepPosAtSameScrollOffsetWhile(doFn);
      isPromise = result && result instanceof Promise;
    } finally {
      !isPromise && cleanup();
    }
    if (isPromise) promise.finally(result, cleanup);
    return result;
  }

  alignRow (row, how = 'center') {
    // how = "center", "bottom", "top";
    if (!this.isClip()) return;
    const { scroll, textPadding: padding } = this;
    const paddedBounds = this.innerBounds().insetByRect(padding).translatedBy(scroll);
    const charBounds = this.charBoundsFromTextPosition({ row, column: 0 });
    const deltaY = how === 'top' || how === 'bottom'
      ? paddedBounds[how]() - charBounds[how]()
      : how === 'center' ? paddedBounds[how]().y - charBounds[how]().y : 0;
    if (deltaY) this.scroll = this.scroll.addXY(0, -deltaY);
  }

  get canBeMeasuredViaCanvas () {
    return this.env.fontMetric?._domMeasure.canBeMeasuredViaCanvas(this);
  }

  intrinsicWidth () {
    return this.env.renderer.measureIntrinsicTextWidth(this);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // text layout related

  fit () {
    if (
      this.env.changeManager.defaultMeta.doNotFit ||
      !this.canBeMeasuredViaCanvas &&
        (this._isDeserializing ||
        !this.world() && !this.document ||
        !this.visible ||
        this.ownerChain().some(m => !m.visible)) ||
      !this.allFontsLoaded()
    ) {
      return;
    }

    this.renderingState.needsFit = false;

    if (this.document) {
      const { fixedWidth, fixedHeight } = this;

      if (fixedHeight && fixedWidth) return;
      if (!this.textLayout) return; /* not init'ed yet */

      const textBounds = this.textBounds().outsetByRect(this.textPadding);
      this.withMetaDo({ metaInteraction: true }, () => {
        if (!fixedHeight && this.height !== textBounds.height) this.height = textBounds.height;
        if (!fixedWidth && this.width !== textBounds.width) this.width = textBounds.width;
        this.embeddedMorphs.forEach(submorph => {
          const a = this.embeddedMorphMap.get(submorph).anchor;
          if (a) a.updateEmbeddedMorph();
        });
      });
    } else if (this.env.renderer) {
      if (this.fixedHeight && this.fixedWidth) return;
      let textBoundsExtent = this.textBounds().extent();
      this.withMetaDo({ isLayoutAction: true, doNotFit: true, doNotOverride: true }, () => {
        if (this.fixedWidth) textBoundsExtent = textBoundsExtent.withX(this.width);
        if (this.fixedHeight) textBoundsExtent = textBoundsExtent.withY(this.height);
        const newExt = textBoundsExtent.addXY(
          this.fixedWidth ? 0 : this.borderWidthLeft + this.borderWidthRight,
          this.fixedHeight ? 0 : this.borderWidthTop + this.borderWidthBottom
        );
        if (!this.extent.equals(newExt)) {
          this.extent = newExt;
          this.renderingState.needsFit = this.renderingState.needsRemeasure;
        }
      });
    } else {
      this.whenEnvReady().then(() => {
        this.fit();
      });
    }

    return this;
  }

  fitIfNeeded () {
    if (this.renderingState.needsFit) this.fit();
  }

  get defaultLineHeight () {
    const p = this.textPadding;
    return p.top() + p.bottom() +
      this.fontMetric.defaultLineHeight({
        fontSize: this.fontSize,
        fontFamily: this.fontFamily
      });
  }

  columnInWrappedLine (textPos) {
    if (!this.lineWrapping) return textPos.column;
    const { start: { column: fromColumn } } = this.screenLineRange(textPos, true);
    return textPos.column - fromColumn;
  }

  textPositionFromPoint (point) {
    // localized Point
    return this.textLayout.textPositionFromPoint(this, point);
  }

  charBoundsFromTextPosition (pos) {
    return this.textLayout.boundsFor(this, pos);
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // rendering
  applyLayoutIfNeeded () {
    if (this._requestMasterStyling) {
      this._requestMasterStyling = false;
      this.master && this.master.applyIfNeeded(true);
    }
    this.fitIfNeeded();
    super.applyLayoutIfNeeded();
  }

  getNodeForRenderer (renderer) {
    return renderer.nodeForText(this);
  }

  patchSpecialProps (node, renderer, patchStyle) {
    if (this.renderingState.needsScrollLayerAdded || this.renderingState.needsScrollLayerRemoved) {
      renderer.handleScrollLayer(node, this);
    }

    const gutterWidth = this.lineNumberGutterWidth;
    if ((this.renderingState.lineNumberGutterWidth || 0) !== gutterWidth) {
      this.renderingState.lineNumberGutterWidth = gutterWidth;
      this.invalidateTextLayout(true, true);
    }

    const currentTextLayerStyleObject = this.styleObject();
    if (!obj.equals(this.renderingState.nodeStyleProps, currentTextLayerStyleObject)) {
      renderer.patchTextLayerStyleObject(node, this, currentTextLayerStyleObject);
      renderer.renderTextAndAttributes(node, this);
    }
    if (this.renderingState.selectionMode !== this.selectionMode) {
      renderer.patchSelectionMode(node, this);
    }

    if (!!this.renderingState.hideScrollbars !== this.hideScrollbars) {
      const scrollWrapper = this.renderingState.scrollWrapper;
      const scrollLayer = this.renderingState.scrollLayer;

      if (this.hideScrollbars) {
        scrollWrapper?.classList.add('hiddenScrollbar');
        scrollLayer?.classList.add('hiddenScrollbar');
      } else {
        scrollWrapper?.classList.remove('hiddenScrollbar');
        scrollLayer?.classList.remove('hiddenScrollbar');
      }
      if (scrollWrapper && scrollLayer) this.renderingState.hideScrollbars = this.hideScrollbars;
    }

    if (this.document) {
      if (this.renderingState.lineHeight !== undefined &&
          !obj.equals(this.renderingState.lineHeight, this.lineHeight) ||
         this.renderingState.letterSpacing !== undefined &&
          !obj.equals(this.renderingState.letterSpacing, this.letterSpacing)) {
        this.invalidateTextLayout(true, true);
        renderer.patchLineHeightAndLetterSpacing(node, this);
      }

      renderer.adjustScrollLayerChildSize(node, this);

      const scrollChanged = !obj.equals(this.renderingState.scroll, this.scroll);
      if (scrollChanged) {
        renderer.scrollScrollLayerFor(node, this);
      }

      if (!obj.equals(this.renderingState.renderedTextAndAttributes, this.textAndAttributes) ||
         this.textAndAttributes.find(ta => ta && ta.isMorph && ta.renderingState.needsRerender)) {
        renderer.renderTextAndAttributes(node, this);
        renderer.patchSelectionLayer(node, this);
        if (patchStyle) patchStyle(this, node); // the adjusted extent needs to be updated
      }
      if (!obj.equals(this.renderingState.markers, this.markers) ||
          scrollChanged) {
        renderer.patchMarkerLayer(node, this);
      }

      if (this.renderingState.scrollActive !== this.scrollActive) {
        renderer.patchClipModeForText(node, this, this.scrollActive);
      }
      if ((this.renderingState.lineWrapping !== this.lineWrapping) ||
         (this.renderingState.fixedWidth !== this.fixedWidth)) {
        renderer.patchLineWrapping(node, this);
      }
      // We cannot just store away the whole selections, as they contain references on their containing `Text`.
      if (!obj.equals(this.selection._selections.map(s => s.range), this.renderingState.selectionRanges) ||
          this.renderingState.cursorChange) {
        this.renderingState.cursorChange = false;
        renderer.patchSelectionLayer(node, this);
      }
      // FIXME: This should probably be wrapped in a condition
      renderer.updateDebugLayer(node, this);
    } else {
      if ((this.renderingState.lineWrapping !== this.lineWrapping) ||
          (this.renderingState.fixedWidth !== this.fixedWidth)) {
        renderer.patchLineWrapping(node, this);
      }
      if (!obj.equals(this.renderingState.lineHeight, this.lineHeight) ||
         !obj.equals(this.renderingState.letterSpacing, this.letterSpacing)) {
        renderer.patchLineHeightAndLetterSpacing(node, this);
      }
      if (!obj.equals(this.renderingState.renderedTextAndAttributes, this.textAndAttributes) ||
          this.textAndAttributes.some(part => part?.isMorph && part.renderingState.needsRerender)) {
        renderer.renderTextAndAttributes(node, this);
      }
      if (!obj.equals(this.renderingState.scroll, this.scroll)) {
        renderer.updateNodeScrollFromMorph(this);
        this.renderingState.scroll = this.scroll;
      }
    }
    renderer.patchLineNumberLayer(node, this);
  }

  styleObject () {
    const {
      textPadding: { x: padLeft, y: padTop, width: padWidth, height: padHeight },
      _fontStyleToRender,
      _fontWeightToRender,
      _fontFamilyToRender,
      fontColor,
      textAlign,
      fontSize,
      textDecoration,
      textDecorationColor,
      backgroundColor,
      lineHeight,
      wordSpacing,
      letterSpacing,
      tabWidth
    } = this;

    const padRight = padLeft + padWidth;
    const padBottom = padTop + padHeight;

    const style = { overflow: 'hidden', top: '0px', left: '0px' };

    if (padLeft > 0) style['padding-left'] = padLeft + 'px';
    if (padRight > 0) style['padding-right'] = padRight + 'px';
    if (padTop > 0) style['margin-top'] = padTop + 'px';
    if (padBottom > 0) style['margin-bottom'] = padBottom + 'px';
    if (letterSpacing) style['letter-spacing'] = letterSpacing + 'px';
    if (wordSpacing) style['word-spacing'] = wordSpacing + 'px';
    if (lineHeight) style['line-height'] = lineHeight;
    if (_fontFamilyToRender) style['font-family'] = _fontFamilyToRender;
    if (_fontWeightToRender) style['font-weight'] = _fontWeightToRender;
    if (_fontStyleToRender) style['font-style'] = _fontStyleToRender;
    // Decorate individual runs so their color/decoration can override the defaults.
    style['--text-decoration'] = textDecoration || 'none';
    style['--link-text-decoration'] = textDecoration && textDecoration !== 'none' ? textDecoration : 'underline';
    style['--text-decoration-color'] = textDecorationColor
      ? (textDecorationColor.isColor ? textDecorationColor.toP3ColorString() : String(textDecorationColor))
      : 'currentColor';
    const ellipsis = !this.document && this.fixedWidth && this.textOverflow === 'ellipsis';
    style['--text-overflow'] = ellipsis ? 'ellipsis' : 'clip';
    style['--text-line-overflow'] = ellipsis ? 'hidden' : 'visible';
    if (ellipsis) style.width = '100%';
    if (fontSize) style['font-size'] = fontSize + 'px';
    if (textAlign) style['text-align'] = textAlign;
    if (fontColor) style.color = fontColor.isColor ? fontColor.toP3ColorString() : String(fontColor);
    if (backgroundColor) style['background-color'] = backgroundColor;
    if (tabWidth !== 8) style['tab-size'] = tabWidth;

    return style;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // mouse events

  onMouseDown (evt) {
    super.onMouseDown(evt);
    if (this.readOnly && this.selectionMode === 'native') return; // allow for native selection
    if (evt.rightMouseButtonPressed()) return;
    this.activeMark && (this.activeMark = null);

    const { position, state: { clickedOnMorph, clickCount } } = evt;

    if (clickedOnMorph !== this) return;

    const maxClicks = 3;
    const normedClickCount = (clickCount - 1) % maxClicks + 1;
    const clickPos = this.localize(position);
    if (!this.document) return;
    const clickTextPos = this.textPositionFromPoint(clickPos);
    if (
      evt.leftMouseButtonPressed() &&
      !evt.isShiftDown() &&
      !evt.isAltDown() &&
      this.callTextAttributeDoitFromMouseEvent(evt, clickPos)
    ) { }

    if (!this.selectable) return;

    if (evt.isShiftDown()) {
      this.selection.lead = clickTextPos;
      this.execCommand('show formatting popup');
    } else if (evt.isAltDown()) {
      this.execCommand('close formatting popup');

      this.selection.addRange(Range.at(clickTextPos));
    } else {
      this.selection.disableMultiSelect();
      this.execCommand('close formatting popup');

      if (normedClickCount === 1) {
        if (!evt.isShiftDown()) {
          this.selection = { start: clickTextPos, end: clickTextPos };
        } else this.selection.lead = clickTextPos;
      } else if (normedClickCount === 2) {
        this.execCommand('select word', null, 1, evt);
        this.execCommand('show formatting popup');
      } else if (normedClickCount === 3) {
        this.execCommand('show formatting popup');
        this.execCommand('select line', null, 1, evt);
      }
    }
    if (this.isFocused()) this.ensureKeyInputHelperAtCursor();
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // click-doit support
  // FIXME: move this to somewhere else?

  evalEnvForDoit (doit/* from attribute.doit */) {
    const moduleId = `lively://text-doit/${this.id}`;
    lively.modules.module(moduleId); // initialize module
    return {
      context: doit.context || this,
      format: 'esm',
      targetModule: moduleId
    };
  }

  callTextAttributeDoitFromMouseEvent (evt, clickPos) {
    const attribute = this.textAttributeAtPoint(clickPos) || [];
    const doit = attribute && attribute.doit;

    if (!doit || !doit.code) return false;

    const env = this.evalEnvForDoit(doit);
    const mod = lively.modules.module(env.targetModule);
    mod.recorder.evt = evt;
    lively.vm.runEval(doit.code, env)
      .catch(err => this.world().logError(new Error(`Error in text doit: ${err.stack}`)))
      .then(() => (mod.recorder.evt = null));

    return true;
  }

  onMouseMove (evt) {
    if (!this.document) return; // allow for native selection
    if (!evt.leftMouseButtonPressed() || !this.selectable || evt.state.clickedOnMorph !== this) { return; }
    this.selection.lead = this.textPositionFromPoint(this.localize(evt.position));
  }

  selectMatchingBrackets (str, i1) {
    //  Selection caret before is char i1
    //  Returns an array[startIndex, endIndex] if it finds matching brackets
    //  This code matches bracket-like characters, and also
    //  Quote. double-quote and back-tick
    //  '//' - selects from there to end of line
    //  '/*' - selects a JS long comment
    //  begin or end of line - selects the line
    //  begin or end of entire string - selects the whole string

    //  PRELUDE definitions.  See below for start of code
    const rightBrackets = "*)}]>'\"`";
    const leftBrackets = "*({[<'\"`";
    function isWhiteSpace (c) {
      return c === '\t' || c === ' ';
    }

    function isAlpha (s) {
      const regEx = /^[a-zA-Z0-9\-]+$/;
      return (s || '').match(regEx);
    }

    function periodWithDigit (c, prev) {
      // return true iff c is a period and prev is a digit
      if (c !== '.') return false;
      return '0123456789'.indexOf(prev) >= 0;
    }

    function matchBrackets (str, chin, chout, start, dir) {
      // starting at index start, look right (dir = -1) or left (dir = -1)
      // for matching bracket chracters. chin is the open-bracket character
      // that takes us into a deeper level, chout is the close-bracket
      // character that takes us out a level and untimately ends the match
      let i = start;
      let depth = 1;
      while (dir < 0 ? i - 1 >= 0 : i + 1 < str.length) {
        i += dir;
        if (str[i] === chin && chin !== chout) depth++;
        if (str[i] === chout) depth--;
        if (depth === 0) return i;
      }
      return i;
    }

    function findLine (str, start, dir, endChar) {
      // start points to a CR or LF (== endChar)
      let i = start;
      while (dir < 0 ? i - 1 >= 0 : i + 1 < str.length) {
        i += dir;
        if (str[i] === endChar) return dir > 0 ? [start, i] : [i + 1, start];
      }
      return dir > 0 ? [start + 1, str.length - 1] : [0, start];
    }

    // selectmatchingBrackets START OF CODE...
    let i;
    if (!str) return i1;
    if (i1 === 0 || i1 === str.length) {
      return [0, str.length - 1];
    }
    // look left for open backets
    let i2 = i1 - 1;
    if (i1 > 0) {
      if (str[i1 - 1] === '\n' || str[i1 - 1] === '\r') return findLine(str, i1, 1, str[i1 - 1]);
      i = leftBrackets.indexOf(str[i1 - 1]);
      if (str[i1 - 1] === '*' && (i1 - 2 < 0 || str[i1 - 2] !== '/')) i = -1; // spl check for /*
      if (i >= 0) {
        i2 = matchBrackets(str, leftBrackets[i], rightBrackets[i], i1 - 1, 1);
        return [i1, i2 - 1];
      }
    }
    // look right for close brackets
    if (i1 < str.length) {
      if (str[i1] === '\n' || str[i1] === '\r') return findLine(str, i1, -1, str[i1]);
      i = rightBrackets.indexOf(str[i1]);
      if (str[i1] === '*' && (i1 + 1 >= str.length || str[i1 + 1] !== '/')) i = -1; // spl check for */
      if (i >= 0) {
        i1 = matchBrackets(str, rightBrackets[i], leftBrackets[i], i1, -1);
        return [i1 + 1, i2];
      }
    }
    // is a '//' left of me?
    if (str[i1 - 1] === '/' && str[i1 - 2] === '/') {
      while (i2 + 1 < str.length && str[i2 + 1] !== '\n' && str[i2 + 1] !== '\r') {
        i2++;
      }
      return [i1, i2];
    }
    // inside of whitespaces?
    let myI1 = i1;
    let myI2 = i2;
    while (myI1 - 1 >= 0 && isWhiteSpace(str[myI1 - 1])) { myI1--; }
    while (myI2 < str.length && isWhiteSpace(str[myI2 + 1])) { myI2++; }
    if (myI2 - myI1 >= 1) return [myI1, myI2];

    let prev = i1 < str.length ? str[i1] : '';
    while (i1 - 1 >= 0 && (isAlpha(str[i1 - 1]) || periodWithDigit(str[i1 - 1], prev))) {
      prev = str[i1 - 1];
      i1--;
    }
    while (i2 + 1 < str.length && (isAlpha(str[i2 + 1]) || periodWithDigit(str[i2 + 1], prev))) {
      prev = str[i2 + 1];
      i2++;
    }
    return [i1, i2];
  }

  onContextMenu (evt) {
    if (evt.targetMorph !== this) return;

    if (!this.document) {
      super.onContextMenu(evt);
      return;
    }

    evt.stop();

    const posClicked = this.textPositionFromPoint(this.localize(evt.position));
    const sels = this.selection.selections || [this.selection];
    if (this.selection.isEmpty() || sels.every(sel => !sel.range.containsPosition(posClicked))) { this.cursorPosition = posClicked; }

    Promise
      .resolve(this.menuItemsForContextMenu()).then(items => this.openMenu(items, evt))
      .catch(err => $world.logError(err));
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  onDrop (evt) {
    this.backWithDocument();
    const morphs = evt.hand.grabbedMorphs.filter(ea => ea.isLayoutable);
    this.withMetaDo({ reconcileChanges: false }, () => {
      super.onDrop(evt);
    });
    if (morphs[0]) {
      const textPos = this.textPositionFromPoint(this.localize(evt.hand.globalPosition));
      this.insertText([morphs[0], null], textPos);
      morphs[0].opacity = evt.state.originalOpacity || 1;
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // drop preview:
  // Indicate where the grabbed morph would end up when dropped.
  // 1. Build a "drop grid" on hover to indicate the char positions the morph
  // could be dropped into
  // 2. When the grabbed morph hovers over the text, create a placeholder of it
  // and insert it into the text
  //
  // state tracking:
  // state.dropHover: WeakMap(Text morph => dropHoverCache (text specific state))
  // dropHoverCache.dropGrid
  // dropHoverCache.placeholder

  buildDropHoverGrid (dropConfig) {
    if (dropConfig.simpleDrop) return null;

    const { startRow, endRow } = this.whatsVisible;
    const realEndRow = Math.min(this.documentEndPosition.row, endRow);
    const doc = this.document;
    const padLeft = this.textPadding.left();
    const padTop = this.textPadding.top();

    const grid = arr.range(startRow, realEndRow).reduce((bounds, row) => {
      const charBounds = this.textLayout.charBoundsOfRow(this, row).slice();
      if (charBounds.length >= 1 && arr.last(charBounds).width === 0) { arr.last(charBounds).width = 12; }
      if (charBounds.length > 1) {
        const last = arr.last(charBounds);
        charBounds.push({
          x: last.x + last.width,
          y: last.y,
          height: last.height,
          width: last.width || 12
        });
      }
      const rowBounds = charBounds.map((ea, column) => {
        const bounds = Rectangle.fromLiteral(ea).translatedBy(
          pt(padLeft, padTop + doc.computeVerticalOffsetOf(row))
        );
        const globalBounds = this.getGlobalTransform().transformRectToRect(bounds);
        return {
          textPos: { row, column },
          bounds,
          globalBounds,
          morph: dropConfig.showDropGrid
            ? morph({
              reactsToPointer: false,
              acceptsDrops: false,
              bounds: bounds,
              border: { width: 1, color: Color.green },
              fill: null
            })
            : null
        };
      });
      return bounds.concat(rowBounds);
    }, []);

    grid.forEach(ea => ea.morph && this.addMorph(ea.morph));

    return grid;
  }

  onDropHoverIn (evt) {
    const dropConfig = {
      simpleDrop: window.hasOwnProperty('simpleDrop') ? window.simpleDrop : true,
      showDropGrid: window.hasOwnProperty('showDropGrid') ? window.showDropGrid : false,
      useTextFlowPlaceholder: window.hasOwnProperty('useTextFlowPlaceholder')
        ? window.useTextFlowPlaceholder
        : false
    };

    const grabbed = evt.hand.grabbedMorphs[0];
    if (grabbed) {
      evt.state.originalOpacity = grabbed.opacity;
      grabbed.opacity = 0.3;
    }

    // build a "drop grid" of the visible lines

    const dropGrid = this.buildDropHoverGrid(dropConfig);
    const dropHoverCache = evt.state.dropHover || (evt.state.dropHover = new WeakMap());
    let dropHoverState = dropHoverCache.get(this);
    if (!dropHoverState) {
      dropHoverState = {};
      dropHoverCache.set(this, dropHoverState);
    }
    dropHoverState.config = dropConfig;
    dropHoverState.dropGrid = dropGrid;
  }

  onDropHoverUpdate (evt) {
    if (!this.document) return;

    const grabbed = evt.hand.grabbedMorphs[0];
    if (!grabbed) return;
    const dropHoverCache = evt.state.dropHover;
    if (!dropHoverCache) return;
    const dropHoverState = dropHoverCache.get(this);
    if (!dropHoverState) return;

    if (!dropHoverState.dropGrid) {
      const textPos = this.textPositionFromPoint(evt.positionIn(this));

      this.focus();
      this.cursorPosition = textPos;
      // let immediateDropAt = this.charBoundsFromTextPosition(textPos).topLeft();
      // let grabbedPos = this.transformToMorph(evt.hand).transformPoint(immediateDropAt);
      // grabbed.position = grabbedPos

      return;
    }

    const config = dropHoverState.config;

    const pos = evt.positionIn(this); let dropAt; let minSpec; let minDist = Infinity;
    for (const dropSpec of dropHoverState.dropGrid) {
      if (dropSpec.bounds.containsPoint(pos)) {
        dropAt = dropSpec;
        break;
      }
      const dist = dropSpec.bounds.closestPointToPt(pos).dist(pos);
      if (dist < minDist) {
        minDist = dist;
        minSpec = dropSpec;
      }
    }
    if (!dropAt) dropAt = minSpec;

    if (!dropAt) return;
    let placeholder = dropHoverState.placeholder;
    if (!placeholder) {
      dropHoverState.placeholder = placeholder = morph({
        fill: grabbed.fill,
        extent: grabbed.extent,
        reactsToPointer: false,
        acceptsDrops: false
      });
    }
    if (obj.equals(placeholder._textPos || {}, dropAt.textPos)) return;
    if (this !== placeholder.owner) {
      this.addMorph(placeholder);
    }
    placeholder.position = dropAt.bounds.topLeft();

    if (config && config.useTextFlowPlaceholder) {
      placeholder.remove();
      placeholder._textPos = dropAt.textPos;
      this.insertText([placeholder, null], dropAt.textPos);
    }
  }

  onDropHoverOut (evt) {
    const grabbed = evt.hand.grabbedMorphs[0];
    if (grabbed) {
      grabbed.opacity = evt.state.originalOpacity || 1;
    }

    const dropHoverCache = evt.state.dropHover;
    if (!dropHoverCache) return;
    const dropHoverState = dropHoverCache.get(this);
    if (!dropHoverState) return;
    dropHoverCache.delete(this);
    if (dropHoverState.dropGrid) {
      dropHoverState.dropGrid.forEach(ea => ea.morph && ea.morph.remove());
      dropHoverState.dropGrid = null;
    }
    if (dropHoverState.placeholder) {
      dropHoverState.placeholder.remove();
      dropHoverState.placeholder = null;
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-

  async menuItems () {
    const [items0, items1, items2] = await Promise.all([this.menuItemsFromLabel(), super.menuItems(), this.menuItemsForContextMenu()]);
    return items0.concat({ isDivider: true }).concat(items1.concat({ isDivider: true }).concat(items2));
  }

  menuItemsFromLabel () {
    const items = [];
    items.unshift(['set Icon', () => this.interactivelySetIcon()]);
    return items;
  }

  async menuItemsForContextMenu () {
    let items = [
      { command: 'text undo', alias: 'undo', target: this, showKeyShortcuts: true },
      { command: 'text redo', alias: 'redo', target: this, showKeyShortcuts: true },
      {
        command: 'manual clipboard copy',
        alias: 'copy',
        target: this,
        showKeyShortcuts: this.keysForCommand('clipboard copy'),
        args: { collapseSelection: false, delete: false }
      },
      {
        command: 'manual clipboard paste',
        alias: 'paste',
        target: this,
        showKeyShortcuts: this.keysForCommand('clipboard paste')
      },
      { isDivider: true },
      {
        command: 'toggle line wrapping',
        alias: (this.lineWrapping ? 'disable' : 'enable') + ' line wrapping',
        target: this,
        showKeyShortcuts: true
      },
      [
        'run command',
        () => {
          this.focus();
          this.world().execCommand('run command');
        }
      ]
    ];

    for (const plugin of this.plugins) {
      if (typeof plugin.getMenuItems === 'function') { items = await plugin.getMenuItems(items); }
    }

    return items;
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // keyboard events

  get keybindings () {
    const keybindings = super.keybindings.concat(config.text.defaultKeyBindings);
    return this.pluginCollect('getKeyBindings', keybindings);
  }

  set keybindings (x) {
    super.keybindings = x;
  }

  get keyhandlers () {
    if (this._cachedKeyhandlers) return this._cachedKeyhandlers;
    let handlers = super.keyhandlers.concat(this._keyhandlers || []);
    handlers = this.pluginCollect('getKeyHandlers', handlers);
    return (this._cachedKeyhandlers = handlers);
  }

  get snippets () {
    return this.pluginCollect('getSnippets', []);
  }

  cleanupSnippetsExpansions () {
    this.markers = this.markers.filter(m => !m.id.includes('snippet'));
    this.anchors = this.anchors.filter(a => !a.id.includes('snippet'));
  }

  setScrollActive (active) {
  // Only necessary for morphs which have a document since we need to take action here, due to our decoupled scroll implementation.
    if (this.document) {
      this.scrollActive = active;
      this.makeDirty();
    }
  }

  onHoverIn (evt) {
    super.onHoverIn(evt);
    this.setScrollActive(true);
  }

  onHoverOut (evt) {
    super.onHoverOut(evt);
    if (touchInputDevice) return;
    this.setScrollActive(false);
  }

  onKeyDown (evt) {
    if (this.compositionRange || evt.targetMorph !== this) return;
    this.selection.cursorBlinkStart();
    KeyHandler.invokeKeyHandlers(this, evt, true /* no input evts */);
  }

  onTextInput (evt) {
    KeyHandler.invokeKeyHandlers(this, evt, false /* allow input evts */);
  }

  onCompositionStart (evt) {
    this.insertTextAndSelect(evt.data);
    this.compositionRange = this.selection.range;
  }

  onCompositionUpdate (evt) {
    this.selection.range = this.compositionRange;
    this.selection.text = [evt.data, { textDecoration: 'underline' }];
    this.compositionRange = this.selection.range;
  }

  onCompositionEnd (evt) {
    this.selection.range = this.compositionRange;
    this.selection.text = evt.data;
    this.cursorPosition = this.compositionRange.end;
    this.compositionRange = null;
  }

  onCut (evt) {
    if (this.rejectsInput() || !this.isFocused()) return;
    if (config.emacs) return;
    this.onCopy(evt, !this.rejectsInput());
  }

  onCopy (evt, deleteCopiedText = false) {
    if (!this.isFocused()) return;
    evt.stop();
    const sel = this.selection;

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
    // copy as html
    if (!this.editorPlugin || this.editorPlugin.shortName === 'richText') {
      try {
        const textAndAttributes = this.textAndAttributesInRange(this.selection.range);
        const defaultTextStyle = this.defaultTextStyle;
        const copyMap = {};
        for (let i = 0; i < textAndAttributes.length; i = i + 2) {
          const content = textAndAttributes[i];
          if (!content.isMorph) continue;
          if (content.isDisplacementMorph) {
            textAndAttributes[i] = '';
            continue;
          }
          const snap = copyMap[i] = serializeMorph(textAndAttributes[i]);
          textAndAttributes[i] = deserializeMorph(snap, { reinitializeIds: true });
        }

        const html = this.env.renderer.extractHTMLFromTextMorph(this, textAndAttributes);
        evt.domEvt.clipboardData.setData('text/html', html);

        for (const i in copyMap) textAndAttributes[i] = copyMap[i];
        const data = JSON.stringify({ textAndAttributes, defaultTextStyle });
        evt.domEvt.clipboardData.setData('application/x-lively-text', data);
      } catch (err) { $world.logError(err); }
    }

    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
    // copy as text

    evt.domEvt.clipboardData.setData('text/plain', sel.text.replace(objectReplacementChar, ''));

    this.execCommand('manual clipboard copy', {
      collapseSelection: config.codeEditor.collapseSelection || false,
      delete: deleteCopiedText,
      dontTryNativeClipboard: true
    });
  }

  onPaste (evt) {
    if (this.rejectsInput()) return;
    evt.stop();

    // read clipboard
    let lvData; let textData = '';

    try {
      textData = evt.domEvt.clipboardData.getData('text');
    } catch (err) { console.warn(err); }

    if (!this.editorPlugin || this.editorPlugin.shortName === 'richText') { // "rich text" paste
      try {
        const raw = evt.domEvt.clipboardData.getData('application/x-lively-text');
        lvData = raw && JSON.parse(raw);
        const attrs = lvData.textAndAttributes;
        for (let i = 0; i < attrs.length; i = i + 2) {
          if (attrs[i + 1]?.fontColor) attrs[i + 1].fontColor = Color.fromLiteral(attrs[i + 1].fontColor);
          if (attrs[i + 1]?.textDecorationColor) attrs[i + 1].textDecorationColor = Color.fromLiteral(attrs[i + 1].textDecorationColor);
          if (typeof attrs[i] === 'string') continue;
          attrs[i] = deserializeMorph(attrs[i], { reinitializeIds: true });
        }
      } catch (err) { console.warn(err); }
    }

    const sel = this.selection;
    const sels = sel.isMultiSelection ? sel.selections : [sel];

    lvData && this.undoManager.group();

    sels.forEach(sel => {
      this.withMetaDo({ reconcileChanges: true }, () => {
        if (lvData) this.replace(sel.range, lvData.textAndAttributes, false, true, true);
        else sel.text = textData;
      });
      this.saveMark(sel.start);
      sel.collapseToEnd();
    });
    lvData && this.undoManager.group();
  }

  onFocus (evt) {
    super.onFocus(evt);
    this.selection.cursorBlinkStart();
    if (this._originalShadow) return;
    let haloShadow = this.haloShadow || this.propertiesAndPropertySettings().properties.haloShadow.defaultValue;
    if (haloShadow && !haloShadow.equals) haloShadow = new ShadowObject(haloShadow);
    if (haloShadow && !haloShadow.equals(this.dropShadow)) this._originalShadow = this.dropShadow;
    this.withMetaDo({ metaInteraction: true }, () => {
      this.highlightWhenFocused && this.animate({
        dropShadow: haloShadow,
        duration: 200
      });
    });
  }

  onBlur (evt) {
    this.selection.cursorBlinkStop();
    this.highlightWhenFocused && this.animate({
      dropShadow: this._originalShadow || null,
      duration: 200
    });
    this._originalShadow = null;
    super.onBlur(evt);
  }

  ensureKeyInputHelperAtCursor () {
    // move the textarea to the text cursor
    if (this.env.eventDispatcher.keyInputHelper && !this.readOnly) { this.env.eventDispatcher.keyInputHelper.ensureBeingAtCursorOfText(this); }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // command helper

  textPageHeight () {
    const { height, textPadding: padding, borderWidthBottom, borderWidthTop } = this;
    return height - padding.top() - padding.bottom() - borderWidthBottom - borderWidthTop;
  }

  scrollPageDown () {
    this.scrollDown(this.textPageHeight());
  }

  scrollPageUp () {
    this.scrollUp(this.textPageHeight());
  }

  pageUpOrDown (opts = { direction: 'up', select: false }) {
    // opts = {direction: "up", select: false}
    // opts = {direction: "down", select: false}
    const { direction, select } = opts;
    const row = this.textLayout[
      direction === 'down' ? 'lastFullVisibleLine' : 'firstFullVisibleLine'
    ](this);
    const { cursorPosition: { column }, textPadding: padding } = this;
    if (!select) this.cursorPosition = { row, column };
    else this.selection.lead = { row, column };
    if (direction === 'down') {
      this.alignRowAtTop(row, pt(0, -padding.top() - padding.bottom()));
    } else {
      this.alignRowAtBottom(row, pt(0, 0));
      this.alignRowAtBottom(row, pt(0, padding.top() + padding.bottom()));
    }
  }

  gotoDocumentStart (opts = { select: false }) {
    this.selection.lead = { row: 0, column: 0 };
    if (!opts || !opts.select) this.selection.anchor = this.selection.lead;
  }

  gotoDocumentEnd (opts = { select: false }) {
    this.selection.lead = this.documentEndPosition;
    if (!opts || !opts.select) this.selection.anchor = this.selection.lead;
  }

  paragraphRangeAbove (row) {
    const startLineIsEmpty = this.isLineEmpty(row); let rowInParagraph;
    if (startLineIsEmpty) {
      // we need to go above to find the paragraph start
      for (let i = row - 1; i >= 0; i--) {
        if (!this.isLineEmpty(i)) {
          rowInParagraph = i;
          break;
        }
      }
      if (rowInParagraph === undefined) return { start: { row, column: 0 }, end: { row, column: 0 } };
    } else rowInParagraph = row;
    return this.paragraphRange(rowInParagraph);
  }

  paragraphRangeBelow (row) {
    const startLineIsEmpty = this.isLineEmpty(row);
    let rowInParagraph;
    const endPos = this.documentEndPosition;

    if (startLineIsEmpty) {
      // we need to go above to find the paragraph start
      for (let i = row + 1; i <= endPos.row; i++) {
        if (!this.isLineEmpty(i)) {
          rowInParagraph = i;
          break;
        }
      }
      if (rowInParagraph === undefined) return { start: { row, column: 0 }, end: { row, column: 0 } };
    } else rowInParagraph = row;

    return this.paragraphRange(rowInParagraph);
  }

  paragraphRange (row) {
    if (this.isLineEmpty(row)) return { start: { row, column: 0 }, end: { row, column: 0 } };

    const endPos = this.documentEndPosition; let pragraphEnd;

    for (let i = row + 1; i <= endPos.row; i++) {
      if (this.isLineEmpty(i)) {
        pragraphEnd = { row: i - 1, column: this.getLine(i - 1).length };
        break;
      }
    }
    if (!pragraphEnd) pragraphEnd = endPos;

    let start;
    for (let i = pragraphEnd.row - 1; i >= 0; i--) {
      if (this.isLineEmpty(i)) {
        start = { row: i + 1, column: 0 };
        break;
      }
    }
    if (!start) start = { row: 0, column: 0 };

    return { start, end: pragraphEnd };
  }

  astNodeRange (node) {
    // node is expected to be in mozilla AST format, ie {type, start: INDEX, end: INDEX}
    return {
      start: this.document.indexToPosition(node.start),
      end: this.document.indexToPosition(node.end)
    };
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // text undo / redo

  parseIntoLines (text) {
    return text.split('\n');
  }

  computeTextRangeForChanges (changes) {
    const defaultRange = Range.at(this.cursorPosition);
    if (!changes.length) return defaultRange;

    const morph = this;
    const change = changes[0];
    let range = change.selector === 'replace'
      ? insertRange(change.args[1], change.args[0].start) // eslint-disable-line no-use-before-define
      : defaultRange;

    for (let i = 1; i < changes.length; i++) {
      const change = changes[i];
      range = change.selector === 'replace'
        ? range.merge(insertRange(change.args[1], change.args[0].start)) // eslint-disable-line no-use-before-define
        : range;
    }

    return range;

    function insertRange (textAndAttributes, pos) {
      let text = '';
      for (let i = 0; i < textAndAttributes.length; i = i + 2) {
        text += typeof textAndAttributes[i] === 'string'
          ? textAndAttributes[i]
          : objectReplacementChar;
      }

      const lines = morph.parseIntoLines(text);

      if (lines.length === 1) { return Range.fromPositions(pos, { row: pos.row, column: pos.column + lines[0].length }); }

      if (lines.length > 1) {
        return Range.fromPositions(pos, {
          row: pos.row + lines.length - 1,
          column: arr.last(lines).length
        });
      }

      return Range.at(pos);
    }
  }

  ensureUndoManager () {
    if (this.undoManager) return this.undoManager;
    const selectors = ['addTextAttribute', 'removeTextAttribute', 'setStyleInRange', 'replace'];
    return (this.undoManager = new UndoManager(change => selectors.includes(change.selector)));
  }

  textUndo () {
    this.withMetaDo({ reconcileChanges: true }, () => {
      const undo = this.undoManager.undo();
      if (!undo) return; // no undo left
      const changes = undo.changes.slice().reverse().map(ea => ea.undo);
      this.selection = this.computeTextRangeForChanges(changes);
    });
  }

  textRedo () {
    this.withMetaDo({ reconcileChanges: true }, () => {
      const redo = this.undoManager.redo();
      if (!redo) return; // nothing to redo
      const changes = redo.changes.slice();
      this.selection = this.computeTextRangeForChanges(changes);
    });
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // search

  findMatchingForward (pos, side = 'right', pairs = {}) {
    // searching for closing char, counting open and closing
    // side is the char we want to match "right" or "left" of pos?
    // pairs can be a JS object like {"[": "]", "<": ">"}
    const openChar = this[side === 'right' ? 'charRight' : 'charLeft'](pos);
    const closeChar = pairs[openChar];
    if (!closeChar) return null;

    let counter = side === 'right' ? -1 : 0;
    return this.document.scanForward(pos, (char, pos) => {
      if (char === closeChar) {
        if (counter === 0) { return side === 'right' ? { row: pos.row, column: pos.column + 1 } : pos; } else counter--;
      } else if (char === openChar) counter++;
      return null;
    });
  }

  findMatchingBackward (pos, side = 'right', pairs = {}) {
    // see findMatchingForward
    const openChar = this[side === 'right' ? 'charRight' : 'charLeft'](pos);
    const closeChar = pairs[openChar];
    if (!closeChar) return null;

    let counter = side === 'left' ? -1 : 0;
    return this.document.scanBackward(pos, (char, pos) => {
      if (char === closeChar) {
        if (counter === 0) { return side === 'right' ? { row: pos.row, column: pos.column + 1 } : pos; } else counter--;
      } else if (char === openChar) counter++;
      return null;
    });
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // code map

  async showTextMap () {
    const TextMap = await System.import('lively.ide/text/map.js');
    const textMap = this.textMap = TextMap.default.openInside(this);
    textMap.updateDebounced(); // unfortunately necessary to get the map to display itself correctly
    return textMap;
  }

  removeTextMap () {
    if (this.textMap) {
      this.textMap.remove();
      this.textMap.detachFromCurrentTextMorph();
      this.textMap = null;
    }
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // editor support

  tokenAt (pos) {
    return this.pluginInvokeFirst('tokenAt', pos);
  }

  astAt (pos) {
    return this.pluginInvokeFirst('astAt', pos);
  }

  get evalEnvironment () {
    const p = this.editorPlugin;
    return p && p.evalEnvironment;
  }

  set evalEnvironment (env) {
    const p = this.editorPlugin;
    p && (p.evalEnvironment = env);
  }

  get doitContext () {
    const { context } = this.evalEnvironment || {};
    return context;
  }

  set doitContext (c) {
    (this.evalEnvironment || {}).context = c;
  }

  logDoit (source, opts = {}) {
    const { time = Date.now() } = opts;
    const maxLogLength = 50;
    const maxCodeLength = 120000;
    if (source.length > maxCodeLength) return;
    let log = doitLogStore.getSync('lively.next-js-ide-doitlog') || [];
    if (log.some(ea => typeof ea === 'string' ? ea === source : ea.source === source)) return;
    log.push({ source, time });
    if (log.length > maxLogLength) log = log.slice(-maxLogLength);
    try { doitLogStore.putSync('lively.next-js-ide-doitlog', log); } catch (err) {}
  }

  doEval (
    range = this.selection.isEmpty() ? this.lineRange() : this.selection.range,
    additionalOpts,
    code = this.textInRange(range)
  ) {
    const plugin = this.pluginFind(p => p.isEditorPlugin && typeof p.runEval === 'function');
    if (!plugin) { throw new Error(`doit not possible: cannot find js editor plugin of !${this}`); }
    if (additionalOpts && additionalOpts.logDoit) {
      this.logDoit(code, additionalOpts);
    }
    return plugin.runEval(code, additionalOpts);
  }

  maybeSelectCommentOrLine () {
    // Dan's famous selection behvior! Here it goes...
    /*   If you click to the right of '//' in the following...
    'wrong' // 'try this'.slice(4)  //should print 'this'
    'http://zork'.slice(7)          //should print 'zork'
    */
    // If click is in comment, just select that part
    const sel = this.selection;
    const { row, column } = sel.lead;
    const text = this.selectionOrLineString();

    if (!sel.isEmpty()) return;

    // text now equals the text of the current line, now look for JS comment
    const idx = text.indexOf('//');
    if (idx === -1 || // Didn't find '//' comment
        column < idx || // the click was before the comment
        (idx > 0 && (':"' + "'").indexOf(text[idx - 1]) >= 0) // weird cases
    ) { this.selectLine(row); return; }

    // Select and return the text between the comment slashes and end of method
    sel.range = { start: { row, column: idx + 2 }, end: { row, column: text.length } };
  }

  // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-=-
  // debugging

  debugHelper (opts) {
    opts = {
      debugDocumentUpdate: true,
      debugTextLayout: true,
      ...opts
    };

    if (this._debugHelper) return Object.assign(this._debugHelper, opts);

    return (this._debugHelper = {
      ...opts,
      logged: [],
      groups: [],
      reset () {
        this.groups = [[]];
        this.logged = this.groups[0];
      },

      log (...args) {
        console.log(...args);
        this.logged.push({ args });
      },

      dump (dump) {
        console.log(dump.split('\n').map(ea => ea.slice(0, 100)).join('\n'));
        this.logged.push({ dump });
      },

      group (title) {
        this.groups.push([]);
        this.logged = arr.last(this.groups);
        console.group(title);
      },

      groupEnd (title) {
        console.groupEnd(title);
      },

      steps (logged) {
        const steps = [];
        while (logged.length) {
          const actions = arr.takeWhile(logged, ea => !ea.dump);
          logged = logged.slice(actions.length);
          const { dump } = logged.shift() || {};
          steps.push({
            actions,
            dump
          });
        }
        return steps;
      },

      printToConsole () {
        console.clear();
        this.groups.forEach(group => {
          const steps = this.steps(group);
          console.group(steps.length);
          this.steps(group).forEach(({ actions }, i) => {
            console.group(`step ${i + 1}`);
            actions.forEach(({ args }) => console.log(...args));
            console.groupEnd(`step ${i + 1}`);
          });
          console.groupEnd(steps.length);
        });
      },

      async report () {
        const jsDiff = await System.import('diff', System.decanonicalize('lively.morphic'));
        const { default: DiffEditorPlugin } = await System.import('lively.ide/diff/editor-plugin.js');
        let indent = 0;
        let report = ''; const reportStyles = []; let row = 0;

        this.groups.forEach((group, groupN) => {
          report += `>>> group ${groupN + 1}\n`;
          row++;
          indent++;
          const steps = this.steps(group);
          steps.forEach(({ actions, dump }, i) => {
            report += string.indent(`>>> step ${i + 1}`, ' ', indent) + '\n';
            row++;
            indent++;
            actions.forEach(({ args }) => {
              const content = string.indent(
                string.formatFromArray(args.slice()).trim(),
                ' ',
                indent
              );
              row += content.split('\n').length;
              report += content + '\n';
            });
            if (i >= 1 && dump && steps[i - 1].dump) {
              const p = new DiffEditorPlugin();
              const patch = jsDiff.createPatch(String(i), steps[i - 1].dump, dump);
              p.tokenize(patch);
              reportStyles.push(...p.styledRanges(row, indent));
              report += patch;
              row += patch.split('\n').length - 1;
            }
            report += string.indent(`<< step ${i + 1}`, ' ', indent) + '\n';
            row++;
            indent--;
          });
          report += `<<< group ${groupN + 1}\n`;
          row++;
          indent--;
        });
        return { report, reportStyles };
      },

      async openReport () {
        const { reportStyles, report } = await this.report();
        return $world.execCommand('open text window', {
          title: 'text debug',
          fontFamily: 'IBM Plex Mono',
          content: report,
          rangesAndStyles: reportStyles
        });
      }
    });
  }

  consistencyCheck () {
    if (!this.document) return;
    // don't fix in debug mode
    if (this.debug) return this.document.consistencyCheck();
    try {
      return this.document.consistencyCheck();
    } catch (err) {
      // Keep doc around for debugging
      const brokenDocument = this.document;
      if (!this.brokenDocument) this.brokenDocument = brokenDocument;
      const world = this.world() || $world;
      try {
        // try to fix things by at last keeping the content
        const fixedDoc = new Document([]);
        fixedDoc.textAndAttributes = brokenDocument.textAndAttributes;
        this.changeDocument(fixedDoc);
      } catch (err) {
        const msg = 'Broken document could not be fixed';
        world ? world.logError(msg) : console.error(msg);
      }
      // report
      world ? world.logError(err) : console.error(err);
    }
  }

  cancelTemporaryEdit (evt, calledFromConnection = true) {
    if (this.keepTmpEditMode) return;

    if (calledFromConnection) {
      const targets = evt.targetMorphs;
      // clicks inside of the text should not cancel editing
      if (targets[0] === this) return;
      // It seems like the latter check is the one that is always warranted.
      // For safety reasons, as we are not entirely sure when this feature broke,
      // the first check is kept around because of its seniority.
      if (targets[0] === this.iconButton || (targets[1] && (targets[1] === this.iconButton))) return;
      // formatting options are legal
      if (targets.map(m => m.name).includes('formatting pop up')) return;
      // allows confirm prompt for link setting
      if (targets[0].name === 'ok button' || targets[0].name === 'cancel button') return;
      // this is not 100% bullet proof, but should be good enough
      // color pickers and dropdown lists that can be opened from the formatting pop up should be usable
      if ((targets.some(m => m.isList) ||
         targets.some(m => m.isColorPicker)) &&
         $world.get('formatting pop up')) return;
    }
    this.execCommand('clean up rich-text UI', true);
    disconnect($world, 'onMouseDown', this, 'cancelTemporaryEdit');
    const topBar = $world.get('lively top bar') || $world.withAllSubmorphsSelect(m => m.isTopBar)?.[0];
    if (!this.tmpEdit || !topBar) return;
    this.tmpEdit = false;
    setTimeout(() => topBar.setEditMode(topBar.recoverMode, true), 20);
    this.readOnly = this.prevReadOnly;
    this.reactsToPointer = this.prevReactsToPointer;
    this.collapseSelection();

    topBar.showHaloFor(this);
  }
}
