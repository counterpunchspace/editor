/**
 * Cycle 50 sync & UI audit regression tests:
 *  - SY-4: Caching `storedName` on dormant `GlyphShardState` makes
 *          `isEmptyGlyphDocument` and `recordGlyphRevisions` non-waking for
 *          parked named and empty/tombstoned glyph shards.
 *  - SY-5: `WindowSync.queueLivePreview` emits `live-preview-end` for a
 *          superseded active preview session on rollover (committed or >2s
 *          idle), and `FontInfoManager` resets `suppressFeatureEditorChange`
 *          via `try/finally` when `featuresEditor.setValue` throws.
 */

import { PatchSyncEngine } from '../js/patch-sync-engine';
import { WindowSync } from '../js/window-sync';
import { fontInfoManager } from '../js/font-info';

function makeFontJson(glyphNames = ['A', 'B']) {
    return {
        upm: 1000,
        names: { family_name: { dflt: 'M50Audit' } },
        axes: [],
        masters: [
            {
                id: 'master-regular',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {}
            }
        ],
        instances: [],
        glyphs: glyphNames.map((name, idx) => ({
            name,
            category: 'Base',
            codepoints: [0x41 + idx],
            exported: true,
            layers: [
                {
                    id: `L-${name}`,
                    name: 'Regular',
                    master: {
                        type: 'DefaultForMaster',
                        master: 'master-regular'
                    },
                    width: 600,
                    shapes: [],
                    anchors: []
                }
            ]
        }))
    };
}

describe('Cycle 50 sync & UI audit fixes', () => {
    describe('SY-4: cached storedName keeps dormant glyph shards asleep', () => {
        test('isEmptyGlyphDocument and recordGlyphRevisions do not wake parked named or empty tombstoned shards', () => {
            const engine = new PatchSyncEngine('win-sy4-dormant');
            try {
                engine.initFromJson(makeFontJson(['A', 'B', 'C']));
                const idA = engine._glyphIdByName.get('A');
                const idB = engine._glyphIdByName.get('B');
                expect(idA).toBeTruthy();
                expect(idB).toBeTruthy();

                // Park named glyph A.
                expect(engine._parkGlyphDoc(idA)).toBe(true);
                expect(engine.getGlyphShardState(idA)).toEqual(
                    expect.objectContaining({
                        kind: 'dormant',
                        storedName: 'A'
                    })
                );

                // Empty glyph B (simulating a remote deleted glyph shard) and park it.
                const docB = engine.getGlyphShardState(idB).doc;
                docB.transact(() => {
                    docB.getMap('glyph').clear();
                }, 'system-remote');
                expect(engine._parkGlyphDoc(idB)).toBe(true);
                expect(engine.getGlyphShardState(idB)).toEqual(
                    expect.objectContaining({
                        kind: 'dormant',
                        storedName: null
                    })
                );

                // Mark B as tombstoned in the catalog so recordGlyphRevisions hits skipDeletedFetch.
                engine.getDocView().format_specific = {
                    'com.counterpunch.cloud': {
                        glyphCatalog: {
                            [idB]: {
                                glyphId: idB,
                                name: 'B',
                                deleted: true
                            }
                        }
                    }
                };

                const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');

                expect(engine.isEmptyGlyphDocument(`glyph:${idA}`)).toBe(false);
                expect(engine.isEmptyGlyphDocument(`glyph:${idB}`)).toBe(true);
                engine.applyGlyphRevisionFeed(
                    [{ glyphId: idB, revision: 'rev-deleted-1' }],
                    { hold: false }
                );

                expect(wakeSpy).not.toHaveBeenCalled();
                expect(engine.getGlyphShardState(idA)?.kind).toBe('dormant');
                expect(engine.getGlyphShardState(idB)?.kind).toBe('dormant');
                expect(engine._glyphRevisionsAwaitingFetch.has(idB)).toBe(
                    false
                );
                wakeSpy.mockRestore();
            } finally {
                engine.destroy();
            }
        });
    });

    describe('SY-5: WindowSync.queueLivePreview rollover emits live-preview-end', () => {
        test('rollover after commit (_dropPendingLivePreview) emits live-preview-end for superseded previewId', () => {
            const engine = new PatchSyncEngine('win-sy5-commit');
            const ws = new WindowSync(engine, 'test-channel-sy5-commit');
            const sent = [];
            ws._send = (msg) => {
                sent.push(msg);
                return true;
            };
            try {
                engine.initFromJson(makeFontJson());
                const payload = { overlay: [], model: [], compile: null };
                ws.queueLivePreview(payload);
                const firstId = ws.livePreviewSenderState.previewId;
                expect(firstId).toBeTruthy();

                ws._dropPendingLivePreview();
                expect(ws.livePreviewSenderState.committed).toBe(true);

                ws.queueLivePreview(payload);
                const secondId = ws.livePreviewSenderState.previewId;
                expect(secondId).not.toBe(firstId);

                expect(
                    sent.filter((m) => m.type === 'live-preview-end')
                ).toEqual([
                    expect.objectContaining({
                        type: 'live-preview-end',
                        previewId: firstId
                    })
                ]);
            } finally {
                ws.destroy();
                engine.destroy();
            }
        });

        test('rollover after >2000ms idle emits live-preview-end for superseded previewId', () => {
            const engine = new PatchSyncEngine('win-sy5-idle');
            const ws = new WindowSync(engine, 'test-channel-sy5-idle');
            const sent = [];
            ws._send = (msg) => {
                sent.push(msg);
                return true;
            };
            const nowSpy = jest.spyOn(performance, 'now');
            try {
                engine.initFromJson(makeFontJson());
                const payload = { overlay: [], model: [], compile: null };
                nowSpy.mockReturnValue(1000);
                ws.queueLivePreview(payload);
                const firstId = ws.livePreviewSenderState.previewId;

                nowSpy.mockReturnValue(4000);
                ws.queueLivePreview(payload);
                const secondId = ws.livePreviewSenderState.previewId;
                expect(secondId).not.toBe(firstId);

                expect(
                    sent.filter((m) => m.type === 'live-preview-end')
                ).toEqual([
                    expect.objectContaining({
                        type: 'live-preview-end',
                        previewId: firstId
                    })
                ]);
            } finally {
                nowSpy.mockRestore();
                ws.destroy();
                engine.destroy();
            }
        });
    });

    describe('SY-5: FontInfoManager resets suppressFeatureEditorChange on throwing setValue', () => {
        test('clearEditor resets suppressFeatureEditorChange when featuresEditor.setValue throws', () => {
            const prevEditor = fontInfoManager.featuresEditor;
            try {
                fontInfoManager.featuresEditor = {
                    setValue: jest.fn(() => {
                        throw new Error('Ace session disposed');
                    }),
                    session: {
                        removeMarker: jest.fn()
                    }
                };
                fontInfoManager.transitionFeatureCodeEdit({
                    kind: 'clean',
                    item: { type: 'feature', key: 0 },
                    featureTag: 'liga'
                });

                expect(() => fontInfoManager.clearEditor()).toThrow(
                    'Ace session disposed'
                );
                expect(fontInfoManager.suppressFeatureEditorChange).toBe(false);

                // Subsequent feature edits are not silently dropped.
                fontInfoManager.transitionFeatureCodeEdit({
                    kind: 'clean',
                    item: { type: 'feature', key: 0 },
                    featureTag: 'liga'
                });
                fontInfoManager.onFeatureCodeChanged();
                expect(fontInfoManager.featureCodeEditState.kind).toBe(
                    'dirty-debouncing'
                );
                fontInfoManager.transitionFeatureCodeEdit({
                    kind: 'unselected'
                });
            } finally {
                fontInfoManager.featuresEditor = prevEditor;
            }
        });
    });
});
