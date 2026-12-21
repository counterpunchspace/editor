import {
    Font,
    cloneJsonValue,
    computeDrawingFingerprintFromJson
} from '../js/babelfont-model';
import {
    createRustDocRootView,
    getRustDocHandle,
    openRustDoc,
    snapshotRustDocProxy
} from '../js/rust-doc-store';

function makeDecomposeFontJson() {
    return {
        format_version: 3,
        upm: 1000,
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {}
            }
        ],
        glyphs: [
            {
                name: 'a',
                production_name: null,
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 200, y: 0, nodetype: 'Line' },
                                    { x: 200, y: 500, nodetype: 'Line' }
                                ],
                                closed: true
                            },
                            {
                                nodes: [
                                    { x: 250, y: 0, nodetype: 'Line' },
                                    { x: 450, y: 0, nodetype: 'Line' },
                                    { x: 450, y: 500, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 250, y: 520 }]
                    }
                ],
                exported: true
            },
            {
                name: 'adieresis',
                production_name: null,
                category: 'Base',
                codepoints: [228],
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                reference: 'a',
                                transform: [1, 0, 0, 1, 10, 20]
                            }
                        ]
                    }
                ],
                exported: true
            }
        ]
    };
}

describe('Cycle 32 Wave 1 App fixes (PM-262, PM-265, PM-266)', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.currentFontModel;
        jest.restoreAllMocks();
    });

    test('PM-266: Drawing.fingerprint matches computeDrawingFingerprintFromJson with 0 JSON.stringify on RustDoc', () => {
        const raw = makeDecomposeFontJson();
        const handle = openRustDoc(JSON.stringify(raw));
        const rootView = createRustDocRootView(handle);
        const font = new Font(rootView);
        const drawing = font.findGlyph('a').findDrawingById('M1');
        const expected = computeDrawingFingerprintFromJson(
            raw.glyphs[0].layers[0]
        );

        const stringifySpy = jest.spyOn(JSON, 'stringify');
        const actual = drawing.fingerprint;
        expect(actual).toBe(expected);
        // Never serializes the drawing or proxy object (only path tuples for encodePath if needed).
        for (const [arg] of stringifySpy.mock.calls) {
            expect(Array.isArray(arg)).toBe(true);
            expect(arg[0]).toBe('glyphs');
        }
    });

    test('PM-266: snapshotRustDocProxy isolates read-window cache hits and avoids JSON.stringify on cache miss', () => {
        const raw = makeDecomposeFontJson();
        const handle = openRustDoc(JSON.stringify(raw));
        const rootView = createRustDocRootView(handle);

        const layerProxy = rootView.glyphs[0].layers[0];
        expect(getRustDocHandle(layerProxy)).toBe(handle);
        const stringifySpy = jest.spyOn(JSON, 'stringify');

        // Cache miss on sub-path -> single-pass parse (only encodePath uses JSON.stringify, never the proxy/payload)
        const snap1 = snapshotRustDocProxy(layerProxy);
        expect(getRustDocHandle(snap1)).toBeNull();
        expect(snap1.width).toBe(500);
        for (const [arg] of stringifySpy.mock.calls) {
            expect(Array.isArray(arg)).toBe(true);
            expect(arg[0]).toBe('glyphs');
        }

        // Read-window cache hit (path length 5: glyphs[0].layers[0].anchors) -> 0 JSON.stringify & isolated clone
        const anchorsProxy = layerProxy.anchors;
        expect(getRustDocHandle(anchorsProxy)).toBe(handle);
        stringifySpy.mockClear();
        const anchorsSnap1 = snapshotRustDocProxy(anchorsProxy);
        expect(getRustDocHandle(anchorsSnap1)).toBeNull();
        expect(anchorsSnap1[0].x).toBe(250);
        expect(stringifySpy).not.toHaveBeenCalled();

        // Mutate anchorsSnap1 and verify subsequent snapshotRustDocProxy / cloneJsonValue are isolated from the read window
        anchorsSnap1[0].x = -12345;
        const anchorsSnap2 = cloneJsonValue(anchorsProxy);
        expect(getRustDocHandle(anchorsSnap2)).toBeNull();
        expect(anchorsSnap2[0].x).toBe(250);
        expect(stringifySpy).not.toHaveBeenCalled();
    });

    test('PM-262: Component.decompose() wraps removeShape + insertShapeAt in one atomic bridge transaction', () => {
        const font = new Font(makeDecomposeFontJson());
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        const recordChange = jest.fn();
        const recordAdd = jest.fn();
        const recordRemove = jest.fn();
        window.fontManager = { currentFont: { fontModel: font } };
        window.patchSyncEngine = {
            assertLocalWriteAllowed: jest.fn(),
            beginTransaction,
            endTransaction,
            abortTransaction,
            recordChange,
            recordAdd,
            recordRemove
        };

        const compGlyph = font.findGlyph('adieresis');
        const drawing = compGlyph.findDrawingById('M1');
        const comp = drawing.components[0];
        const insertedCount = comp.decompose();

        expect(insertedCount).toBe(2);
        expect(drawing.components.length).toBe(0);
        expect(drawing.paths.length).toBe(2);
        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(beginTransaction).toHaveBeenCalledWith(
            'Decompose component',
            null,
            expect.objectContaining({
                compileChangeSource: 'component-property'
            })
        );
        expect(endTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).not.toHaveBeenCalled();
    });
});
