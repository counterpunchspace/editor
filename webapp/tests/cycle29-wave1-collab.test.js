import * as Y from '../js/rust-yrs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    COMPACT_REPLAY_JSON_THRESHOLD_BYTES,
    compactReplayValueIfLarge,
    isCompactReplayJsonValue,
    unpackReplayValue
} from '../js/change-log';
import { committedEntryAsApplied } from '../js/filesystem-plugins/plugins/cloud-plugin-support';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';

function makeMinimalFont(glyphs = [{ id: 'g-a', name: 'a', layers: [] }]) {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        glyphs,
        glyphOrder: glyphs.map((g) => g.name)
    };
}

describe('Cycle 29 Wave 1 — Collab, Memory & Consolidation TS fixes', () => {
    afterEach(() => {
        delete window.windowSync;
        delete window.windowRole;
    });

    test('CT-112: committedEntryAsApplied preserves already-oriented undo glyphRenames', () => {
        const applied = committedEntryAsApplied({
            historyAction: 'undo',
            op: 'set',
            path: 'glyphs.a:name',
            oldValue: 'a',
            newValue: 'b',
            glyphRenames: [{ oldName: 'b', newName: 'a' }]
        });
        expect(applied.glyphRenames).toEqual([{ oldName: 'b', newName: 'a' }]);
    });

    test('CT-113: _syncCatalogFromCommittedChange resolves added glyph id from replayNewValue or context.documentId', () => {
        const plugin = new CloudPlugin();
        const queued = [];
        plugin._activeAssetId = 'asset-ct113';
        plugin._enqueueCatalogProjection = (opts) => queued.push(opts);
        const engine = new PatchSyncEngine('win-ct113');
        engine.initFromJson(makeMinimalFont());
        window.patchSyncEngine = engine;
        window.fontManager = { fontData: engine._docView() };

        try {
            // Case 1: newValue missing, replayNewValue carries glyph record with id.
            plugin._syncCatalogFromCommittedChange(
                [
                    {
                        op: 'add',
                        path: 'glyphs.b:',
                        replayNewValue: { id: 'g-b', name: 'b', layers: [] }
                    }
                ],
                {
                    origin: 'remote',
                    fromLinkedWindow: true,
                    documentId: 'glyph:g-b'
                }
            );
            expect(queued).toHaveLength(1);
            expect(queued[0].addedGlyphIds).toEqual({ b: 'g-b' });
            expect(queued[0].addedGlyphRecords['g-b']).toEqual({
                id: 'g-b',
                name: 'b',
                layers: []
            });

            // Case 2: both newValue and replayNewValue omitted (wire-stripped); falls back to documentId.
            plugin._syncCatalogFromCommittedChange(
                [{ op: 'add', path: 'glyphs.c:' }],
                {
                    origin: 'remote',
                    fromLinkedWindow: true,
                    documentId: 'glyph:g-c'
                }
            );
            expect(queued).toHaveLength(2);
            expect(queued[1].addedGlyphIds).toEqual({ c: 'g-c' });
            expect(queued[1].addedGlyphRecords['g-c']).toBeUndefined();
        } finally {
            delete window.patchSyncEngine;
            delete window.fontManager;
            engine.destroy();
        }
    });

    test('CT-114 & CT-115: collaborator touch conflict & drawing-set detection use replay values', () => {
        const engine = new PatchSyncEngine('win-ct114');
        engine.initFromJson(makeMinimalFont());
        // Record a collaborator touch with a wire-style rename entry (replayNewValue only).
        engine._noteCollaboratorTouches(
            ['glyphs.a:name', 'glyphs.a:', 'glyphs.b:'],
            [
                {
                    op: 'set',
                    path: 'glyphs.a:layers.L2',
                    replayOldValue: undefined,
                    replayNewValue: { id: 'L2', width: 500 }
                }
            ]
        );
        expect(engine._collaboratorDrawingSetTouches.length).toBeGreaterThan(0);
        expect(engine._collaboratorDrawingSetTouches[0].glyphName).toBe('a');
        engine.destroy();
    });

    test('CW-237: _teardownGlyphShard passes { skipMaterialize: true } for tombstoned unmodeled shards', () => {
        const engine = new PatchSyncEngine('win-cw237');
        engine.initFromJson(
            makeMinimalFont([{ id: 'g-del', name: 'del', layers: [] }])
        );
        const doc = engine._liveGlyphDoc('g-del');
        const destroySpy = jest.spyOn(doc, 'destroy');
        engine._docView().glyphCatalog = {
            'g-del': { name: 'del', deleted: true }
        };
        engine._docView().glyphs = [];
        engine._teardownGlyphShard('g-del');
        expect(destroySpy).toHaveBeenCalledWith({ skipMaterialize: true });
        engine.destroy();
    });

    test('PM-237: COMPACT_REPLAY_JSON_THRESHOLD_BYTES is 2 KiB and compacts 3 KiB replay payloads', () => {
        expect(COMPACT_REPLAY_JSON_THRESHOLD_BYTES).toBe(2 * 1024);
        const payload = { id: 'L1', data: 'a'.repeat(3000) };
        const compacted = compactReplayValueIfLarge(payload);
        expect(isCompactReplayJsonValue(compacted)).toBe(true);
        expect(unpackReplayValue(compacted)).toEqual(payload);
    });

    test('PM-238: _maybeClearResidentGlyphFormatSpecificBeforeLargeApply respects 256 KiB threshold', () => {
        const engine = new PatchSyncEngine('win-pm238');
        engine.initFromJson(makeMinimalFont());
        expect(
            engine._maybeClearResidentGlyphFormatSpecificBeforeLargeApply('a', [
                new Uint8Array(1024)
            ])
        ).toBe(false);
        expect(
            engine._maybeClearResidentGlyphFormatSpecificBeforeLargeApply(
                null,
                [new Uint8Array(300 * 1024)]
            )
        ).toBe(false);
        engine.destroy();
    });
});
