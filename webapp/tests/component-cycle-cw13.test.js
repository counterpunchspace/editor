/** CW-13: local edits can’t make a glyph contain itself. */
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const Y = require('../js/rust-yrs');
const { setYPath } = require('../js/change-bridge-ydoc');
const { applyPasteFragment } = require('../js/clipboard');
const { GlyphCanvas } = require('../js/glyph-canvas.ts');
const fontManager = require('../js/font-manager').default;
const {
    applyCloudOwnedData,
    catalogFromCoreJson
} = require('../js/filesystem-plugins/cloud-glyph-catalog');

const component = (reference) => ({ reference, transform: {} });
const fontJson = (glyphs) => ({
    upm: 1000,
    version: [1, 0],
    axes: [],
    instances: [],
    masters: [
        {
            id: 'm1',
            name: { dflt: 'Regular' },
            location: {},
            guides: [],
            metrics: {},
            kerning: {}
        }
    ],
    glyphs: Object.entries(glyphs).map(([name, references]) => ({
        name,
        exported: true,
        layers: [
            {
                id: `${name}1`,
                width: 500,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: references.map(component),
                anchors: [],
                guides: []
            }
        ]
    })),
    features: { classes: {}, prefixes: {}, features: [] }
});
const SELF = /“A” can’t be a component of itself/;
const LOOP = /“C” already uses “A”/;

describe('CW-13 component loops', () => {
    const saved = {};
    let engine;
    let font;
    const load = (glyphs) => {
        engine = new PatchSyncEngine('win-test');
        engine.initFromJson(fontJson(glyphs));
        font = Font.fromData(engine.getDocView());
        window.currentFontModel = font;
        window.patchSyncEngine = engine;
        window.changeBridge = engine;
    };
    const drawingOf = (name) => font.findGlyph(name).drawings[0];
    const stored = (name) =>
        engine
            .captureYDocFontJson()
            .glyphs.find((glyph) => glyph.name === name)
            .layers[0].shapes.map((shape) => shape.reference);
    const notices = () =>
        [...document.querySelectorAll('.font-window-notice')]
            .map((notice) => notice.textContent)
            .join('\n');

    beforeEach(() => {
        for (const key of [
            'currentFontModel',
            'patchSyncEngine',
            'changeBridge',
            'fontManager'
        ])
            saved[key] = window[key];
        // C uses B, and B uses A.
        load({ A: ['x'], B: ['A'], C: ['B'], x: [], y: [] });
    });
    afterEach(() => {
        engine.destroy();
        Object.assign(window, saved);
        document
            .querySelectorAll('.font-window-notice')
            .forEach((notice) => notice.remove());
    });

    test.each([
        ['addComponent', (drawing, name) => drawing.addComponent(name)],
        ['addShape', (drawing, name) => drawing.addShape(component(name))],
        [
            'insertShapeAt',
            (drawing, name) => drawing.insertShapeAt(0, component(name))
        ],
        [
            'component.reference',
            (drawing, name) => (drawing.components[0].reference = name)
        ]
    ])('%s refuses a loop and allows everything else', (_name, edit) => {
        expect(() => edit(drawingOf('A'), 'A')).toThrow(SELF);
        expect(() => edit(drawingOf('A'), 'C')).toThrow(LOOP);
        expect(stored('A')).toEqual(['x']);
        // The same glyph twice on the way down is not a loop.
        edit(drawingOf('C'), 'A');
        edit(drawingOf('A'), 'y');
        expect(stored('A')).toContain('y');
    });

    test('a new glyph is checked against edits made since', () => {
        drawingOf('x').addComponent('y');
        expect(() => drawingOf('y').addComponent('C')).toThrow(
            /“C” already uses “y”/
        );
    });

    test('a loop that is already in the file loads and can be edited', () => {
        engine.destroy();
        load({ A: ['B'], B: ['A'], x: [] });
        drawingOf('A').addComponent('x');
        drawingOf('x').addComponent('x2');
        expect(stored('A')).toEqual(['B', 'x']);
        expect(() => drawingOf('x').addComponent('A')).toThrow(
            /“A” already uses “x”/
        );
        drawingOf('B').removeShape(0);
        expect(stored('B')).toEqual([]);
    });

    test('undo may bring back a loop', () => {
        engine.destroy();
        load({ A: ['B'], B: ['A'] });
        drawingOf('B').removeShape(0);
        expect(stored('B')).toEqual([]);
        engine.undo();
        expect(stored('B')).toEqual(['A']);
    });

    test('a loop from a collaborator is taken in', () => {
        engine.destroy();
        load({ A: ['B'], B: [] });
        const documentId = engine.glyphDocumentIdForName('B');
        const peer = new Y.Doc();
        Y.applyUpdate(peer, engine.encodeDocumentState(documentId));
        const before = Y.encodeStateVector(peer);
        const { layers } = fontJson({ B: ['A'] }).glyphs[0];
        peer.transact(() =>
            setYPath(peer.getMap('glyph'), ['layers', 'B1'], layers[0])
        );
        engine.applyRemoteUpdate(
            Y.encodeStateAsUpdate(peer, before),
            [
                {
                    id: 'peer-1',
                    windowId: 'peer',
                    timestamp: Date.now(),
                    op: 'set',
                    path: 'glyphs.B.layers.B1',
                    oldValue: null,
                    newValue: layers[0],
                    transactionLabel: 'Add component'
                }
            ],
            undefined,
            documentId
        );
        expect(stored('B')).toEqual(['A']);
    });

    test('a glyph and its component can swap names', () => {
        font.renameGlyphs(
            new Map([
                ['A', 'B'],
                ['B', 'A']
            ])
        );
        expect(stored('A')).toEqual(['B']);
        expect(stored('B')).toEqual(['x']);
    });

    test('a glyph that is not loaded is checked in the dependency data', () => {
        engine.destroy();
        const json = fontJson({ A: ['x'], B: ['A'], C: ['B'], x: [], y: [] });
        applyCloudOwnedData(json);
        engine = new PatchSyncEngine('win-sparse');
        engine.initFromJson(json);
        engine.syncCloudOwnedProjection(catalogFromCoreJson(json));
        engine.syncFontDepsFromFontJson(json);
        const ids = ['A', 'x'].map(
            (name) => json.glyphs.find((glyph) => glyph.name === name).id
        );
        engine.beginSparseWorkingSet(ids);
        engine.unloadCleanGlyphDocuments(ids, { ignorePeers: true });
        font = Font.fromData(engine.getDocView());
        window.currentFontModel = font;
        window.patchSyncEngine = engine;
        window.changeBridge = engine;
        expect(font.findGlyph('B')).toBeUndefined();
        expect(font.findGlyph('C')).toBeUndefined();

        expect(() => font._componentNamesOf('C')).not.toThrow();
        expect(font._componentNamesOf('C')).toEqual(['B']);
        expect(() => drawingOf('A').addComponent('C')).toThrow(LOOP);
        expect(() => drawingOf('A')._assertNoComponentCycle('y')).not.toThrow();
    });

    test('paste skips only the component that makes a loop, with a notice', () => {
        const drawing = drawingOf('A');
        const result = applyPasteFragment(
            {
                format: 'counterpunch-json',
                keepAbsoluteCoords: true,
                paths: [],
                components: [
                    { reference: 'C', x: 0, y: 0 },
                    { reference: 'y', x: 0, y: 0 }
                ],
                anchors: [],
                guides: []
            },
            {
                activeDrawing: drawing,
                linkedDrawings: [],
                drawingWidth: 500,
                verticalMetrics: {},
                glyphExists: () => true
            }
        );
        expect(stored('A')).toEqual(['x', 'y']);
        expect(result.skippedComponents).toEqual(['C']);
        expect(result.addedComponentCount).toBe(1);
        expect(notices()).toMatch(LOOP);
    });

    describe('in the glyph view', () => {
        let canvas;
        beforeEach(() => {
            fontManager.openedFonts = new Map([
                ['f', { fontModel: font, markDirty: jest.fn() }]
            ]);
            fontManager.currentFontId = 'f';
            window.fontManager = fontManager;
            canvas = Object.assign(Object.create(GlyphCanvas.prototype), {
                getCurrentEditingDrawingModel: () => drawingOf('A'),
                getCurrentGlyphName: () => 'A',
                updatePropertyPanel: jest.fn(),
                render: jest.fn(),
                finalizeDrawingPropertyPanelMutation: jest.fn(),
                outlineEditor: {
                    selectedComponents: [0],
                    selectedDrawingId: 'A1',
                    prepareComponentStructuralChange: jest.fn()
                }
            });
        });
        afterEach(() => {
            fontManager.openedFonts = new Map();
            fontManager.currentFontId = null;
        });

        test.each([
            [
                'Add Component',
                (reference) =>
                    canvas.addComponentToDrawing(drawingOf('A'), reference)
            ],
            [
                'Replace Component',
                (reference) =>
                    canvas.commitComponentReferenceChange(
                        drawingOf('A'),
                        drawingOf('A').components[0],
                        reference
                    )
            ]
        ])('%s says why it refuses', async (_name, commit) => {
            await commit('A');
            await commit('C');
            expect(stored('A')).toEqual(['x']);
            expect(notices()).toMatch(SELF);
            expect(notices()).toMatch(LOOP);
        });
    });
});
