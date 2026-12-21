/**
 * Cycle 11 Wave 1 regression tests:
 * - CT-39: `_applyReadyGlyphRevisions` tracks awaiting-fetch on `initial: true`
 *          for already-resident stale glyphs (protecting them from local clobber)
 *          without tracking unloaded sparse glyphs.
 * - CT-40: `CloudAdapter._abandonSocketState` and `_resetInitialSyncToAwaitingPages`
 *          preserve `needsWorkerReseed: true`.
 * - CT-41: `CloudLiveSession._ensureWalLoaded` schedules a fresh retry timer when
 *          `existingTimer` has already fired (not in `this._timers`).
 * - CW-80: `spliceArrayDiscard` calls `doc_array_splice_discard` on RustDoc proxies
 *          when available (skipping `doc_array_splice_json`) and falls back cleanly.
 */

import { CloudAdapter } from '../js/cloud-adapter';
import { CloudLiveSession } from '../js/cloud-live-session';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    createRustDocRootView,
    getRustDocBackend,
    openRustDoc,
    spliceArrayDiscard
} from '../js/rust-doc-store';
import { FONT_CORE_DOCUMENT_ID } from '../js/filesystem-plugins/cloud-document-set';

function makeFont(glyphNames = ['A', 'B']) {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Cycle11Test' },
        axes: [],
        masters: [{ id: 'm1', name: { dflt: 'm1' }, location: {} }],
        glyphs: glyphNames.map((name) => ({
            name,
            production_name: null,
            category: 'Base',
            codepoints: [],
            exported: true,
            layers: [
                {
                    id: 'm1',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    shapes: [],
                    anchors: []
                }
            ]
        }))
    };
}

describe('Cycle 11 Wave 1 collab & doc-store fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.changeBridge;
    });

    test('CT-39: initial revision feed tracks awaiting-fetch for already-resident stale glyphs but not unloaded glyphs', () => {
        const engine = new PatchSyncEngine('ct39-initial-feed');
        engine.initFromJson(makeFont(['A']));
        const docIdA = engine.documentIdForPath(['glyphs', 'A']);
        const glyphIdA = docIdA.slice('glyph:'.length);
        const unloadedGlyphId = 'unloaded-glyph-id';

        engine.applyGlyphRevisionFeed(
            [
                { glyphId: glyphIdA, revision: 'peer-1:9' },
                { glyphId: unloadedGlyphId, revision: 'peer-1:10' }
            ],
            { initial: true }
        );

        expect(
            engine._glyphRevisionsAwaitingFetch.get(glyphIdA)?.has('peer-1:9')
        ).toBe(true);
        expect(engine._glyphRevisionsAwaitingFetch.has(unloadedGlyphId)).toBe(
            false
        );
    });

    test('CT-40: _abandonSocketState and _resetInitialSyncToAwaitingPages preserve _pendingWorkerReseed', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-ct40',
            documentId: FONT_CORE_DOCUMENT_ID
        });

        adapter._pendingWorkerReseed = true;
        adapter._transitionInitialSync({
            kind: 'receiving-page',
            timer: null,
            meta: null,
            tailFrames: [],
            checkpointLogId: 0,
            serverStateApplied: true
        });
        adapter._abandonSocketState();
        expect(adapter._initialSyncState.kind).toBe('awaiting-pages');
        expect(adapter._pendingWorkerReseed).toBe(true);

        adapter._resetInitialSyncToAwaitingPages();
        expect(adapter._initialSyncState.kind).toBe('awaiting-pages');
        expect(adapter._pendingWorkerReseed).toBe(true);

        adapter.disconnect();
        expect(adapter._pendingWorkerReseed).toBe(false);
    });

    test('CT-41: _ensureWalLoaded schedules a fresh retry timer when existingTimer already fired', async () => {
        jest.useFakeTimers();
        try {
            const session = new CloudLiveSession({
                assetId: 'asset-ct41',
                websiteBaseUrl: 'https://counterpunch.space',
                token: 'tok',
                roomUrl: 'wss://rooms.example.com/room/asset-ct41',
                bridge: {}
            });
            const firedTimer = setTimeout(() => undefined, 10);
            // Not in session._timers -> represents an already-fired timer.
            session._walLoadState = {
                kind: 'retry-scheduled',
                attempts: 1,
                timer: firedTimer
            };
            jest.spyOn(session._wal, 'load').mockRejectedValue(
                new Error('IDB busy')
            );

            await session._ensureWalLoaded(1);
            expect(session._walLoadState.kind).toBe('retry-scheduled');
            expect(session._walLoadState.timer).not.toBe(firedTimer);
            expect(session._timers.has(session._walLoadState.timer)).toBe(true);
            clearTimeout(firedTimer);
            session.disconnect();
        } finally {
            jest.useRealTimers();
        }
    });

    test('CW-80: spliceArrayDiscard calls doc_array_splice_discard on RustDoc proxies when available and falls back cleanly', () => {
        // 1. Plain JS array fallback
        const plain = ['a', 'b', 'c'];
        spliceArrayDiscard(plain, 1, 1);
        expect(plain).toEqual(['a', 'c']);

        // 2. RustDoc proxy with `doc_array_splice_discard`
        const handle = openRustDoc(JSON.stringify(makeFont(['A', 'B', 'C'])));
        const root = createRustDocRootView(handle);
        const backend = getRustDocBackend();
        const hadNative =
            typeof backend.doc_array_splice_discard === 'function';
        const spliceJsonSpy = jest.spyOn(backend, 'doc_array_splice_json');
        let discardSpy;
        if (hadNative) {
            discardSpy = jest.spyOn(backend, 'doc_array_splice_discard');
        } else {
            backend.doc_array_splice_discard = jest.fn(
                (h, pathJson, start, deleteCount, itemsJson) => {
                    backend.doc_array_splice_json(
                        h,
                        pathJson,
                        start,
                        deleteCount,
                        itemsJson
                    );
                    return true;
                }
            );
            discardSpy = backend.doc_array_splice_discard;
        }
        try {
            spliceArrayDiscard(root.glyphs, 1, 1);
            expect(discardSpy).toHaveBeenCalledTimes(1);
            if (hadNative) expect(spliceJsonSpy).not.toHaveBeenCalled();
            expect(root.glyphs.map((g) => g.name)).toEqual(['A', 'C']);
        } finally {
            if (!hadNative) delete backend.doc_array_splice_discard;
        }
    });
});
