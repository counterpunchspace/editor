import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    compactReplayValueIfLarge,
    createLogEntry,
    isCompactReplayJsonValue,
    unpackReplayValue
} from '../js/change-log';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import {
    changesComponentReferences,
    collectLiveAdvanceDeltas
} from '../js/change-bridge-init';
import { fontInfoManager } from '../js/font-info';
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

describe('Cycle 30 Wave 1 — Collab, Memory & Perf TS fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    test('CT-117: _syncCatalogFromCommittedChange unpacks compact replay sentinel before reading id or storing record', () => {
        const plugin = new CloudPlugin();
        const queued = [];
        plugin._activeAssetId = 'asset-ct117';
        plugin._enqueueCatalogProjection = (opts) => queued.push(opts);
        const engine = new PatchSyncEngine('win-ct117');
        engine.initFromJson(makeMinimalFont());
        window.patchSyncEngine = engine;
        window.fontManager = { fontData: engine._docView() };

        const bigGlyph = {
            id: 'g-big',
            name: 'big',
            layers: [{ id: 'M1', width: 500, payload: 'x'.repeat(3000) }]
        };
        const sentinel = compactReplayValueIfLarge(bigGlyph);
        expect(isCompactReplayJsonValue(sentinel)).toBe(true);

        plugin._syncCatalogFromCommittedChange(
            [
                {
                    op: 'add',
                    path: 'glyphs.big:',
                    newValue: sentinel
                }
            ],
            {
                origin: 'remote',
                fromLinkedWindow: true,
                documentId: 'glyph:g-big'
            }
        );

        expect(queued).toHaveLength(1);
        expect(queued[0].addedGlyphIds).toEqual({ big: 'g-big' });
        expect(queued[0].addedGlyphRecords['g-big']).toEqual(bigGlyph);
        // Original sentinel was not mutated in place.
        expect(sentinel.id).toBeUndefined();
        engine.destroy();
    });

    test('CT-118: changesComponentReferences detects component reference changes in 4-seg drawing snapshots and 5-seg shapes arrays (including compacted sentinels)', () => {
        const bigPadding = 'z'.repeat(3000);
        const oldDrawing = {
            id: 'M1',
            width: 500,
            shapes: [{ Component: { reference: 'a' } }],
            pad: bigPadding
        };
        const sameRefDrawing = {
            id: 'M1',
            width: 520,
            shapes: [{ Component: { reference: 'a' } }],
            pad: bigPadding
        };
        const changedRefDrawing = {
            id: 'M1',
            width: 500,
            shapes: [{ Component: { reference: 'b' } }],
            pad: bigPadding
        };

        // Ordinary node/width edit in 4-segment drawing snapshot returns false.
        expect(
            changesComponentReferences({
                op: 'set',
                path: 'glyphs.comp:layers.M1',
                replayOldValue: compactReplayValueIfLarge(oldDrawing),
                replayNewValue: compactReplayValueIfLarge(sameRefDrawing)
            })
        ).toBe(false);

        // Component reference change in 4-segment drawing snapshot returns true.
        expect(
            changesComponentReferences({
                op: 'set',
                path: 'glyphs.comp:layers.M1',
                replayOldValue: compactReplayValueIfLarge(oldDrawing),
                replayNewValue: compactReplayValueIfLarge(changedRefDrawing)
            })
        ).toBe(true);

        // 5-segment shapes array replacement: same refs -> false, different refs -> true.
        expect(
            changesComponentReferences({
                op: 'set',
                path: 'glyphs.comp:layers.M1.shapes',
                replayOldValue: [{ reference: 'a' }],
                replayNewValue: [{ reference: 'a' }]
            })
        ).toBe(false);
        expect(
            changesComponentReferences({
                op: 'set',
                path: 'glyphs.comp:layers.M1.shapes',
                replayOldValue: [{ reference: 'a' }],
                replayNewValue: [{ reference: 'a' }, { reference: 'c' }]
            })
        ).toBe(true);
    });

    test('CT-119: _remapGlyphIndexFromOrderEntries and collectLiveAdvanceDeltas unpack compact replay sentinels', () => {
        // 1. _remapGlyphIndexFromOrderEntries
        const engine = new PatchSyncEngine('win-ct119');
        engine.initFromJson(makeMinimalFont());
        const oldOrder = Array.from({ length: 400 }, (_, i) =>
            i === 0 ? 'a' : `g${i}`
        );
        const newOrder = Array.from({ length: 400 }, (_, i) =>
            i === 0 ? 'a_renamed' : `g${i}`
        );
        const compactOld = compactReplayValueIfLarge(oldOrder);
        const compactNew = compactReplayValueIfLarge(newOrder);
        expect(isCompactReplayJsonValue(compactOld)).toBe(true);
        engine._remapGlyphIndexFromOrderEntries([
            {
                op: 'set',
                path: 'glyphOrder',
                oldValue: compactOld,
                newValue: compactNew
            }
        ]);
        expect(engine._glyphIdByName.get('a_renamed')).toBe('g-a');
        engine.destroy();

        // 2. collectLiveAdvanceDeltas
        const bigPad = 'p'.repeat(3000);
        const oldLayer = compactReplayValueIfLarge({
            id: 'M1',
            width: 500,
            pad: bigPad
        });
        const newLayer = compactReplayValueIfLarge({
            id: 'M1',
            width: 540,
            pad: bigPad
        });
        const deltas = collectLiveAdvanceDeltas(
            [
                {
                    op: 'set',
                    path: 'glyphs.a:layers.M1',
                    replayOldValue: oldLayer,
                    replayNewValue: newLayer
                }
            ],
            'M1',
            'a'
        );
        expect(deltas).toEqual({ a: 40 });
    });

    test('PM-243: FontInfoManager.onFontModelSynced skips drawingContentOnly events', () => {
        const fakeManager = {
            setAllTabsSyncState: jest.fn(),
            isFontInfoHidden: jest.fn(() => false)
        };
        Object.getPrototypeOf(fontInfoManager).onFontModelSynced.call(
            fakeManager,
            new CustomEvent('fontModelSync', {
                detail: { drawingContentOnly: true }
            })
        );
        expect(fakeManager.setAllTabsSyncState).not.toHaveBeenCalled();
    });

    test('PM-244: GlyphOverview defers updatePropertyPanel while Overview is hidden', () => {
        const fakeOverview = {
            pendingHiddenPropertyPanelUpdate: false,
            pendingChangedGlyphs: new Set(),
            pendingComponentDependentExpansionGlyphs: new Set(),
            isOverviewHidden: () => true,
            getSelectedGlyphNames: () => ['a'],
            bumpGlyphRefreshGeneration: jest.fn(),
            isGlyphHydrated: () => false,
            updatePropertyPanel: jest.fn(),
            schedulePendingChangedGlyphRefresh: jest.fn(),
            isGlyphVisibleInOverview: () => true,
            getTileByGlyphName: () => ({
                glyphName: 'a',
                clear: jest.fn()
            })
        };
        window.GlyphOverview.prototype.onGlyphChanged.call(
            fakeOverview,
            new CustomEvent('glyphChanged', { detail: { glyphName: 'a' } })
        );
        expect(fakeOverview.updatePropertyPanel).not.toHaveBeenCalled();
        expect(fakeOverview.pendingHiddenPropertyPanelUpdate).toBe(true);
    });

    test('PM-246: compactChangeLogEntryForStorage compacts oldValue/newValue without replay fields, summarizes large display-only values, and compacts semanticChangeLogEntries', () => {
        const engine = new PatchSyncEngine('win-pm246');
        const bigPayload = { id: 'L1', pad: 'x'.repeat(3000) };
        const distinctDisplay = { label: 'big', pad: 'y'.repeat(3000) };
        const subEntry = createLogEntry({
            timestamp: Date.now(),
            windowId: 'w1',
            windowRoleLabel: 'Main',
            historyItemId: 'h1',
            historyAction: 'change',
            transactionLabel: 'Sub',
            transactionId: 't1',
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.a:layers.L1',
            oldValue: bigPayload,
            newValue: undefined
        });
        const outerEntry = createLogEntry({
            timestamp: Date.now(),
            windowId: 'w1',
            windowRoleLabel: 'Main',
            historyItemId: 'h1',
            historyAction: 'change',
            transactionLabel: 'Outer',
            transactionId: 't1',
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.a:layers.L1',
            oldValue: distinctDisplay,
            newValue: { small: true },
            replayOldValue: bigPayload,
            replayNewValue: { small: true },
            semanticChangeLogEntries: [subEntry]
        });

        engine._appendChangeLogEntry(outerEntry);
        const stored = engine._changeLog[engine._changeLog.length - 1];
        // Distinct large display-only oldValue replaced by summary string.
        expect(typeof stored.oldValue).toBe('string');
        // Large replayOldValue compacted and unpacks cleanly.
        expect(isCompactReplayJsonValue(stored.replayOldValue)).toBe(true);
        expect(unpackReplayValue(stored.replayOldValue)).toEqual(bigPayload);
        // Small display newValue untouched.
        expect(stored.newValue).toEqual({ small: true });
        // Nested semanticChangeLogEntries compacted even when replayOldValue is undefined.
        expect(
            isCompactReplayJsonValue(
                stored.semanticChangeLogEntries[0].oldValue
            )
        ).toBe(true);
        engine.destroy();
    });
});
