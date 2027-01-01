import { Font } from '../js/babelfont-model';
import { PatchSyncEngine, ReadOnlyFontError } from '../js/patch-sync-engine';
import * as rustDocStore from '../js/rust-doc-store';

function makeTransformCascadeFontData() {
    const nodes = [];
    for (let i = 0; i < 8; i += 1) {
        nodes.push({
            id: `n-${i}`,
            x: 100 + i * 25,
            y: i % 2 === 0 ? 0 : 400,
            nodetype: 'Line'
        });
    }
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'PM8Test' } },
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'p',
                id: 'id-p',
                category: 'Base',
                codepoints: [112],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [{ id: 'path-1', closed: true, nodes }],
                        anchors: [
                            { id: 'anc-top', name: 'top', x: 250, y: 500 },
                            { id: 'anc-bot', name: 'bottom', x: 250, y: 0 }
                        ],
                        guides: []
                    }
                ]
            },
            {
                name: 'dotaccent',
                id: 'id-dotaccent',
                category: 'Mark',
                codepoints: [729],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 0,
                        shapes: [
                            {
                                id: 'path-dot',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'd-0',
                                        x: 0,
                                        y: 600,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'd-1',
                                        x: 50,
                                        y: 600,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'd-2',
                                        x: 50,
                                        y: 650,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'd-3',
                                        x: 0,
                                        y: 650,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [
                            { id: 'anc-_top', name: '_top', x: 25, y: 600 }
                        ],
                        guides: []
                    }
                ]
            },
            {
                name: 'pdot',
                id: 'id-pdot',
                category: 'Base',
                codepoints: [],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        format_specific: {
                            'space.counterpunch': {
                                metricsKey: '=p'
                            }
                        },
                        shapes: [
                            {
                                id: 'comp-p',
                                reference: 'p',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'space.counterpunch': {
                                        automaticAlignment: true
                                    }
                                }
                            },
                            {
                                id: 'comp-dot',
                                reference: 'dotaccent',
                                transform: {
                                    translation: [225, -100],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'space.counterpunch': {
                                        automaticAlignment: true
                                    }
                                }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 47 Wave 8 — PM-8: In-transaction batching & O(N) net-op reduction', () => {
    const origFontManager = window.fontManager;
    const origChangeBridge = window.changeBridge;

    afterEach(() => {
        jest.restoreAllMocks();
        window.fontManager = origFontManager;
        window.changeBridge = origChangeBridge;
    });

    function setupConnectedFontAndEngine() {
        const fontData = makeTransformCascadeFontData();
        const font = Font.fromData(fontData);
        // Enable automaticAlignment on pdot components using the model setter
        // so the exact format_specific key expected by Rust cascade is set.
        const pdotDrawing = font.findGlyph('pdot').drawings[0];
        pdotDrawing.shapes[0].asComponent().automaticAlignment = true;
        pdotDrawing.shapes[1].asComponent().automaticAlignment = true;
        const engine = new PatchSyncEngine({ windowId: 'pm8-win' });
        engine.initFromJson(font.toJSON());
        window.changeBridge = engine;
        window.fontManager = {
            currentFont: {
                fontModel: font,
                fontData: font.toJSON()
            }
        };
        return { font, engine };
    }

    test('moving multiple nodes & anchors inside a transaction skips per-coordinate Rust cascade and recomposes dependents once at endTransaction()', () => {
        const { font, engine } = setupConnectedFontAndEngine();
        const moveNodeSpy = jest.spyOn(rustDocStore, 'runRustMoveNodeWithDiff');
        const moveAnchorSpy = jest.spyOn(
            rustDocStore,
            'runRustMoveAnchorWithDiff'
        );
        const cascadeSpy = jest.spyOn(
            rustDocStore,
            'runRustRecomposeCascadeWithDiff'
        );

        const pDrawing = font.findGlyph('p').drawings[0];
        const path = pDrawing.shapes[0].asPath();
        const anchors = pDrawing.anchors;

        engine.beginTransaction('Transform rotate', null, {
            compileChangeSource: 'outline',
            compileEditType: null
        });
        for (const node of path.nodes) {
            const x = node.x;
            const y = node.y;
            node.x = Math.round(x + 30);
            node.y = Math.round(y - 15);
        }
        for (const anchor of anchors) {
            anchor.x = anchor.x + 40;
            anchor.y = anchor.y + 20;
        }
        // Zero per-coordinate Rust cascade calls while transaction is open.
        expect(moveNodeSpy).not.toHaveBeenCalled();
        expect(moveAnchorSpy).not.toHaveBeenCalled();

        engine.endTransaction();

        // Still zero per-coordinate Rust cascade calls; a single batched cascade ran at close.
        expect(moveNodeSpy).not.toHaveBeenCalled();
        expect(moveAnchorSpy).not.toHaveBeenCalled();
        expect(cascadeSpy).toHaveBeenCalledTimes(1);

        // Verify mutated coordinates persisted and dependent auto-aligned component updated.
        expect(path.nodes[0].x).toBe(130);
        expect(path.nodes[0].y).toBe(-15);
        expect(anchors[0].x).toBe(290);
        expect(anchors[0].y).toBe(520);

        const pdotDrawing = font.findGlyph('pdot').drawings[0];
        const dotComp = pdotDrawing.shapes[1].asComponent();
        // `p` top anchor moved from (250, 500) -> (290, 520), `dotaccent` _top is (25, 600),
        // so auto-aligned translation should be (290 - 25, 520 - 600) = [265, -80].
        expect(dotComp.transform.translation).toEqual([265, -80]);
    });

    test('single-op node and anchor writes outside a transaction keep the existing Rust cascade fast path', () => {
        const { font } = setupConnectedFontAndEngine();
        const moveNodeSpy = jest.spyOn(rustDocStore, 'runRustMoveNodeWithDiff');
        const moveAnchorSpy = jest.spyOn(
            rustDocStore,
            'runRustMoveAnchorWithDiff'
        );

        const pDrawing = font.findGlyph('p').drawings[0];
        const node = pDrawing.shapes[0].asPath().nodes[0];
        const anchor = pDrawing.anchors[0];

        node.x = 111;
        expect(moveNodeSpy).toHaveBeenCalledTimes(1);

        anchor.x = 275;
        expect(moveAnchorSpy).toHaveBeenCalledTimes(1);
    });

    test('ReadOnlyFontError and sandbox write guard still fire identically inside and outside transactions', () => {
        const { font, engine } = setupConnectedFontAndEngine();
        const pDrawing = font.findGlyph('p').drawings[0];
        const node = pDrawing.shapes[0].asPath().nodes[0];
        const anchor = pDrawing.anchors[0];

        // 1. Sandbox write guard fires inside a transaction.
        const workHandle = rustDocStore.copyRustDoc(font._docHandle);
        const release = rustDocStore.enterSandboxWriteGuard(workHandle);
        try {
            engine.beginTransaction('Guarded transform', null, {
                compileChangeSource: 'outline',
                compileEditType: null
            });
            try {
                expect(() => {
                    node.x = 999;
                }).toThrow(/sandbox write guard/i);
                expect(() => {
                    anchor.x = 999;
                }).toThrow(/sandbox write guard/i);
            } finally {
                engine.abortTransaction();
            }
        } finally {
            release();
            rustDocStore.closeRustDoc(workHandle);
        }

        // 2. ReadOnlyFontError fires on read-only engine both inside and outside transactions.
        engine.setReadOnly('View-only test');
        expect(() => {
            node.x = 222;
        }).toThrow(ReadOnlyFontError);
        expect(() => {
            anchor.x = 222;
        }).toThrow(ReadOnlyFontError);

        engine.beginTransaction('Read-only tx', null, {
            compileChangeSource: 'outline',
            compileEditType: null
        });
        node.x = 333;
        anchor.x = 333;
        expect(() => {
            engine.endTransaction();
        }).toThrow(ReadOnlyFontError);
    });

    test('_reduceToNetChangingOperations matches O(N^2) reference semantics for leaf, ancestor/descendant, numeric/string, and empty-path overlaps', () => {
        const engine = new PatchSyncEngine({ windowId: 'pm8-reduce' });
        engine.initFromJson(makeTransformCascadeFontData());

        const referenceReduce = (operations) => {
            const pathsOverlap = (a, b) => {
                const minLen = Math.min(a.length, b.length);
                for (let i = 0; i < minLen; i += 1) {
                    if (String(a[i]) !== String(b[i])) return false;
                }
                return true;
            };
            const slots = [];
            const lastSlotIndexByPathKey = new Map();
            for (const operation of operations) {
                const applyPath = engine._toYDocPath(
                    operation.applyPath ?? operation.path
                );
                let pathKey = '';
                for (let i = 0; i < applyPath.length; i += 1) {
                    const seg = applyPath[i];
                    if (i > 0) pathKey += '\u0000';
                    pathKey += typeof seg === 'number' ? `#${seg}` : `$${seg}`;
                }
                const finalValue =
                    operation.op === 'remove'
                        ? undefined
                        : operation.applyNewValue === undefined
                          ? operation.newValue
                          : operation.applyNewValue;
                const originalValue =
                    operation.applyOldValue === undefined
                        ? operation.oldValue
                        : operation.applyOldValue;
                const isSnapshotOp =
                    operation.applyMode === 'drawing-snapshot' ||
                    operation.applyMode === 'glyph-snapshot' ||
                    operation.applyMode === 'font-snapshot';
                if (
                    operation.op === 'add' ||
                    operation.op === 'remove' ||
                    isSnapshotOp
                ) {
                    lastSlotIndexByPathKey.set(pathKey, slots.length);
                    slots.push({
                        pathKey,
                        applyPath,
                        first: operation,
                        last: operation,
                        originalValue,
                        finalValue,
                        coalesceable: false
                    });
                    continue;
                }
                const priorIndex = lastSlotIndexByPathKey.get(pathKey);
                let mergeIndex = -1;
                if (
                    priorIndex !== undefined &&
                    slots[priorIndex].coalesceable
                ) {
                    let blocked = false;
                    for (let i = slots.length - 1; i > priorIndex; i -= 1) {
                        if (pathsOverlap(slots[i].applyPath, applyPath)) {
                            blocked = true;
                            break;
                        }
                    }
                    if (!blocked) mergeIndex = priorIndex;
                }
                if (mergeIndex >= 0) {
                    slots[mergeIndex].last = operation;
                    slots[mergeIndex].finalValue = finalValue;
                } else {
                    lastSlotIndexByPathKey.set(pathKey, slots.length);
                    slots.push({
                        pathKey,
                        applyPath,
                        first: operation,
                        last: operation,
                        originalValue,
                        finalValue,
                        coalesceable: true
                    });
                }
            }
            const collapsed = [];
            for (const entry of slots) {
                if (
                    entry.coalesceable &&
                    engine._isDeepEqual(entry.originalValue, entry.finalValue)
                )
                    continue;
                const { first, last } = entry;
                if (first === last) {
                    collapsed.push(last);
                    continue;
                }
                collapsed.push({
                    ...last,
                    op:
                        last.op === 'remove'
                            ? 'remove'
                            : first.op === 'add'
                              ? 'add'
                              : last.op,
                    oldValue: entry.originalValue,
                    newValue:
                        last.op === 'remove' ? last.newValue : entry.finalValue,
                    applyOldValue: entry.originalValue,
                    applyNewValue: entry.finalValue
                });
            }
            return collapsed;
        };

        // 1. Many non-overlapping leaf nodePositionsById writes (2x80 -> 80)
        const leafOps = [];
        for (let i = 0; i < 80; i += 1) {
            leafOps.push({
                op: 'set',
                path: [
                    'glyphs',
                    'p',
                    'layers',
                    'M1',
                    'nodePositionsById',
                    `n-${i}`
                ],
                oldValue: `${i} 0`,
                newValue: `${i + 10} 0`
            });
            leafOps.push({
                op: 'set',
                path: [
                    'glyphs',
                    'p',
                    'layers',
                    'M1',
                    'nodePositionsById',
                    `n-${i}`
                ],
                oldValue: `${i + 10} 0`,
                newValue: `${i + 10} 20`
            });
        }
        const reducedLeaves = engine._reduceToNetChangingOperations(leafOps);
        expect(reducedLeaves).toHaveLength(80);
        expect(reducedLeaves).toEqual(referenceReduce(leafOps));

        // 2. Complex overlapping ancestor/descendant, numeric/string, snapshot, and root barriers
        const mixedOps = [
            // Child set, then ancestor set, then child set -> ancestor blocks coalescing
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'anchors', 0, 'x'],
                oldValue: 1,
                newValue: 2
            },
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'anchors', 0],
                oldValue: { x: 2 },
                newValue: { x: 5 }
            },
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'anchors', 0, 'x'],
                oldValue: 5,
                newValue: 6
            },
            // Parent set, then descendant set, then parent set -> descendant blocks coalescing
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'anchors', 1],
                oldValue: { x: 10 },
                newValue: { x: 20 }
            },
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'anchors', 1, 'y'],
                oldValue: 0,
                newValue: 9
            },
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'anchors', 1],
                oldValue: { x: 20, y: 9 },
                newValue: { x: 30, y: 9 }
            },
            // Numeric 0 vs string '0' overlap barrier
            {
                op: 'set',
                path: ['masters', 0, 'kerning', 'a/a'],
                oldValue: 0,
                newValue: 10
            },
            {
                op: 'set',
                path: ['masters', '0', 'kerning', 'a/a'],
                oldValue: 10,
                newValue: 15
            },
            {
                op: 'set',
                path: ['masters', 0, 'kerning', 'a/a'],
                oldValue: 15,
                newValue: 20
            },
            // Disjoint leaf that reverts to original -> dropped as no-op
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'width'],
                oldValue: 600,
                newValue: 650
            },
            {
                op: 'set',
                path: ['glyphs', 'p', 'layers', 'M1', 'width'],
                oldValue: 650,
                newValue: 600
            },
            // Empty root path barrier
            { op: 'set', path: ['upm'], oldValue: 1000, newValue: 1200 },
            {
                op: 'set',
                path: [],
                oldValue: { upm: 1200 },
                newValue: { upm: 1500 }
            },
            { op: 'set', path: ['upm'], oldValue: 1500, newValue: 1600 }
        ];
        expect(engine._reduceToNetChangingOperations(mixedOps)).toEqual(
            referenceReduce(mixedOps)
        );
    });
});
