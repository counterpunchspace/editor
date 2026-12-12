jest.mock('../js/change-bridge-init', () => ({
    getCommittedChangeRefreshPromise: () => Promise.resolve()
}));

const { PatchSyncEngine } = require('../js/patch-sync-engine');

describe('Async Python cross-font stale context safety', () => {
    let originalReadyState;

    function loadModules(readyState = 'loading') {
        jest.resetModules();
        originalReadyState = document.readyState;
        Object.defineProperty(document, 'readyState', {
            configurable: true,
            value: readyState
        });

        let uiSync;
        let postExec;
        try {
            jest.isolateModules(() => {
                uiSync = require('../js/python-ui-sync');
                postExec = require('../js/python-post-execution');
            });
        } finally {
            Object.defineProperty(document, 'readyState', {
                configurable: true,
                value: originalReadyState
            });
        }

        return { ...uiSync, ...postExec };
    }

    function makeFontSnapshot(glyphName, width) {
        return {
            masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
            glyphs: [
                {
                    name: glyphName,
                    layers: [
                        {
                            id: 'default',
                            width,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: []
                        }
                    ]
                }
            ]
        };
    }

    afterEach(() => {
        delete window.fontManager;
        delete window.patchSyncEngine;
        delete window.beforePythonExecution;
        delete window.afterPythonExecution;
        delete window.pythonExecutionHistoryContext;
        delete window.setFontLoadingState;
        delete window.__counterpunchPythonPostExecutionHookInstalled;
        delete window.cloudPlugin;
    });

    test('switching currentFont and patchSyncEngine during async Python aborts cleanly without mutating Font B', async () => {
        const { openPythonEditContext } = loadModules('complete');

        const snapshotA = makeFontSnapshot('A', 600);
        const snapshotB = makeFontSnapshot('B', 720);
        const fontA = {
            babelfontData: snapshotA,
            babelfontJson: JSON.stringify(snapshotA),
            syncJsonFromModel: jest.fn()
        };
        const fontB = {
            babelfontData: snapshotB,
            babelfontJson: JSON.stringify(snapshotB),
            syncJsonFromModel: jest.fn()
        };

        const bridgeA = new PatchSyncEngine('stale-context-font-a');
        bridgeA.initFromJson(snapshotA);
        const bridgeB = new PatchSyncEngine('stale-context-font-b');
        bridgeB.initFromJson(snapshotB);

        const emittedA = [];
        const emittedB = [];
        bridgeA.onLocalUpdate((update, _msg, entries) => {
            emittedA.push({ update, entries });
        });
        bridgeB.onLocalUpdate((update, _msg, entries) => {
            emittedB.push({ update, entries });
        });

        const abortSpyA = jest.spyOn(bridgeA, 'abortTransaction');
        const applySpyB = jest.spyOn(bridgeB, 'applySyntheticChangeSet');
        const endSpyB = jest.spyOn(bridgeB, 'endTransaction');

        try {
            window.fontManager = {
                currentFont: fontA,
                updateDirtyIndicator: jest.fn()
            };
            window.patchSyncEngine = bridgeA;

            const historyContext = openPythonEditContext(
                'await asyncio.sleep(0)'
            );
            expect(historyContext.font).toBe(fontA);
            expect(historyContext.bridge).toBe(bridgeA);
            expect(historyContext.transactionStarted).toBe(true);
            expect(bridgeA.inTransaction).toBe(true);

            // User switches to Font B while async Python on Font A is in flight.
            window.fontManager.currentFont = fontB;
            window.patchSyncEngine = bridgeB;

            await window.afterPythonExecution(
                { succeeded: true },
                historyContext
            );

            // Font B and its bridge/Y.Doc/undo stack must be completely untouched.
            expect(fontB.syncJsonFromModel).not.toHaveBeenCalled();
            expect(applySpyB).not.toHaveBeenCalled();
            expect(endSpyB).not.toHaveBeenCalled();
            expect(emittedB).toHaveLength(0);
            expect(bridgeB.canUndo()).toBe(false);
            expect(bridgeB.captureYDocFontJson().glyphs).toEqual(
                bridgeB.getDocView().glyphs
            );

            // Font A's original bridge must have aborted its open transaction cleanly.
            expect(abortSpyA).toHaveBeenCalledTimes(1);
            expect(bridgeA.inTransaction).toBe(false);
            expect(emittedA).toHaveLength(0);

            // Verify recording suppression on bridgeA was released (subsequent edits record normally).
            bridgeA.applySyntheticChangeSet(
                'Post-cleanup check',
                [
                    {
                        op: 'set',
                        path: ['glyphs', 'A', 'layers', 'default', 'width'],
                        oldValue: 600,
                        newValue: 650
                    }
                ],
                {
                    compileChangeSource: 'test-sync',
                    compileEditType: null
                }
            );
            expect(emittedA).toHaveLength(1);
            expect(bridgeA.canUndo()).toBe(true);
        } finally {
            bridgeA.destroy();
            bridgeB.destroy();
        }
    });

    test('switching only patchSyncEngine aborts original bridge without touching new bridge', () => {
        const { commitPythonExecutionSyntheticChanges } = loadModules();

        const snapshot = makeFontSnapshot('A', 600);
        const currentFont = {
            babelfontData: snapshot,
            babelfontJson: JSON.stringify(snapshot),
            syncJsonFromModel: jest.fn()
        };
        const releaseA = jest.fn();
        const bridgeA = {
            setRecordingSuppressed: jest.fn(),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        const bridgeB = {
            setRecordingSuppressed: jest.fn(),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };

        commitPythonExecutionSyntheticChanges(
            currentFont,
            {
                beforeFontDataJson: JSON.stringify(makeFontSnapshot('A', 500)),
                label: 'Python script',
                transactionStarted: true,
                releaseRecordingSuppression: releaseA,
                font: currentFont,
                bridge: bridgeA
            },
            bridgeB
        );

        expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
        expect(bridgeB.applySyntheticChangeSet).not.toHaveBeenCalled();
        expect(bridgeB.endTransaction).not.toHaveBeenCalled();
        expect(bridgeB.abortTransaction).not.toHaveBeenCalled();
        expect(bridgeB.setRecordingSuppressed).not.toHaveBeenCalled();

        expect(releaseA).toHaveBeenCalledTimes(1);
        expect(bridgeA.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridgeA.endTransaction).not.toHaveBeenCalled();
    });

    test('falls back to endTransaction and setRecordingSuppressed(false) on original bridge when abortTransaction and release callback are absent', () => {
        const { commitPythonExecutionSyntheticChanges } = loadModules();

        const fontA = {
            babelfontJson: JSON.stringify(makeFontSnapshot('A', 600)),
            syncJsonFromModel: jest.fn()
        };
        const fontB = {
            babelfontJson: JSON.stringify(makeFontSnapshot('B', 720)),
            syncJsonFromModel: jest.fn()
        };
        const bridgeA = {
            setRecordingSuppressed: jest.fn(),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn()
        };
        const bridgeB = {
            setRecordingSuppressed: jest.fn(),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn()
        };

        commitPythonExecutionSyntheticChanges(
            fontB,
            {
                beforeFontDataJson: fontA.babelfontJson,
                label: 'Python script',
                transactionStarted: true,
                font: fontA,
                bridge: bridgeA
            },
            bridgeB
        );

        expect(fontB.syncJsonFromModel).not.toHaveBeenCalled();
        expect(bridgeB.applySyntheticChangeSet).not.toHaveBeenCalled();
        expect(bridgeB.endTransaction).not.toHaveBeenCalled();
        expect(bridgeB.setRecordingSuppressed).not.toHaveBeenCalled();

        expect(bridgeA.setRecordingSuppressed).toHaveBeenCalledWith(false);
        expect(bridgeA.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('commits normally when currentFont and patchSyncEngine match historyContext', () => {
        const { openPythonEditContext, commitPythonExecutionSyntheticChanges } =
            loadModules();

        const beforeSnapshot = makeFontSnapshot('A', 600);
        let currentSnapshot = beforeSnapshot;
        const fontA = {
            babelfontData: beforeSnapshot,
            babelfontJson: JSON.stringify(beforeSnapshot),
            syncJsonFromModel: jest.fn(function () {
                this.babelfontJson = JSON.stringify(currentSnapshot);
            })
        };
        const releaseA = jest.fn();
        const bridgeA = {
            beginTransaction: jest.fn(),
            beginRecordingSuppression: jest.fn(() => releaseA),
            setRecordingSuppressed: jest.fn(),
            applySyntheticChangeSet: jest.fn(),
            endTransaction: jest.fn(() => ({ changeLogEntries: [] })),
            abortTransaction: jest.fn()
        };

        window.fontManager = { currentFont: fontA };
        window.patchSyncEngine = bridgeA;

        const historyContext = openPythonEditContext(
            'font.glyphs["A"].width = 640'
        );
        fontA.syncJsonFromModel.mockClear();
        currentSnapshot = makeFontSnapshot('A', 640);
        commitPythonExecutionSyntheticChanges(fontA, historyContext, bridgeA);

        expect(fontA.syncJsonFromModel).toHaveBeenCalledTimes(1);
        expect(bridgeA.applySyntheticChangeSet).toHaveBeenCalledTimes(1);
        expect(bridgeA.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridgeA.abortTransaction).not.toHaveBeenCalled();
        expect(releaseA).toHaveBeenCalled();
    });
});
