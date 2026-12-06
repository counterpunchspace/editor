/**
 * Regression tests for Cycle 70 Core Compile/Bridge audit fix (CC-1):
 * `applyLocalGeneratedYjsUpdate` must not append `_changeLog` entries before
 * `packetsToApply` and `postApplyDocIds` succeed, so a pre-apply refusal
 * (`ClockGapError`) or write error never leaves phantom undo entries.
 */

const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { setYPath } = require('../js/change-bridge-ydoc');
const {
    ClockGapError,
    isDocumentBroken
} = require('../js/yjs-update-integrity');

function drawing(id, stationId, width = 500) {
    return {
        id,
        width,
        master: { type: 'DefaultForMaster', master: stationId },
        shapes: [],
        anchors: []
    };
}

function station(id) {
    return { id, name: { dflt: id }, location: {} };
}

function makeFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Cycle70' },
        axes: [],
        masters: [station('m1'), station('m2')],
        glyphs: [
            {
                name: 'A',
                production_name: null,
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [drawing('m1', 'm1', 500), drawing('m2', 'm2', 550)]
            }
        ],
        note: 'initial'
    };
}

describe('Cycle 70 CC-1: applyLocalGeneratedYjsUpdate history atomicity', () => {
    test('pre-apply ClockGapError refusal leaves _changeLog unchanged and canUndo() false', () => {
        const engine = new PatchSyncEngine('cc1-clock-gap');
        engine.initFromJson(makeFont());

        const shards = engine.encodeDocumentSet();
        const coreBytes = shards.find(
            (shard) => shard.documentId === 'font-core'
        ).bytes;
        const json = engine.getFontJsonSnapshot();
        const nextStations = json.masters.filter((m) => m.id !== 'm2');

        // Build a worker-style core update that skips an unapplied predecessor
        // edit from the same client on the same map key so
        // `applyUpdateWithIntegrity` refuses it with `ClockGapError` before
        // mutating `engine.yDoc`.
        const workerDoc = new Y.Doc({ gc: false });
        Y.applyUpdate(workerDoc, coreBytes);
        workerDoc.transact(() => {
            workerDoc.getMap('font').set('note', 'missing-predecessor-edit');
        });
        const afterMissingEdit = Y.encodeStateVector(workerDoc);
        workerDoc.transact(() => {
            workerDoc.getMap('font').set('note', 'depends-on-missing-edit');
            setYPath(workerDoc.getMap('font'), ['masters'], nextStations);
        });
        const gappedCoreUpdate = Y.encodeStateAsUpdate(
            workerDoc,
            afterMissingEdit
        );

        const logLengthBefore = engine.getChangeLog().length;
        let listenerCalls = 0;
        engine.onChangeLogUpdate(() => {
            listenerCalls += 1;
        });
        const listenerCallsBefore = listenerCalls;

        expect(() =>
            engine.applyLocalGeneratedYjsUpdate(
                gappedCoreUpdate,
                [
                    {
                        op: 'set',
                        path: ['masters'],
                        oldValue: JSON.parse(JSON.stringify(json.masters)),
                        newValue: JSON.parse(JSON.stringify(nextStations)),
                        compileChangeSource: 'station-topology',
                        compileEditType: 'station-topology'
                    }
                ],
                'Remove station',
                null,
                [{ documentId: 'font-core', update: gappedCoreUpdate }]
            )
        ).toThrow(ClockGapError);

        // Pre-apply refusal leaves font-core intact and writable, and must NOT
        // leave a phantom undo entry in `_changeLog`.
        expect(isDocumentBroken('font-core')).toBe(false);
        expect(engine.getChangeLog().length).toBe(logLengthBefore);
        expect(engine.canUndo(null, null, null, 'font')).toBe(false);
        expect(listenerCalls).toBe(listenerCallsBefore);
        expect(engine.getFontJsonSnapshot().masters.map((m) => m.id)).toEqual([
            'm1',
            'm2'
        ]);
        engine.destroy();
    });

    test('valid applyLocalGeneratedYjsUpdate records history and undoes cleanly', () => {
        const engine = new PatchSyncEngine('cc1-valid-apply');
        engine.initFromJson(makeFont());

        const shards = engine.encodeDocumentSet();
        const coreBytes = shards.find(
            (shard) => shard.documentId === 'font-core'
        ).bytes;
        const json = engine.getFontJsonSnapshot();
        const nextStations = json.masters.filter((m) => m.id !== 'm2');

        const workerDoc = new Y.Doc({ gc: false });
        Y.applyUpdate(workerDoc, coreBytes);
        const baseline = Y.encodeStateVector(workerDoc);
        workerDoc.transact(() => {
            setYPath(workerDoc.getMap('font'), ['masters'], nextStations);
        });
        const validCoreUpdate = Y.encodeStateAsUpdate(workerDoc, baseline);

        const emittedUpdates = [];
        engine.onLocalUpdate((update, entries, documentId) => {
            emittedUpdates.push({ update, entries, documentId });
        });

        const commitResult = engine.applyLocalGeneratedYjsUpdate(
            validCoreUpdate,
            [
                {
                    op: 'set',
                    path: ['masters'],
                    oldValue: JSON.parse(JSON.stringify(json.masters)),
                    newValue: JSON.parse(JSON.stringify(nextStations)),
                    compileChangeSource: 'station-topology',
                    compileEditType: 'station-topology'
                }
            ],
            'Remove station',
            null,
            [{ documentId: 'font-core', update: validCoreUpdate }]
        );

        expect(commitResult).not.toBeNull();
        expect(engine.getFontJsonSnapshot().masters.map((m) => m.id)).toEqual([
            'm1'
        ]);
        expect(engine.canUndo(null, null, null, 'font')).toBe(true);
        expect(emittedUpdates.length).toBe(1);

        const undone = engine.undo(null, null, null, 'font');
        expect(undone).not.toBeNull();
        expect(engine.getFontJsonSnapshot().masters.map((m) => m.id)).toEqual([
            'm1',
            'm2'
        ]);
        engine.destroy();
    });
});
