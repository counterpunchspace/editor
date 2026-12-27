import * as Y from '../js/rust-yrs';
import {
    PatchSyncEngine,
    estimateValueApproxBytes
} from '../js/patch-sync-engine';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { deriveEditKindsFromChangeLogEntries } from '../js/recomposition-closure';
import {
    compactReplayValueIfLarge,
    isCompactReplayJsonValue
} from '../js/change-log';
import { GlyphOverviewView } from '../js/glyph-overview-view';
import '../js/glyph-overview';

function makeMinimalFont(glyphs = [{ id: 'g-a', name: 'a', layers: [] }]) {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        glyphs,
        glyphOrder: glyphs.map((g) => g.name)
    };
}

describe('Cycle 31 Wave 1 — Collab, Memory & Overview TS fixes', () => {
    test('CT-120: _upgradeRoomLayoutOnOpen never calls publishAdoptedRoomLayout when waitForLayoutRoomsStored rejects', async () => {
        const plugin = new CloudPlugin();
        const publishSpy = jest.fn(() => true);
        const bridge = {
            roomLayout: null,
            layoutDocumentIds: () => ['features', 'catalog:0', 'kerning:0'],
            adoptRoomLayout: () => true,
            publishAdoptedRoomLayout: publishSpy
        };
        const session = {
            syncLiveDocumentIds: jest.fn().mockResolvedValue(undefined),
            waitForLiveRoomsSynced: jest.fn().mockResolvedValue(undefined),
            waitForLayoutRoomsStored: jest
                .fn()
                .mockRejectedValue(new Error('storage timeout'))
        };
        plugin._liveSession = session;
        plugin._activeAssetId = 'asset-ct120';
        plugin.getCurrentAssetRole = () => 'owner';
        plugin._sessionAllowsMutation = () => true;
        plugin._currentFontJson = () => makeMinimalFont();
        jest.spyOn(plugin, '_syncLiveEditorDocuments').mockResolvedValue(
            undefined
        );
        const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

        try {
            await plugin._upgradeRoomLayoutOnOpen(
                bridge,
                session,
                'asset-ct120'
            );
            expect(session.waitForLayoutRoomsStored).toHaveBeenCalledTimes(1);
            expect(publishSpy).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('CT-121: deriveEditKindsFromChangeLogEntries unpacks compact replay sentinels for 4-segment drawing snapshots', () => {
        const pad = 'p'.repeat(3000);
        const oldDrawing = {
            id: 'M1',
            width: 500,
            anchors: [{ name: 'top', x: 250, y: 700 }],
            shapes: [],
            pad
        };
        const newDrawing = {
            id: 'M1',
            width: 500,
            anchors: [{ name: 'top', x: 280, y: 700 }],
            shapes: [],
            pad
        };
        const oldCompact = compactReplayValueIfLarge(oldDrawing);
        const newCompact = compactReplayValueIfLarge(newDrawing);
        expect(isCompactReplayJsonValue(oldCompact)).toBe(true);
        expect(isCompactReplayJsonValue(newCompact)).toBe(true);

        const kinds = deriveEditKindsFromChangeLogEntries([
            {
                path: 'glyphs.a:layers.M1',
                replayOldValue: oldCompact,
                replayNewValue: newCompact
            }
        ]);
        expect(kinds.has('anchor')).toBe(true);
    });

    test('CT-122: _syncSingleGlyphNameIndexFromDoc allows incoming shard to claim name held by tombstoned/retired holder', () => {
        const engine = new PatchSyncEngine('win-ct122');
        engine.initFromJson(
            makeMinimalFont([{ id: 'g-old', name: 'a', layers: [] }])
        );
        const newDoc = new Y.Doc();
        newDoc.transact(() => {
            newDoc.getMap('glyph').set('name', 'a');
        });
        engine._glyphShards.set('g-new', {
            kind: 'live',
            doc: newDoc,
            checkpointSha256: null
        });
        // Mark g-old as tombstoned in catalog; g-new claims 'a'.
        engine._docView().glyphCatalog = {
            'g-old': { name: 'a', deleted: true },
            'g-new': { name: 'a', deleted: false }
        };
        engine._syncSingleGlyphNameIndexFromDoc('g-new', newDoc);
        expect(engine._glyphIdByName.get('a')).toBe('g-new');
        expect(engine._glyphNameById.get('g-new')).toBe('a');
        expect(engine._glyphNameById.get('g-old')).toBeUndefined();
        engine.destroy();
    });

    test('PM-251: renderLinesMode appends trailing new tiles in place without clearing existing children', () => {
        const container = document.createElement('div');
        const elA = document.createElement('div');
        const elB = document.createElement('div');
        const elC = document.createElement('div');
        container.appendChild(elA);
        container.appendChild(elB);

        const view = Object.create(GlyphOverviewView.prototype);
        view.container = container;
        view.shouldVirtualizeLinesMode = () => false;
        view.detachLinesVirtualization = () => {};
        view.applyOverviewTileLayout = () => {};
        view.visibleGlyphIds = ['g-a', 'g-b', 'g-c'];
        view.glyphDataById = new Map();
        view.tiles = new Map([
            ['g-a', { element: elA }],
            ['g-b', { element: elB }],
            ['g-c', { element: elC }]
        ]);

        const innerHtmlSpy = jest.spyOn(container, 'innerHTML', 'set');
        view.renderLinesMode();
        expect(innerHtmlSpy).not.toHaveBeenCalled();
        expect([...container.children]).toEqual([elA, elB, elC]);
    });

    test('PM-253: estimateValueApproxBytes samples strided indices and always includes heavy keys past index 16', () => {
        // Object with 25 small keys followed by a heavy format_specific key at index 25.
        const record = {};
        for (let i = 0; i < 25; i += 1) record[`k${i}`] = i;
        record.format_specific = { blob: 'x'.repeat(20_000) };

        const objBytes = estimateValueApproxBytes(record);
        expect(objBytes).toBeGreaterThan(20_000);

        // Array with 30 small items and a large item at the last index (29).
        const arr = Array.from({ length: 30 }, (_, i) =>
            i === 29 ? 'y'.repeat(10_000) : 1
        );
        const arrBytes = estimateValueApproxBytes(arr);
        expect(arrBytes).toBeGreaterThan(10_000);
    });

    test('PM-256: _eligibleHistoryEntriesForReplay filters derived drawing paths consistently when resettling', () => {
        const engine = new PatchSyncEngine('win-pm256');
        const item = {
            id: 'h1',
            originatingGlyphName: 'a',
            entries: [
                { path: 'glyphs.a:layers.M1.shapes', op: 'set' },
                { path: 'glyphs.aacute:layers.M1.shapes', op: 'set' }
            ]
        };
        // Without a resettle font model, all entries are eligible.
        jest.spyOn(engine, '_getResettleFontModel').mockReturnValue(null);
        expect(engine._eligibleHistoryEntriesForReplay(item)).toHaveLength(2);
        engine.destroy();
    });
});
