/**
 * Mega-Round 51 sync & UI audit fixes:
 *  - SY-1: Local/non-cloud sessions trim `_changeLog` at 2000 entries without
 *    requiring any dead broadcast cursor.
 *  - SY-5: `livePreviewDrawingDiffers()` inspects dormant glyph shards without
 *    waking them into the live LRU pool, and `writeLivePreviewDrawings()`
 *    honors `{ knownDiffering: true }`.
 *  - SY-6: `GlyphOverview` explicit `ChangedGlyphRefreshState` and
 *    `TypeaheadState` lifecycles.
 *  - FG-1: `setWorkerDocumentUnloadCallback` invalidates sparse hydration
 *    coverage when documents unload.
 */

const fs = require('fs');
const path = require('path');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

function makeFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
        glyphs: [
            {
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'l-a',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                name: 'aacute',
                codepoints: [225],
                layers: [
                    {
                        id: 'l-aacute',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [
                            { reference: 'a', transform: [1, 0, 0, 1, 0, 0] }
                        ],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 51 sync & UI audit fixes', () => {
    test('SY-1: local/non-cloud session trims _changeLog at 2000 entries without broadcast cursor', () => {
        const engine = new PatchSyncEngine('m51-local-trim');
        engine.initFromJson(makeFontJson());

        expect('advanceBroadcastLogCursor' in engine).toBe(false);
        expect('_lastBroadcastLogIndex' in engine).toBe(false);

        for (let i = 0; i < 2010; i += 1) {
            engine.beginTransaction(`Width ${i}`, null, {
                compileChangeSource: 'test-sync',
                compileEditType: null
            });
            engine.recordChange(
                ['glyphs', 'a', 'layers', 'l-a'],
                'width',
                500 + i,
                501 + i
            );
            engine.endTransaction();
        }

        expect(engine.getChangeLog().length).toBeLessThanOrEqual(2000);
        expect(
            engine.getChangeLog()[engine.getChangeLog().length - 1]
                .transactionLabel
        ).toBe('Width 2009');
        engine.destroy();
    });

    test('SY-5: livePreviewDrawingDiffers inspects dormant shards without waking them', () => {
        const engine = new PatchSyncEngine('m51-dormant-diff');
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        const aacuteId = engine._glyphIdByName.get('aacute');
        expect(aacuteId).toBeTruthy();

        // Park the composite shard so it is dormant.
        expect(engine._parkGlyphDoc(aacuteId)).toBe(true);
        expect(engine._glyphShards.get(aacuteId)?.kind).toBe('dormant');

        let modelWidth = 500;
        const fakeDrawing = {
            id: 'l-aacute',
            toJSON: () => ({
                id: 'l-aacute',
                master: { type: 'DefaultForMaster', master: 'm1' },
                width: modelWidth,
                shapes: [{ reference: 'a', transform: [1, 0, 0, 1, 0, 0] }],
                anchors: []
            })
        };
        const prevFontManager = global.window?.fontManager;
        if (!global.window) {
            global.window = {};
        }
        global.window.fontManager = {
            currentFont: {
                fontModel: {
                    findGlyph: (name) =>
                        name === 'aacute'
                            ? {
                                  findDrawingById: (id) =>
                                      id === 'l-aacute' ? fakeDrawing : null
                              }
                            : null
                }
            }
        };

        try {
            // Unchanged model drawing: must return false AND keep shard dormant.
            expect(
                engine.livePreviewDrawingDiffers({
                    glyphName: 'aacute',
                    layerId: 'l-aacute'
                })
            ).toBe(false);
            expect(engine._glyphShards.get(aacuteId)?.kind).toBe('dormant');

            // Mutated model drawing: returns true while still keeping shard dormant until write.
            modelWidth = 620;
            expect(
                engine.livePreviewDrawingDiffers({
                    glyphName: 'aacute',
                    layerId: 'l-aacute'
                })
            ).toBe(true);
            expect(engine._glyphShards.get(aacuteId)?.kind).toBe('dormant');

            // Writing with knownDiffering: true commits the change.
            const written = engine.writeLivePreviewDrawings(
                [{ glyphName: 'aacute', layerId: 'l-aacute' }],
                { knownDiffering: true }
            );
            expect(written).toEqual([
                { glyphName: 'aacute', layerId: 'l-aacute' }
            ]);
            expect(engine.readStoredDrawing('aacute', 'l-aacute').width).toBe(
                620
            );
        } finally {
            global.window.fontManager = prevFontManager;
            engine.destroy();
        }
    });

    test('FG-1 & SY-4/SY-6 structural contracts', () => {
        const bridgeInitSrc = fs.readFileSync(
            path.join(__dirname, '../js/change-bridge-init.ts'),
            'utf8'
        );
        expect(bridgeInitSrc).toContain(
            'invalidateSparseHydrationCoverage?.()'
        );
        expect(bridgeInitSrc).not.toContain(
            'export function waitForEditingFontCompileRevision('
        );

        const overviewSrc = fs.readFileSync(
            path.join(__dirname, '../js/glyph-overview.ts'),
            'utf8'
        );
        expect(overviewSrc).toContain(
            'private pendingChangedGlyphs = new Set<string>();'
        );
        expect(overviewSrc).toContain('private typeaheadBuffer = ');
        expect(overviewSrc).not.toContain('pendingChangedGlyphRefreshTimer');
        expect(overviewSrc).not.toContain('typeaheadClearTimer');
    });
});
