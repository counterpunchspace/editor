import { WindowSync } from '../js/window-sync';
import { glyphIdsFromCatalogEntries } from '../js/filesystem-plugins/cloud-font-deps';
import { deriveGlyphFilterChangesFromCommittedEntry } from '../js/glyph-filter-change-derivation';
import { depsGlyphNamesFromCommittedEntries } from '../js/filesystem-plugins/plugins/cloud-plugin-support';
import {
    addsComponentReferences,
    shouldInvalidateLayoutClosureForCommittedEntries
} from '../js/change-bridge-init';
import {
    compactReplayValueIfLarge,
    isCompactReplayJsonValue
} from '../js/change-log';

describe('Cycle 32 Wave 1 — Collab, Cache-Neutral Perf & Cleanup TS fixes', () => {
    afterEach(() => {
        delete window.windowRole;
    });

    test('CT-123: _packetsReadyToApply relays held linked-window packet on main immediately', () => {
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const sync = Object.create(WindowSync.prototype);
        sync._bridge = {
            hasDocumentInstance: () => false,
            isDeletedGlyphDocument: () => false,
            hasLoadedDocumentState: () => false
        };
        const held = [];
        sync._heldUntilLoaded = {
            has: () => held.length > 0,
            hold: (docId, pkt) => held.push({ docId, pkt }),
            count: () => held.length,
            take: () => []
        };
        sync._stoppedDocuments = new Set();
        sync._relayLinkedPacketToCloud = jest.fn();
        sync._stopDocument = jest.fn();
        sync._requestHydrationForHeldGlyph = jest.fn();

        const packet = {
            documentId: 'glyph:g-held',
            update: [1, 2, 3],
            fromCollaborator: false,
            collaborationMessage: { source: 'local' }
        };
        const ready = sync._packetsReadyToApply(packet);
        expect(ready).toEqual([]);
        expect(held).toHaveLength(1);
        expect(sync._relayLinkedPacketToCloud).toHaveBeenCalledTimes(1);
        expect(sync._relayLinkedPacketToCloud.mock.calls[0][0]).toBe(packet);
        expect(sync._relayLinkedPacketToCloud.mock.calls[0][1]).toEqual(
            new Uint8Array([1, 2, 3])
        );
    });

    test('CT-124: announceClose and announceMainWindowClosing flush outbound broadcasts and main inbound queue', () => {
        window.windowRole = { isMainWindow: () => true };
        const sync = Object.create(WindowSync.prototype);
        const order = [];
        sync._flushOutboundBroadcast = jest.fn(() => order.push('flush-out'));
        sync._flushPendingYjsUpdates = jest.fn(() => order.push('flush-in'));
        sync._hasBootstrapPromise = () => false;
        sync._inboundQueue = [{ documentId: 'glyph:g-1' }];
        sync._send = jest.fn((msg) => order.push(`send:${msg.type}`));

        sync.announceMainWindowClosing();
        expect(order).toEqual([
            'flush-out',
            'flush-in',
            'send:main-window-closing'
        ]);

        order.length = 0;
        sync.announceClose();
        expect(order).toEqual(['flush-out', 'send:window-closing']);
    });

    test('CT-125: glyphIdsFromCatalogEntries and glyph-filter-change-derivation unpack compact replay sentinels', () => {
        const bigOld = {};
        const bigNew = {};
        for (let i = 0; i < 150; i += 1) {
            bigOld[`g-${i}`] = { name: `g${i}` };
            bigNew[`g-${i}`] = { name: `g${i}` };
        }
        bigNew['g-added'] = { name: 'added' };
        const compactOld = compactReplayValueIfLarge(bigOld);
        const compactNew = compactReplayValueIfLarge(bigNew);
        expect(isCompactReplayJsonValue(compactOld)).toBe(true);
        expect(isCompactReplayJsonValue(compactNew)).toBe(true);

        expect(
            glyphIdsFromCatalogEntries([
                {
                    path: 'glyphCatalog',
                    replayOldValue: compactOld,
                    replayNewValue: compactNew
                }
            ])
        ).toEqual(['g-added']);

        const pad = 'z'.repeat(3000);
        const drawingSnap = compactReplayValueIfLarge({
            id: 'M1',
            width: 500,
            shapes: [{ Component: { reference: 'a' } }],
            pad
        });
        expect(isCompactReplayJsonValue(drawingSnap)).toBe(true);
        const derived = deriveGlyphFilterChangesFromCommittedEntry({
            path: 'glyphs.comp:layers.M1',
            op: 'set',
            replayNewValue: drawingSnap
        });
        expect(
            derived.changes.some((c) => c.type === 'glyph.components.changed')
        ).toBe(true);
    });

    test('PM-261 & PM-264: shouldInvalidateLayoutClosureForCommittedEntries flattens semantic entries and skips pure component removals', () => {
        const oldWithComp = {
            id: 'M1',
            shapes: [{ Component: { reference: 'a' } }]
        };
        const decomposed = {
            id: 'M1',
            shapes: [{ Path: { nodes: [], closed: true } }]
        };
        const addedComp = {
            id: 'M1',
            shapes: [
                { Component: { reference: 'a' } },
                { Component: { reference: 'b' } }
            ]
        };

        // Pure component removal (decompose) does NOT add component refs.
        const removeEntry = {
            op: 'set',
            path: 'glyphs.comp:layers.M1',
            replayOldValue: oldWithComp,
            replayNewValue: decomposed
        };
        expect(addsComponentReferences(removeEntry)).toBe(false);
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([removeEntry])
        ).toBe(false);

        // Nested semanticChangeLogEntries with added component ref DOES invalidate.
        const wrappedAdd = {
            op: 'set',
            path: 'glyphs.comp:layers.M1.width',
            semanticChangeLogEntries: [
                {
                    op: 'set',
                    path: 'glyphs.comp:layers.M1',
                    replayOldValue: oldWithComp,
                    replayNewValue: addedComp
                }
            ]
        };
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([wrappedAdd])
        ).toBe(true);
    });

    test('PM-263: depsGlyphNamesFromCommittedEntries skips 4-seg drawing snapshots when component refs and metrics keys are unchanged', () => {
        const snapBefore = {
            id: 'M1',
            width: 500,
            shapes: [{ Component: { reference: 'a' } }],
            format_specific: {
                'com.schriftgestalt.Glyphs.leftMetricsKey': 'a'
            }
        };
        const snapUnchangedDeps = {
            id: 'M1',
            width: 550,
            shapes: [{ Component: { reference: 'a' } }],
            format_specific: {
                'com.schriftgestalt.Glyphs.leftMetricsKey': 'a'
            }
        };
        const snapChangedDeps = {
            id: 'M1',
            width: 500,
            shapes: [{ Component: { reference: 'b' } }],
            format_specific: {
                'com.schriftgestalt.Glyphs.leftMetricsKey': 'a'
            }
        };

        expect(
            depsGlyphNamesFromCommittedEntries([
                {
                    path: 'glyphs.comp:layers.M1',
                    replayOldValue: snapBefore,
                    replayNewValue: snapUnchangedDeps
                }
            ])
        ).toEqual([]);

        expect(
            depsGlyphNamesFromCommittedEntries([
                {
                    path: 'glyphs.comp:layers.M1',
                    replayOldValue: snapBefore,
                    replayNewValue: snapChangedDeps
                }
            ])
        ).toEqual(['comp']);

        // Unwraps semanticChangeLogEntries too.
        expect(
            depsGlyphNamesFromCommittedEntries([
                {
                    path: 'glyphs.comp:layers.M1.width',
                    semanticChangeLogEntries: [
                        {
                            path: 'glyphs.comp:layers.M1',
                            replayOldValue: snapBefore,
                            replayNewValue: snapChangedDeps
                        }
                    ]
                }
            ])
        ).toEqual(['comp']);
    });
});
