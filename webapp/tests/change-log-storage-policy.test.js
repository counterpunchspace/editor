import {
    cloneChangeLogEntryForHistoryAction,
    compactChangeLogEntryForStorage,
    computeChangeLogTrimCutoff,
    estimateChangeLogSnapshotBytes,
    estimateValueApproxBytes,
    getChangeLogEntryApproxBytes,
    getEffectiveEmissionEntries,
    getSemanticEntriesForHistoryItem,
    shiftCollaboratorDrawingSetTouchesAfterTrim,
    shiftCollaboratorTouchesAfterTrim,
    shiftDroppedCollaboratorTouchSeqAfterTrim,
    summarizeCollaborationLogValue
} from '../js/change-log-storage-policy';
import { estimateValueApproxBytes as reexportedEstimateValueApproxBytes } from '../js/patch-sync-engine';
import { isCompactReplayJsonValue } from '../js/change-log';

describe('change-log-storage-policy (PM-319)', () => {
    test('patch-sync-engine re-exports estimateValueApproxBytes identically', () => {
        expect(reexportedEstimateValueApproxBytes).toBe(
            estimateValueApproxBytes
        );
    });

    test('estimateValueApproxBytes & estimateChangeLogSnapshotBytes handle primitives, arrays, objects, Uint8Array, and compact JSON sentinels', () => {
        expect(estimateValueApproxBytes(null)).toBe(4);
        expect(estimateValueApproxBytes(true)).toBe(4);
        expect(estimateValueApproxBytes(42)).toBe(8);
        expect(estimateValueApproxBytes('abc')).toBe(30);
        expect(estimateValueApproxBytes(new Uint8Array(100))).toBe(148);
        expect(estimateValueApproxBytes([])).toBe(64);
        expect(estimateValueApproxBytes({})).toBe(96);
        expect(
            estimateChangeLogSnapshotBytes({ __cpCompactJson: '{"a":1}' })
        ).toBe(7 * 2 + 128);
    });

    test('summarizeCollaborationLogValue summarizes strings, arrays, objects, and compact JSON', () => {
        expect(summarizeCollaborationLogValue(42)).toBe(42);
        expect(summarizeCollaborationLogValue('short')).toBe('short');
        expect(summarizeCollaborationLogValue('x'.repeat(200))).toContain(
            '200 chars'
        );
        expect(summarizeCollaborationLogValue([1, 2, 3])).toBe('[Array(3)]');
        expect(
            summarizeCollaborationLogValue({ __cpCompactJson: '{"a":1}' })
        ).toBe('[Compact JSON (7 chars)]');
        expect(
            summarizeCollaborationLogValue({ a: 1, b: 2, c: 3, d: 4, e: 5 })
        ).toBe('{Object(5 keys: a, b, c, d, …)}');
    });

    test('compactChangeLogEntryForStorage compacts large replay payloads and summarizes large distinct display values', () => {
        const big = {
            shapes: Array.from({ length: 40 }, (_, i) => ({
                closed: true,
                nodes: [{ x: i * 10, y: i * 20, nodetype: 'Line' }]
            }))
        };
        const entry = {
            id: 'e-1',
            timestamp: 1,
            windowId: 'main',
            op: 'replace',
            path: 'glyphs.a:layers.M1',
            oldValue: { ...big },
            newValue: big,
            replayOldValue: big,
            replayNewValue: big
        };
        const compacted = compactChangeLogEntryForStorage(entry);
        expect(isCompactReplayJsonValue(compacted.replayOldValue)).toBe(true);
        expect(isCompactReplayJsonValue(compacted.replayNewValue)).toBe(true);
        // Same-ref newValue shares compact sentinel
        expect(compacted.newValue).toBe(compacted.replayNewValue);
        // Distinct large oldValue is summarized
        expect(typeof compacted.oldValue).toBe('string');
        expect(getChangeLogEntryApproxBytes(compacted)).toBeGreaterThan(512);
    });

    test('cloneChangeLogEntryForHistoryAction, getSemanticEntriesForHistoryItem, and getEffectiveEmissionEntries', () => {
        const base = {
            id: 'e-1',
            timestamp: 10,
            windowId: 'main',
            windowRoleLabel: 'Main',
            op: 'replace',
            path: 'glyphs.a:name',
            oldValue: { k: 'v' },
            newValue: { k: 'v2' },
            replayOldValue: { k: 'v' },
            replayNewValue: { k: 'v2' },
            glyphRenames: [{ oldName: 'a', newName: 'b' }]
        };
        const cloned = cloneChangeLogEntryForHistoryAction(
            base,
            'undo',
            'item-1',
            20,
            'main',
            'Main'
        );
        expect(cloned.historyAction).toBe('undo');
        expect(cloned.replayOldValue).toBeUndefined();
        expect(cloned.replayNewValue).toBeUndefined();
        expect(cloned.glyphRenames).toEqual([{ oldName: 'b', newName: 'a' }]);

        const semantic = getSemanticEntriesForHistoryItem(
            { entries: [base] },
            'redo',
            'item-1',
            30,
            'main',
            'Main'
        );
        expect(semantic).toHaveLength(1);
        expect(semantic[0].glyphRenames).toEqual([
            { oldName: 'a', newName: 'b' }
        ]);

        expect(
            getEffectiveEmissionEntries([
                { ...base, semanticChangeLogEntries: [cloned] }
            ])
        ).toEqual([cloned]);
    });

    test('computeChangeLogTrimCutoff respects item groups, maxTrimmable, and byte budget', () => {
        const mk = (id, historyItemId, padLen = 100) => ({
            id,
            historyItemId,
            historyAction: 'change',
            timestamp: 1,
            windowId: 'main',
            op: 'replace',
            path: 'glyphs.a:layers.M1.width',
            oldValue: 'a'.repeat(padLen),
            newValue: 'b'.repeat(padLen)
        });
        const log = [
            mk('1', 'item-1', 400),
            mk('2', 'item-1', 400),
            mk('3', 'item-2', 400),
            mk('4', 'item-3', 400)
        ];
        const totalBytes = log.reduce(
            (sum, e) => sum + getChangeLogEntryApproxBytes(e),
            0
        );
        // Budget allows only 1-2 items; cut must not split item-1 or exceed maxTrimmable
        const cut = computeChangeLogTrimCutoff(log, totalBytes, 3, {
            maxItems: 2,
            maxEntries: 100,
            maxBytes: totalBytes + 1
        });
        expect(cut).toBe(2);

        // When lastLocalUpdateLogIndex=1 lands inside item-1 (indices 0,1), boundary walk backs off to 0
        const blockedCut = computeChangeLogTrimCutoff(log, totalBytes, 1, {
            maxItems: 2,
            maxEntries: 100,
            maxBytes: totalBytes + 1
        });
        expect(blockedCut).toBe(0);
    });

    test('shiftCollaborator*AfterTrim shifts positive sequences and drops expired ones', () => {
        expect(
            shiftCollaboratorTouchesAfterTrim(
                [
                    { seq: 2, path: 'glyphs.a' },
                    { seq: 5, path: 'glyphs.b', isBackground: true }
                ],
                3
            )
        ).toEqual([
            {
                seq: 2,
                path: 'glyphs.b',
                segments: undefined,
                isBackground: true
            }
        ]);
        expect(
            shiftCollaboratorDrawingSetTouchesAfterTrim(
                [
                    { seq: 1, glyphName: 'a' },
                    { seq: 4, glyphName: 'b' }
                ],
                2
            )
        ).toEqual([{ seq: 2, glyphName: 'b' }]);
        expect(shiftDroppedCollaboratorTouchSeqAfterTrim(5, 2)).toBe(3);
        expect(shiftDroppedCollaboratorTouchSeqAfterTrim(2, 5)).toBeNull();
        expect(shiftDroppedCollaboratorTouchSeqAfterTrim(null, 2)).toBeNull();
    });
});
