const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    createChangeLogEntriesFromCollaborationMessageEnvelope,
    resolveNamespacedHistoryItemId
} = require('../js/collaboration-message');
const {
    buildHistoryStackItems,
    createLogEntry,
    resolveHistoryTargetItem
} = require('../js/change-log');
const { diffYArray, toYType } = require('../js/change-bridge-ydoc');
const { extractSfntTableSlices } = require('./helpers/fuzz-binary-checks');

function makeTwoGlyphFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'm0', name: { dflt: 'Regular' }, location: {} }],
        glyphOrder: ['a', 'b'],
        glyphs: [
            {
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'm0',
                        master: { type: 'DefaultForMaster', master: 'm0' },
                        width: 500,
                        shapes: []
                    }
                ]
            },
            {
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'm0',
                        master: { type: 'DefaultForMaster', master: 'm0' },
                        width: 600,
                        shapes: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 33 sync / undo / Y.Doc / fuzz-binary fixes', () => {
    test('resolveNamespacedHistoryItemId avoids double-prefixing across 3+ windows', () => {
        // L1 creates `history-item-1`, relayed to M and L2 as `L1:history-item-1`.
        expect(
            resolveNamespacedHistoryItemId('history-item-1', 'L1', 'M')
        ).toBe('L1:history-item-1');
        expect(
            resolveNamespacedHistoryItemId('history-item-1', 'L1', 'L2')
        ).toBe('L1:history-item-1');

        // M undoes `L1:history-item-1`:
        // - L1 unprefixes its own id back to `history-item-1`.
        expect(
            resolveNamespacedHistoryItemId('L1:history-item-1', 'M', 'L1')
        ).toBe('history-item-1');
        // - L2 keeps `L1:history-item-1` (never `M:L1:history-item-1`).
        expect(
            resolveNamespacedHistoryItemId('L1:history-item-1', 'M', 'L2')
        ).toBe('L1:history-item-1');
        // - Same-window id stays unprefixed.
        expect(
            resolveNamespacedHistoryItemId('history-item-1', 'L1', 'L1')
        ).toBe('history-item-1');
    });

    test('3-window session: M undoing L1 edit marks L1 edit undone on L2 and take-back matches', () => {
        const l2Engine = new PatchSyncEngine({ windowId: 'L2' });
        l2Engine.initFromJson(makeTwoGlyphFontJson());

        const editEnvelope = {
            version: 1,
            id: 'msg-1',
            timestamp: 1000,
            transactionId: '1',
            label: 'Edit a',
            windowId: 'L1',
            source: 'window-sync',
            changes: [
                {
                    op: 'set',
                    path: 'glyphs.a:layers.m0:width',
                    replayOldValue: 500,
                    replayNewValue: 550
                }
            ],
            metadata: {
                historyItemId: 'history-item-1',
                historyAction: 'change',
                undoScope: 'layer'
            }
        };
        const undoEnvelope = {
            version: 1,
            id: 'msg-2',
            timestamp: 2000,
            transactionId: '2',
            label: 'Undo',
            windowId: 'M',
            source: 'window-sync',
            changes: [
                {
                    op: 'set',
                    path: 'glyphs.a:layers.m0:width',
                    replayOldValue: 550,
                    replayNewValue: 500
                }
            ],
            metadata: {
                historyItemId: 'history-item-9',
                targetHistoryItemId: 'L1:history-item-1',
                historyAction: 'undo',
                undoScope: 'layer'
            }
        };

        const editEntries =
            createChangeLogEntriesFromCollaborationMessageEnvelope(
                editEnvelope,
                { windowRoleLabel: 'Linked 1', localWindowId: 'L2' }
            );
        const undoEntries =
            createChangeLogEntriesFromCollaborationMessageEnvelope(
                undoEnvelope,
                { windowRoleLabel: 'Main', localWindowId: 'L2' }
            );
        expect(editEntries[0].historyItemId).toBe('L1:history-item-1');
        expect(undoEntries[0].targetHistoryItemId).toBe('L1:history-item-1');

        l2Engine._appendChangeLogEntries([...editEntries, ...undoEntries]);
        const itemsAfterUndo = buildHistoryStackItems(l2Engine.getChangeLog(), {
            includeUndone: true
        });
        expect(itemsAfterUndo).toHaveLength(1);
        expect(itemsAfterUndo[0].id).toBe('L1:history-item-1');
        expect(itemsAfterUndo[0].isActive).toBe(false);

        // Now M takes back its failed undo of `L1:history-item-1` on L2.
        const takenBack = l2Engine.takeBackHistoryEntry({
            windowId: 'M',
            historyAction: 'undo',
            targetHistoryItemId: 'L1:history-item-1',
            entryHistoryItemId: 'history-item-9'
        });
        expect(takenBack).toBe(true);
        const itemsAfterTakeBack = buildHistoryStackItems(
            l2Engine.getChangeLog(),
            { includeUndone: true }
        );
        expect(itemsAfterTakeBack).toHaveLength(1);
        expect(itemsAfterTakeBack[0].isActive).toBe(true);

        l2Engine.destroy();
    });

    test('_isRemoteUpdateNoopOnAnyDoc scopes to documentId and does not wake unrelated dormant glyphs', () => {
        const engine = new PatchSyncEngine({ windowId: 'W1' });
        engine.initFromJson(makeTwoGlyphFontJson());
        const docIdA = engine.glyphDocumentIdForName('a');
        const docIdB = engine.glyphDocumentIdForName('b');
        const glyphIdB = docIdB.slice('glyph:'.length);

        // Make glyph B dormant.
        const docB = engine.getDocumentInstance(docIdB);
        const bytesB = Y.encodeStateAsUpdate(docB);
        engine._glyphShards.set(glyphIdB, {
            kind: 'dormant',
            bytes: bytesB,
            checkpointSha256: null
        });
        engine._liveGlyphLruOrder.delete(glyphIdB);
        docB.destroy();

        // Create a fresh update using font-core's clientID at clock 0 (already
        // covered by font-core, NOT covered by glyph A's doc).
        const foreignDoc = new Y.Doc();
        foreignDoc.clientID = engine.yDoc.clientID;
        foreignDoc.getMap('glyph').set('note', 'fresh-for-a');
        const update = Y.encodeStateAsUpdate(foreignDoc);
        foreignDoc.destroy();

        const wakeSpy = jest.spyOn(engine, '_wakeGlyphDoc');
        // Targeted to docIdA: must NOT report noop just because font-core covers
        // that clientID/clock, and must NOT wake dormant glyph B.
        expect(engine._isRemoteUpdateNoopOnAnyDoc(update, docIdA)).toBe(false);
        expect(wakeSpy).not.toHaveBeenCalledWith(glyphIdB);

        // Targeted to an unloaded/unknown docId: must return false without scanning.
        expect(
            engine._isRemoteUpdateNoopOnAnyDoc(update, 'glyph:missing')
        ).toBe(false);
        expect(wakeSpy).not.toHaveBeenCalledWith(glyphIdB);

        engine.destroy();
    });

    test('_abandonHistoryReplay removes loggedEntry even when _changeLog index shifted', () => {
        const engine = new PatchSyncEngine({ windowId: 'W1' });
        engine.initFromJson(makeTwoGlyphFontJson());

        const filler = createLogEntry({
            timestamp: 1000,
            windowId: 'W1',
            windowRoleLabel: 'Main',
            historyItemId: 'history-item-1',
            historyAction: 'change',
            transactionLabel: 'Filler',
            transactionId: 1,
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.a:layers.m0:width',
            oldValue: 500,
            newValue: 510
        });
        const loggedUndo = createLogEntry({
            timestamp: 2000,
            windowId: 'W1',
            windowRoleLabel: 'Main',
            historyItemId: 'history-item-2',
            targetHistoryItemId: 'history-item-1',
            historyAction: 'undo',
            transactionLabel: 'Undo',
            transactionId: null,
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.a:layers.m0:width',
            oldValue: undefined,
            newValue: 'undo'
        });
        engine._appendChangeLogEntries([filler, loggedUndo]);
        const recordedIndex = engine._changeLog.length - 1;
        const loggedRef = engine._changeLog[recordedIndex];

        // Simulate a trim/shift moving `loggedRef` to index 0.
        engine._changeLog.splice(0, 1);
        expect(engine._changeLog[0]).toBe(loggedRef);
        expect(engine._changeLog[recordedIndex]).not.toBe(loggedRef);

        const problems = [];
        engine.onHistoryReplayProblem((p) => problems.push(p));
        const errSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});
        try {
            engine._abandonHistoryReplay(
                {
                    historyAction: 'undo',
                    historyItemId: 'history-item-1',
                    prepared: {
                        replayEntries: [],
                        itemRenames: []
                    },
                    committed: [],
                    nameMaps: engine._snapshotGlyphNameMaps(),
                    loggedEntry: loggedRef,
                    loggedEntryIndex: recordedIndex,
                    baselines: new Set(),
                    dependentTargets: [],
                    dependentRollbacks: []
                },
                new Error('simulated replay failure')
            );
        } finally {
            errSpy.mockRestore();
        }

        expect(engine.getChangeLog()).toHaveLength(0);
        expect(problems).toHaveLength(1);
        expect(problems[0].takenBackHistoryItemId).toBe(
            loggedRef.historyItemId
        );

        engine.destroy();
    });

    test('change-log incremental O(1) flags match station structural + cascading layer scopes', () => {
        // 1) Station add/remove mixing a font-root write with many glyph drawing paths.
        const stationEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'W1',
                windowRoleLabel: 'Main',
                historyItemId: 'station-tx',
                historyAction: 'change',
                transactionLabel: 'Add station',
                transactionId: 1,
                op: 'set',
                undoScope: 'font',
                path: 'masters',
                oldValue: [],
                newValue: [{ id: 'm1' }]
            })
        ];
        for (let i = 0; i < 200; i += 1) {
            stationEntries.push(
                createLogEntry({
                    timestamp: 1000,
                    windowId: 'W1',
                    windowRoleLabel: 'Main',
                    historyItemId: 'station-tx',
                    historyAction: 'change',
                    transactionLabel: 'Add station',
                    transactionId: 1,
                    op: 'add',
                    undoScope: 'layer',
                    path: `glyphs.g${i}:layers.m1:`,
                    oldValue: undefined,
                    newValue: { id: 'm1', width: 500 }
                })
            );
        }
        const fontTarget = resolveHistoryTargetItem(stationEntries, {
            historyAction: 'undo',
            surface: 'font'
        });
        expect(fontTarget?.id).toBe('station-tx');
        expect(fontTarget?.undoScope).toBe('font');
        expect(fontTarget?.originatingGlyphName).toBeNull();

        // 2) Multi-glyph drawing cascade stays layer-scoped on the originating drawing.
        const cascadeEntries = [
            createLogEntry({
                timestamp: 2000,
                windowId: 'W1',
                windowRoleLabel: 'Main',
                historyItemId: 'cascade-tx',
                historyAction: 'change',
                transactionLabel: 'Move point',
                transactionId: 2,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.a:layers.m0:width',
                oldValue: 500,
                newValue: 520,
                originatingGlyphName: 'a',
                originatingLayerId: 'm0'
            }),
            createLogEntry({
                timestamp: 2000,
                windowId: 'W1',
                windowRoleLabel: 'Main',
                historyItemId: 'cascade-tx',
                historyAction: 'change',
                transactionLabel: 'Move point',
                transactionId: 2,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.adieresis:layers.m0:width',
                oldValue: 500,
                newValue: 520,
                originatingGlyphName: 'a',
                originatingLayerId: 'm0'
            })
        ];
        const canvasTarget = resolveHistoryTargetItem(cascadeEntries, {
            glyphName: 'a',
            layerId: 'm0',
            historyAction: 'undo',
            surface: 'canvas'
        });
        expect(canvasTarget?.id).toBe('cascade-tx');
        expect(canvasTarget?.undoScope).toBe('layer');
    });

    test('diffYArray handles unintegrated prelim Y.Array with prelim Y.Map elements', () => {
        const prelim = new Y.Array();
        prelim.insert(0, [toYType({ a: 1 }), toYType({ b: 2 })]);
        // Must not throw or duplicate when diffing against identical plain values.
        diffYArray(prelim, [{ a: 1 }, { b: 2 }]);
        const doc = new Y.Doc();
        doc.getMap('root').set('arr', prelim);
        expect(prelim.toJSON()).toEqual([{ a: 1 }, { b: 2 }]);
        doc.destroy();
    });

    test('extractSfntTableSlices parses valid SFNT tables (including avar) and fails-safe on malformed headers', () => {
        // Build a minimal valid SFNT with 2 tables: `GPOS` (4 bytes) and `avar` (6 bytes).
        const headerSize = 12 + 2 * 16; // 44
        const gposData = new Uint8Array([1, 2, 3, 4]);
        const avarData = new Uint8Array([10, 20, 30, 40, 50, 60]);
        const buf = new Uint8Array(
            headerSize + gposData.length + avarData.length
        );
        const view = new DataView(buf.buffer);
        view.setUint32(0, 0x00010000, false); // TrueType sfntVersion
        view.setUint16(4, 2, false); // numTables = 2
        const writeRec = (idx, tag, offset, length) => {
            const rec = 12 + idx * 16;
            for (let i = 0; i < 4; i += 1) {
                buf[rec + i] = tag.charCodeAt(i);
            }
            view.setUint32(rec + 8, offset, false);
            view.setUint32(rec + 12, length, false);
        };
        writeRec(0, 'GPOS', headerSize, gposData.length);
        writeRec(1, 'avar', headerSize + gposData.length, avarData.length);
        buf.set(gposData, headerSize);
        buf.set(avarData, headerSize + gposData.length);

        const slices = extractSfntTableSlices(buf);
        expect(slices).not.toBeNull();
        expect(Array.from(slices.get('GPOS'))).toEqual([1, 2, 3, 4]);
        expect(Array.from(slices.get('avar'))).toEqual([
            10, 20, 30, 40, 50, 60
        ]);

        // Truncated / bad version / out-of-bounds table offset fail-safe to null.
        expect(extractSfntTableSlices(new Uint8Array(8))).toBeNull();
        const badVersion = new Uint8Array(buf);
        new DataView(badVersion.buffer).setUint32(0, 0xdeadbeef, false);
        expect(extractSfntTableSlices(badVersion)).toBeNull();
        const badOffset = new Uint8Array(buf);
        new DataView(badOffset.buffer).setUint32(12 + 8, 99999, false);
        expect(extractSfntTableSlices(badOffset)).toBeNull();
    });
});
