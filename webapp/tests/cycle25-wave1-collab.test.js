const Y = require('../js/rust-yrs');
const {
    PatchSyncEngine,
    historyEntryChangesInterpolationStructure
} = require('../js/patch-sync-engine');
const { WindowSync } = require('../js/window-sync');
const { withFullReplayValues } = require('../js/collaboration-message');
const {
    openRustDoc,
    closeRustDoc,
    createRustDocArrayProxyAtPath
} = require('../js/rust-doc-store');

describe('Cycle 25 Wave 1 Collab & Memory fixes', () => {
    test('CT-98: nested com.schriftgestalt.Glyphs.attr stroke topology changes are detected while numeric width changes stay non-structural', () => {
        // Whole format_specific object toggle of nested strokeWidth 0 -> 20
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'set',
                path: 'glyphs.A.layers.L1.shapes.0.format_specific',
                oldValue: {
                    'com.schriftgestalt.Glyphs.attr': { strokeWidth: 0 }
                },
                newValue: {
                    'com.schriftgestalt.Glyphs.attr': { strokeWidth: 20 }
                }
            })
        ).toBe(true);

        // Numeric strokeWidth change 20 -> 40 is non-structural
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'set',
                path: 'glyphs.A.layers.L1.shapes.0.format_specific',
                oldValue: {
                    'com.schriftgestalt.Glyphs.attr': { strokeWidth: 20 }
                },
                newValue: {
                    'com.schriftgestalt.Glyphs.attr': { strokeWidth: 40 }
                }
            })
        ).toBe(false);

        // Direct Glyphs.attr object lineJoin change
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'set',
                path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.schriftgestalt.Glyphs.attr',
                oldValue: { strokeWidth: 20, lineJoin: 0 },
                newValue: { strokeWidth: 20, lineJoin: 1 }
            })
        ).toBe(true);

        // Nested sub-path strokeWidth 0 -> 30 vs 20 -> 30
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'set',
                path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.schriftgestalt.Glyphs.attr.strokeWidth',
                oldValue: 0,
                newValue: 30
            })
        ).toBe(true);
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'set',
                path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.schriftgestalt.Glyphs.attr.strokeWidth',
                oldValue: 20,
                newValue: 30
            })
        ).toBe(false);
    });

    test('PM-189: WindowSync skips outbound broadcast on main with 0 peers, and withFullReplayValues preserves plain refs while cloning RustDoc proxies', () => {
        const prevWindowRole = window.windowRole;
        const prevBC = global.BroadcastChannel;
        class FakeBC {
            constructor() {}
            postMessage() {}
            close() {}
        }
        global.BroadcastChannel = FakeBC;
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        let capturedLocalListener = null;
        const bridge = {
            onLocalUpdate: (cb) => {
                capturedLocalListener = cb;
            },
            offLocalUpdate: () => {},
            onGlyphRevisionFeed: () => () => {},
            onDocumentLoaded: () => () => {},
            onReadOnlyChanged: () => () => {}
        };
        const sync = new WindowSync(bridge, { channelName: 'pm189-test' });
        const queueSpy = jest.spyOn(sync, '_queueOutboundBroadcast');
        try {
            expect(capturedLocalListener).toBeTruthy();
            capturedLocalListener(
                new Uint8Array([1, 2]),
                { changes: [], metadata: {} },
                [],
                'font-core'
            );
            expect(queueSpy).not.toHaveBeenCalled();
        } finally {
            sync.destroy();
            window.windowRole = prevWindowRole;
            global.BroadcastChannel = prevBC;
        }

        // Plain JS replay values are passed by reference (zero deep clone)
        const plainOld = { shapes: [{ x: 1 }] };
        const plainNew = { shapes: [{ x: 2 }] };
        const envelope = {
            id: 'env-1',
            sequence: 1,
            timestamp: 1,
            windowId: 'w1',
            windowRoleLabel: 'Main',
            historyItemId: 'h1',
            historyAction: 'change',
            label: 'Edit',
            summary: 'Edit',
            source: 'local',
            editSource: null,
            undoScope: 'layer',
            undoSurfaceAffinity: 'canvas',
            metadata: {
                changedGlyphNames: ['A'],
                changedLayerIds: ['L1'],
                workerReplayTargets: []
            },
            changes: [{ op: 'set', path: 'glyphs.A.layers.L1.shapes' }]
        };
        const filledPlain = withFullReplayValues(envelope, [
            {
                op: 'set',
                path: 'glyphs.A.layers.L1.shapes',
                oldValue: plainOld,
                newValue: plainNew
            }
        ]);
        expect(filledPlain.changes[0].replayOldValue).toBe(plainOld);
        expect(filledPlain.changes[0].replayNewValue).toBe(plainNew);

        // RustDoc proxy replay value IS cloned to plain JS
        const handle = openRustDoc({
            upm: 1000,
            axes: [],
            masters: [],
            instances: [],
            glyphs: [{ id: 'g1', name: 'A', codepoints: [65], layers: [] }]
        });
        try {
            const glyphsProxy = createRustDocArrayProxyAtPath(handle, [
                'glyphs'
            ]);
            const filledProxy = withFullReplayValues(envelope, [
                {
                    op: 'set',
                    path: 'glyphs.A.layers.L1.shapes',
                    oldValue: glyphsProxy,
                    newValue: plainNew
                }
            ]);
            expect(filledProxy.changes[0].replayOldValue).not.toBe(glyphsProxy);
            expect(Array.isArray(filledProxy.changes[0].replayOldValue)).toBe(
                true
            );
            expect(filledProxy.changes[0].replayNewValue).toBe(plainNew);
        } finally {
            closeRustDoc(handle);
        }
    });

    test('PM-190: _sweepTombstonedDormantShards tears down dormant tombstoned shards without linked peers', () => {
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-live',
                    name: 'A',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'L1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ],
            glyphCatalog: {
                'g-dead': { name: 'B', deleted: true }
            },
            features: { features: [], prefixes: {}, classes: {} }
        };
        const engine = new PatchSyncEngine('win-pm190');
        engine.initFromJson(fontData);
        const unloaded = [];
        engine._workerDocumentUnloadCallback = (ids) => unloaded.push(...ids);

        // Insert a dormant tombstoned shard (empty Y.Doc state -> tombstoned)
        const emptyDoc = new Y.Doc({ gc: false });
        const emptyBytes = Y.encodeStateAsUpdate(emptyDoc);
        emptyDoc.destroy();
        engine._glyphShards.set('g-dead', {
            kind: 'dormant',
            bytes: emptyBytes,
            checkpointSha256: null,
            syncRevision: null,
            storedName: null
        });

        engine._sweepTombstonedDormantShards();
        expect(engine._glyphShards.has('g-dead')).toBe(false);
        expect(engine._glyphShards.has('g-live')).toBe(true);
        expect(unloaded).toContain('glyph:g-dead');
        engine.destroy();
    });
});
