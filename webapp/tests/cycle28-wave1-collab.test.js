import * as Y from '../js/rust-yrs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { CloudLiveSession } from '../js/cloud-live-session';

function makeMinimalFont(glyphs = [{ id: 'g-a', name: 'a', layers: [] }]) {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        glyphs,
        glyphOrder: glyphs.map((g) => g.name)
    };
}

describe('Cycle 28 Wave 1 — Collab & Memory TS fixes', () => {
    afterEach(() => {
        delete window.windowSync;
        delete window.windowRole;
    });

    test('CT-108: _syncSingleGlyphNameIndexFromDoc unblocks dormant shard via storedName without waking it', () => {
        const engine = new PatchSyncEngine('win-ct108');
        engine.initFromJson(
            makeMinimalFont([{ id: 'g-old', name: 'a', layers: [] }])
        );
        const dormantDoc = new Y.Doc();
        dormantDoc.transact(() => {
            dormantDoc.getMap('glyph').set('name', 'a');
        });
        const dormantBytes = Y.encodeStateAsUpdate(dormantDoc);
        dormantDoc.destroy();
        engine._glyphShards.set('g-dormant', {
            kind: 'dormant',
            bytes: dormantBytes,
            checkpointSha256: null,
            storedName: 'a'
        });
        engine._docView().glyphCatalog = {
            'g-old': { name: 'a', deleted: true },
            'g-dormant': { name: 'a', deleted: false }
        };
        const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
        const unblocked = engine._syncSingleGlyphNameIndexFromDoc(
            'g-old',
            engine._liveGlyphDoc('g-old')
        );
        expect(unblocked).toEqual(['a']);
        expect(engine._glyphIdByName.get('a')).toBe('g-dormant');
        expect(engine._glyphNameById.get('g-dormant')).toBe('a');
        expect(wakeSpy).not.toHaveBeenCalled();
        engine.destroy();
    });

    test('CT-109: _parkGlyphDoc and _sweepTombstonedDormantShards keep tombstoned shard while still modeled under glyphId', () => {
        const engine = new PatchSyncEngine('win-ct109');
        engine.initFromJson(
            makeMinimalFont([{ id: 'g-a', name: 'a', layers: [] }])
        );
        engine._docView().glyphCatalog = { 'g-a': { name: 'a', deleted: true } };
        window.windowSync = { peers: new Map() };

        // Still in font.glyphs: _parkGlyphDoc parks dormant instead of tearing down.
        expect(engine._parkGlyphDoc('g-a')).toBe(true);
        expect(engine._glyphShards.get('g-a')?.kind).toBe('dormant');

        // _sweepTombstonedDormantShards also skips while still modeled.
        engine._sweepTombstonedDormantShards();
        expect(engine._glyphShards.has('g-a')).toBe(true);

        // Once removed from font.glyphs, sweep tears it down.
        engine._docView().glyphs = [];
        engine._sweepTombstonedDormantShards();
        expect(engine._glyphShards.has('g-a')).toBe(false);
        engine.destroy();
    });

    test('PM-225: empty tombstoned dormant shard is swept even with connected linked peers, while non-empty tombstoned shard is retained', () => {
        const engine = new PatchSyncEngine('win-pm225');
        engine.initFromJson(
            makeMinimalFont([
                { id: 'g-empty', name: 'empty', layers: [] },
                { id: 'g-full', name: 'full', layers: [] }
            ])
        );
        window.windowSync = { peers: new Map([['peer-1', {}]]) };
        window.windowRole = { isLinkedWindow: () => false };

        // Empty out g-empty's glyph Y.Map (simulating integrated remote deletion).
        const emptyDoc = engine._liveGlyphDoc('g-empty');
        emptyDoc.transact(() => {
            const gMap = emptyDoc.getMap('glyph');
            for (const k of [...gMap.keys()]) gMap.delete(k);
        }, 'cloud-remote');
        expect(emptyDoc.getMap('glyph').size).toBe(0);
        engine._outbox.delete('glyph:g-empty');
        engine._docView().glyphCatalog = {
            'g-empty': { name: 'empty', deleted: true },
            'g-full': { name: 'full', deleted: true }
        };
        engine._docView().glyphs = [];

        // Parking g-empty tears it down immediately even with linked peers.
        expect(engine._parkGlyphDoc('g-empty')).toBe(true);
        expect(engine._glyphShards.has('g-empty')).toBe(false);

        // Parking g-full (non-empty) retains it as dormant for linked peers.
        expect(engine._parkGlyphDoc('g-full')).toBe(true);
        expect(engine._glyphShards.get('g-full')?.kind).toBe('dormant');
        engine._sweepTombstonedDormantShards();
        expect(engine._glyphShards.has('g-full')).toBe(true);
        engine.destroy();
    });

    test('PM-226: CloudLiveSession uses monotonic _nextHttpWriterSeq, forgets docIds, and clears on disconnect', () => {
        const session = new CloudLiveSession({
            assetId: 'asset-pm226',
            token: 'hdr.e30.sig',
            roomUrl: 'wss://rooms.example.com/room/asset-pm226',
            bridge: {}
        });
        const id1 = session.httpWriterIdFor('glyph:g-1');
        const id2 = session.httpWriterIdFor('glyph:g-2');
        expect(id1).toMatch(/:1$/);
        expect(id2).toMatch(/:2$/);

        session.forgetHttpWriterIds(['glyph:g-1']);
        const id3 = session.httpWriterIdFor('glyph:g-3');
        expect(id3).toMatch(/:3$/);

        session.disconnect();
        expect(session._httpWriterIds.size).toBe(0);
    });
});
