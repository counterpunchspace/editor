/**
 * Regression test for multi-document local `uiBatch` commits whose shards carry
 * per-document `entries` (e.g. `endTransaction` multi-glyph cascades like
 * `Set width` or `Drag anchor`, undo/redo, and stranded outboxes) vs bulk
 * commits whose shards all share the exact same `entries` array.
 *
 * Non-final shards in a per-document `uiBatch` MUST NOT be skipped: both
 * `glyphChanged` overview invalidation and `documentState.changes.recordEntries`
 * must receive every glyph in the batch, not only the final shard.
 */

const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    resetCommittedUiRefreshCoalescer
} = require('../js/change-bridge-init');
const { fontCompilation } = require('../js/font-compilation');
const { createLogEntry } = require('../js/change-log');

function makeThreeGlyphFont() {
    const makeGlyph = (name, width) => ({
        name,
        category: 'Base',
        exported: true,
        codepoints: [],
        layers: [
            {
                id: 'M1',
                name: 'Regular',
                width,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: [],
                anchors: []
            }
        ]
    });
    return {
        upm: 1000,
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 100,
                max: 900
            }
        ],
        masters: [
            { id: 'M1', name: { dflt: 'Regular' }, location: { wght: 100 } }
        ],
        glyphs: [
            makeGlyph('a_o', 960),
            makeGlyph('o', 500),
            makeGlyph('odieresis', 500)
        ]
    };
}

describe('local uiBatch per-document entries vs sharedEntries', () => {
    let glyphChangedEvents;
    let glyphChangedListener;
    let recordedTrackerPaths;

    beforeEach(() => {
        resetCommittedUiRefreshCoalescer();
        glyphChangedEvents = [];
        recordedTrackerPaths = [];
        glyphChangedListener = (event) => {
            glyphChangedEvents.push(event.detail);
        };
        window.addEventListener('glyphChanged', glyphChangedListener);
        fontCompilation.isInitialized = false;
        jest.spyOn(
            fontCompilation,
            'seedWorkerDocumentSet'
        ).mockResolvedValue();
        jest.spyOn(
            fontCompilation,
            'awaitWorkerDocumentReadyForCompile'
        ).mockResolvedValue();
        window.windowRole = {
            isLinkedWindow: () => false,
            getRoleLabel: () => 'Main'
        };
        window.autoCompileManager = {
            getStatus: () => ({ isEnabled: false, isStartupBlocked: false }),
            checkAndSchedule: jest.fn()
        };
        window.glyphCanvas = {
            outlineEditor: { active: false },
            clearIdleViewLock: jest.fn()
        };
        window.fontManager = {
            currentFont: {
                documentState: {
                    changes: {
                        recordEntries: jest.fn((entries) => {
                            for (const e of entries) {
                                if (e?.path) recordedTrackerPaths.push(e.path);
                            }
                        })
                    }
                },
                markDirty: jest.fn(),
                requestRecompileWithoutDataChange: jest.fn()
            },
            updateDirtyIndicator: jest.fn().mockResolvedValue()
        };
    });

    afterEach(() => {
        window.removeEventListener('glyphChanged', glyphChangedListener);
        window.patchSyncEngine?.destroy?.();
        window.windowSync?.destroy?.();
        delete window.patchSyncEngine;
        delete window.windowSync;
        delete window.currentFontModel;
        jest.restoreAllMocks();
    });

    test('multi-glyph local transaction dispatches glyphChanged and records the save tracker for ALL shards, not just the last', async () => {
        const fontData = makeThreeGlyphFont();
        window.dispatchEvent(
            new CustomEvent('fontModelReady', {
                detail: {
                    path: '/tmp/ThreeGlyphs.glyphs',
                    babelfontData: fontData
                }
            })
        );
        const bridge = window.patchSyncEngine;
        expect(bridge).toBeInstanceOf(PatchSyncEngine);

        const observedBatches = [];
        bridge.onCommittedChange((entries, context) => {
            if (context.origin === 'local' && context.uiBatch) {
                observedBatches.push({
                    documentId: context.documentId,
                    uiBatch: context.uiBatch,
                    paths: entries.map((e) => e.path)
                });
            }
        });

        bridge.beginTransaction('Set width', null, {
            compileChangeSource: 'property-panel-width',
            compileEditType: 'sidebearing'
        });
        bridge.recordChange(
            ['glyphs', 'a_o', 'layers', 'M1'],
            'width',
            960,
            988
        );
        bridge.recordChange(['glyphs', 'o', 'layers', 'M1'], 'width', 500, 528);
        bridge.recordChange(
            ['glyphs', 'odieresis', 'layers', 'M1'],
            'width',
            500,
            528
        );
        bridge.endTransaction();

        // Wait for the serialized committed-change refresh queue to settle.
        await new Promise((r) => setTimeout(r, 30));

        // Per-document transaction emits 3 shards without `sharedEntries`.
        expect(observedBatches).toHaveLength(3);
        for (const item of observedBatches) {
            expect(item.uiBatch.sharedEntries).toBeUndefined();
        }

        // Every glyph in the batch must be invalidated via `glyphChanged`.
        const notifiedGlyphs = new Set();
        for (const detail of glyphChangedEvents) {
            if (Array.isArray(detail?.glyphNames)) {
                for (const name of detail.glyphNames) notifiedGlyphs.add(name);
            } else if (detail?.glyphName) {
                notifiedGlyphs.add(detail.glyphName);
            }
        }
        expect(notifiedGlyphs.has('a_o')).toBe(true);
        expect(notifiedGlyphs.has('o')).toBe(true);
        expect(notifiedGlyphs.has('odieresis')).toBe(true);

        // the save tracker must also see every glyph's entry, not just the last shard.
        expect(recordedTrackerPaths.some((p) => p.includes('glyphs.a_o'))).toBe(
            true
        );
        expect(recordedTrackerPaths.some((p) => p.includes('glyphs.o'))).toBe(
            true
        );
        expect(
            recordedTrackerPaths.some((p) => p.includes('glyphs.odieresis'))
        ).toBe(true);
    });

    test('sharedEntries bulk uiBatch deduplicates the save tracker and still dispatches glyphChanged for all glyphs', async () => {
        const fontData = makeThreeGlyphFont();
        window.dispatchEvent(
            new CustomEvent('fontModelReady', {
                detail: {
                    path: '/tmp/ThreeGlyphsBulk.glyphs',
                    babelfontData: fontData
                }
            })
        );
        const bridge = window.patchSyncEngine;
        expect(bridge).toBeInstanceOf(PatchSyncEngine);

        const sharedEntries = [
            createLogEntry({
                timestamp: 1,
                windowId: bridge.windowId,
                windowRoleLabel: 'Main',
                transactionLabel: 'Add station',
                transactionId: null,
                op: 'set',
                path: 'glyphs.a_o:layers.M2',
                oldValue: undefined,
                newValue: 'M2'
            }),
            createLogEntry({
                timestamp: 1,
                windowId: bridge.windowId,
                windowRoleLabel: 'Main',
                transactionLabel: 'Add station',
                transactionId: null,
                op: 'set',
                path: 'glyphs.o:layers.M2',
                oldValue: undefined,
                newValue: 'M2'
            })
        ];

        // Emit a synthetic 2-shard sharedEntries uiBatch directly through
        // PatchSyncEngine's committed-change listeners.
        const recordEntriesSpy =
            window.fontManager.currentFont.documentState.changes.recordEntries;
        const dummyUpdate = new Uint8Array([0]);
        for (const cb of bridge._committedChangeListeners) {
            cb(sharedEntries, {
                origin: 'local',
                update: dummyUpdate,
                documentId: 'glyph:a_o',
                uiBatch: {
                    id: 'shared-batch-1',
                    index: 0,
                    count: 2,
                    sharedEntries: true
                }
            });
        }
        for (const cb of bridge._committedChangeListeners) {
            cb(sharedEntries, {
                origin: 'local',
                update: dummyUpdate,
                documentId: 'glyph:o',
                uiBatch: {
                    id: 'shared-batch-1',
                    index: 1,
                    count: 2,
                    sharedEntries: true
                }
            });
        }

        await new Promise((r) => setTimeout(r, 30));

        // the save tracker only ran once (shard 0), not twice.
        expect(recordEntriesSpy).toHaveBeenCalledTimes(1);

        // Both glyphs in the shared commit received glyphChanged.
        const notifiedGlyphs = new Set();
        for (const detail of glyphChangedEvents) {
            if (Array.isArray(detail?.glyphNames)) {
                for (const name of detail.glyphNames) notifiedGlyphs.add(name);
            } else if (detail?.glyphName) {
                notifiedGlyphs.add(detail.glyphName);
            }
        }
        expect(notifiedGlyphs.has('a_o')).toBe(true);
        expect(notifiedGlyphs.has('o')).toBe(true);
    });
});
