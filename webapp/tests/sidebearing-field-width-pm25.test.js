/** PM-25: the sidebearing fields change the width, with or without a selected handle. */
const { freshState } = require('./helpers/document-state');
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const fontManager = require('../js/font-manager').default;

const transform = () => ({
    translation: [0, 0],
    scale: [1, 1],
    rotation: 0,
    skew: [0, 0],
    order: 'RestOfTheWorld'
});
const box = (left, right) => ({
    nodes: [
        [left, 0],
        [right, 0],
        [right, 100],
        [left, 100]
    ].map(([x, y]) => ({ x, y, nodetype: 'Line' })),
    closed: true
});
const glyph = (name, codepoint, layer) => ({
    name,
    id: `id-${name}`,
    category: 'Base',
    codepoints: codepoint ? [codepoint] : [],
    exported: true,
    layers: [
        {
            id: 'M1',
            width: 300,
            master: { type: 'DefaultForMaster', master: 'M1' },
            shapes: [],
            anchors: [],
            guides: [],
            ...layer
        }
    ]
});
const fontJson = () => ({
    upm: 1000,
    version: [1, 0],
    axes: [],
    instances: [],
    masters: [
        {
            id: 'M1',
            name: { dflt: 'Regular' },
            location: {},
            guides: [],
            metrics: {},
            kerning: {}
        }
    ],
    glyphs: [
        glyph('a', 97, {
            shapes: [
                box(50, 250),
                { reference: 'dot', transform: transform() }
            ],
            anchors: [{ name: 'top', x: 150, y: 100 }]
        }),
        glyph('b', 98, { shapes: [box(20, 200)] }),
        glyph('dot', null, { width: 100, shapes: [box(100, 120)] }),
        // Automatic alignment: follows a.
        glyph('alpha', 945, {
            shapes: [
                {
                    reference: 'a',
                    transform: transform(),
                    format_specific: {
                        'com.schriftgestalt.Glyphs.alignment': 1
                    }
                }
            ]
        })
    ],
    features: { classes: {}, prefixes: {}, features: [] }
});

describe('PM-25 sidebearing fields', () => {
    const saved = {};
    let engine;
    let peer;
    let canvas;
    let editor;

    const drawingOf = (name) =>
        window.currentFontModel.findGlyph(name).drawings[0];
    const read = ({ width, shapes, anchors, offset = 0 }) => ({
        width,
        left: Math.min(...shapes[0].nodes.map((node) => node.x)) + offset,
        right: Math.max(...shapes[0].nodes.map((node) => node.x)) + offset,
        ...(shapes[1] && {
            component: shapes[1].transform.translation[0] + offset
        }),
        ...(anchors?.length && { anchor: anchors[0].x + offset })
    });
    const stored = (from, name) =>
        read(
            from
                .captureYDocFontJson()
                .glyphs.find((candidate) => candidate.name === name).layers[0]
        );
    /** The same numbers everywhere the drawing is kept. */
    const expectEverywhere = (name, expected) => {
        const { width } = expected;
        expect(stored(engine, name)).toEqual(expected);
        expect(stored(peer, name)).toEqual(expected);
        expect(drawingOf(name).width).toBe(width);
        expect(drawingOf(name).lsb).toBe(expected.left);
        expect(drawingOf(name).rsb).toBe(width - expected.right);
        if (editor.currentGlyphName === name) {
            expect(editor.getCurrentDrawingDataFromStack().width).toBe(width);
            expect(editor.getCurrentDirectSidebearing('left')).toBe(
                expected.left
            );
        }
    };
    const edit = (name) => {
        canvas.getCurrentGlyphName = () => name;
        editor.currentGlyphName = name;
        editor.active = true;
        editor.selectedDrawingId = 'M1';
        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
    };
    const type = (side, value) =>
        canvas.commitPropertyPanelValue(side, String(value));

    beforeEach(() => {
        for (const key of [
            'currentFontModel',
            'patchSyncEngine',
            'changeBridge',
            'fontManager'
        ])
            saved[key] = window[key];
        engine = new PatchSyncEngine('win-pm25');
        engine.initFromJson(fontJson());
        peer = new PatchSyncEngine('peer-pm25');
        peer.setFontJson(fontJson());
        peer.applyDocumentSetState(engine.encodeDocumentSet());
        engine.onLocalUpdate((update, message, entries, documentId) =>
            peer.applyRemoteUpdate(update, entries, undefined, documentId)
        );
        peer.onLocalUpdate((update, message, entries, documentId) =>
            engine.applyRemoteUpdate(update, entries, undefined, documentId)
        );
        const babelfontData = engine.getDocView();
        const fontModel = Font.fromData(babelfontData);
        const opened = {
            babelfontData,
            fontModel,
            documentState: freshState(),
            markDirty: jest.fn()
        };
        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue(opened);
        window.fontManager = fontManager;
        window.currentFontModel = fontModel;
        window.patchSyncEngine = engine;
        window.changeBridge = engine;
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        editor = canvas.outlineEditor;
        edit('a');
    });
    afterEach(() => {
        editor.keyboardPreviewEditFunnel.reset();
        canvas.destroy();
        engine.destroy();
        peer.destroy();
        jest.restoreAllMocks();
        Object.assign(window, saved);
        document.body.innerHTML = '';
    });

    const before = {
        width: 300,
        left: 50,
        right: 250,
        component: 0,
        anchor: 150
    };
    const afterLeft = {
        width: 330,
        left: 80,
        right: 280,
        component: 30,
        anchor: 180
    };
    const afterRight = { ...before, width: 330 };
    const cases = [
        ['left', afterLeft],
        ['right', afterRight]
    ];
    const handles = [null, 'left', 'right'];

    describe.each(cases)('%s field', (side, after) => {
        test.each(handles)('selected handle: %s', async (handle) => {
            if (handle)
                editor.selectedSidebearingHandle = {
                    side: handle,
                    editable: true
                };
            await type(side, 80);
            expectEverywhere('a', after);
            // The aligned composite takes the new width, too.
            expect(drawingOf('alpha').width).toBe(330);
        });

        test('with a point selected', async () => {
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            await type(side, 80);
            expectEverywhere('a', after);
        });

        test('undo and redo', async () => {
            await type(side, 80);
            engine.undo();
            expect(stored(engine, 'a')).toEqual(before);
            expect(stored(peer, 'a')).toEqual(before);
            engine.redo();
            expect(stored(engine, 'a')).toEqual(after);
            expect(stored(peer, 'a')).toEqual(after);
        });

        test('replaces a metrics key, and glyphs with a key to it follow', async () => {
            edit('b');
            await type(side, '=a');
            expect(stored(engine, 'b')[side]).toBe(side === 'left' ? 50 : 200);
            edit('a');
            await type(side, 80);
            expectEverywhere('a', after);
            expect(drawingOf('b')[side === 'left' ? 'lsb' : 'rsb']).toBe(80);
            edit('b');
            await type(side, 10);
            expect(drawingOf('b')[side === 'left' ? 'lsb' : 'rsb']).toBe(10);
            expect(
                side === 'left' ? drawingOf('b').rsb : drawingOf('b').lsb
            ).toBe(side === 'left' ? 100 : 20);
        });

        test('a collaborator’s width and anchor edits stay', async () => {
            // Arrives while the canvas still shows the old drawing.
            const path = ['glyphs', 'a', 'layers', 'M1'];
            peer.recordChange(path, 'width', 300, 400);
            peer.recordChange([...path, 'anchors', 0], 'y', 100, 140);
            expect(drawingOf('a').width).toBe(400);
            expect(editor.getCurrentDrawingDataFromStack().width).toBe(300);
            const right = side === 'right' ? 180 : 80;
            await type(side, right);
            expect(stored(engine, 'a').width).toBe(430);
            expect(drawingOf('a').anchors[0].y).toBe(140);
            expect(stored(peer, 'a')).toEqual(stored(engine, 'a'));
        });

        test('automatic alignment refuses the value', async () => {
            edit('alpha');
            await type(side, 80);
            expect(drawingOf('alpha').width).toBe(300);
            expect(stored(engine, 'a')).toEqual(before);
        });
    });

    test.each([
        [
            'left',
            'ArrowRight',
            { width: 299, left: 49, right: 249, component: -1, anchor: 149 }
        ],
        ['right', 'ArrowRight', { ...before, width: 301 }]
    ])('arrow key on the %s handle', async (side, key, after) => {
        editor.selectedSidebearingHandle = { side, editable: true };
        await editor.onKeyDown({
            key,
            preventDefault: jest.fn(),
            stopPropagation: jest.fn()
        });
        await editor.flushPendingKeyboardPreviewCommit();
        expectEverywhere('a', after);
    });
});
