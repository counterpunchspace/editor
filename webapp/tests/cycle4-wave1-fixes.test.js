const { OutlineEditor } = require('../js/glyph-canvas/outline-editor.ts');
const { setupFontLoadingListener } = require('../js/glyph-canvas.ts');
const fontManagerModule = require('../js/font-manager.ts');
const fontCompilationModule = require('../js/font-compilation.ts');
const changeBridgeInit = require('../js/change-bridge-init.ts');

describe('Cycle 4 Wave 1 fixes (PM-27, PM-28, PM-35, PM-36)', () => {
    test('PM-27: editingFontCompiled does NOT clear idle view lock on skippedSupersededRevision', async () => {
        setupFontLoadingListener();
        const fm = fontManagerModule.default || window.fontManager;
        const currentFontSpy = jest
            .spyOn(fm, 'currentFont', 'get')
            .mockReturnValue({
                path: 'font-a',
                compileRequestVersion: 10
            });
        const prevWindowFm = window.fontManager;
        const prevGc = window.glyphCanvas;
        const releaseDeferredPaintAfterFailedCompile = jest.fn();
        window.fontManager = {
            currentFont: {
                path: 'font-a',
                compileRequestVersion: 10
            }
        };
        window.glyphCanvas = {
            hasPendingIdleViewLock: () => true,
            releaseDeferredPaintAfterFailedCompile
        };

        try {
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontPath: 'font-a',
                        fontRevisionKey: '5',
                        fontBytes: new Uint8Array([1, 2, 3])
                    }
                })
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(
                releaseDeferredPaintAfterFailedCompile
            ).not.toHaveBeenCalled();

            // Mismatched font path MUST still clear the idle view lock.
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontPath: 'font-other',
                        fontRevisionKey: '10',
                        fontBytes: new Uint8Array([1, 2, 3])
                    }
                })
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(
                releaseDeferredPaintAfterFailedCompile
            ).toHaveBeenCalledTimes(1);
        } finally {
            currentFontSpy.mockRestore();
            if (prevWindowFm === undefined) delete window.fontManager;
            else window.fontManager = prevWindowFm;
            if (prevGc === undefined) delete window.glyphCanvas;
            else window.glyphCanvas = prevGc;
        }
    });

    test('PM-28: sendMessage with skipStateMachine does not touch _workerDocCacheState.inFlight', async () => {
        const fc = fontCompilationModule.default || window.fontCompilation;
        const origWorker = fc.worker;
        const origState = fc._workerDocCacheState;
        const posted = [];
        fc.worker = {
            postMessage: (msg) => {
                posted.push(msg);
                queueMicrotask(() => {
                    const entry = fc.pendingCompilations.get(msg.id);
                    if (entry) {
                        fc.pendingCompilations.delete(msg.id);
                        entry.resolve({ ok: true });
                    }
                });
            }
        };
        fc._workerDocCacheState = {
            kind: 'mutating',
            epoch: 1,
            replaceEpoch: 0,
            seeded: true,
            inFlight: 1,
            queuedMirrors: 0,
            loadedIds: new Set(['font-core'])
        };

        try {
            await fc.sendMessage(
                { type: 'seedYdoc', preserveLocalFont: true },
                undefined,
                { skipSyncTracking: true, skipStateMachine: true }
            );
            // inFlight must remain 1 (neither incremented nor decremented).
            expect(fc._workerDocCacheState.kind).toBe('mutating');
            expect(fc._workerDocCacheState.inFlight).toBe(1);
            expect(posted).toHaveLength(1);
        } finally {
            fc.worker = origWorker;
            fc._workerDocCacheState = origState;
        }
    });

    test('PM-36: flushPendingKeyboardPreviewCommit loops until active drag, in-flight preview, and newly queued pending commit all drain', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        const order = [];
        let pendingCount = 2;
        let inFlightOnce = true;

        editor._activeDragCommitPromise = Promise.resolve().then(() => {
            order.push('drag');
            editor._activeDragCommitPromise = null;
        });
        editor._keyboardPreviewInFlightPromise = () => {
            if (!inFlightOnce) return null;
            inFlightOnce = false;
            return Promise.resolve().then(() => {
                order.push('inFlight');
            });
        };
        editor.hasPendingKeyboardPreviewCommit = () => pendingCount > 0;
        const flushPendingCommit = jest.fn(async () => {
            order.push(`pending-${pendingCount}`);
            pendingCount -= 1;
        });
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: { flushPendingCommit },
            configurable: true
        });

        await editor.flushPendingKeyboardPreviewCommit();

        expect(order).toEqual(['drag', 'inFlight', 'pending-2', 'pending-1']);
        expect(flushPendingCommit).toHaveBeenCalledTimes(2);
    });

    test('PM-35: window.getCommittedChangeRefreshPromise is exposed and rejection propagation pattern rejects cleanly', async () => {
        expect(typeof changeBridgeInit.getCommittedChangeRefreshPromise).toBe(
            'function'
        );
        expect(window.getCommittedChangeRefreshPromise).toBe(
            changeBridgeInit.getCommittedChangeRefreshPromise
        );
        // Verify rejection propagation in completionPromise pattern
        let resolveCompletion;
        const completionPromise = new Promise((resolve, reject) => {
            resolveCompletion = (p) => {
                void p.then(resolve, reject);
            };
        });
        completionPromise.catch(() => undefined);
        resolveCompletion(Promise.reject(new Error('worker-sync-failed')));
        await expect(completionPromise).rejects.toThrow('worker-sync-failed');
    });
});
