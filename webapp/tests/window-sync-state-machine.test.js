const { WindowSync } = require('../js/window-sync');

const MAIN_ROLE = {
    sessionId: 'sm-test',
    isMainWindow: () => true,
    isLinkedWindow: () => false
};

const LINKED_ROLE = {
    sessionId: 'sm-test',
    isMainWindow: () => false,
    isLinkedWindow: () => true
};

class MockBroadcastChannel {
    constructor(name) {
        this.name = name;
        this.onmessage = null;
        this.posted = [];
        MockBroadcastChannel.channels.push(this);
    }

    postMessage(msg) {
        this.posted.push(msg);
    }

    close() {
        this.onmessage = null;
    }
}
MockBroadcastChannel.channels = [];

function makeBridge(windowId, overrides = {}) {
    return {
        windowId,
        onLocalUpdate: jest.fn(),
        offLocalUpdate: jest.fn(),
        importChangeLog: jest.fn(),
        importCollaborationMessages: jest.fn(),
        applySnapshotBytes: jest.fn(),
        applyDocumentSetState: jest.fn(),
        applyRemoteUpdate: jest.fn(),
        takeBackHistoryEntry: jest.fn(() => true),
        ...overrides
    };
}

describe('WindowSync explicit state machines', () => {
    const previousBroadcastChannel = global.BroadcastChannel;
    const previousWindowRole = window.windowRole;
    const previousFontCompilation = window.fontCompilation;
    const previousLocks = navigator.locks;

    beforeEach(() => {
        MockBroadcastChannel.channels = [];
        global.BroadcastChannel = MockBroadcastChannel;
        window.windowRole = LINKED_ROLE;
        delete window.fontCompilation;
        delete navigator.locks;
        document.getElementById('linked-make-main-banner')?.remove();
        document.documentElement.classList.remove('linked-window-read-only');
        document.documentElement.dataset.linkedReadOnly = 'false';
    });

    afterEach(() => {
        jest.useRealTimers();
        global.BroadcastChannel = previousBroadcastChannel;
        window.windowRole = previousWindowRole;
        window.fontCompilation = previousFontCompilation;
        if (previousLocks === undefined) {
            delete navigator.locks;
        } else {
            navigator.locks = previousLocks;
        }
        document.getElementById('linked-make-main-banner')?.remove();
        document.documentElement.classList.remove('linked-window-read-only');
        document.documentElement.dataset.linkedReadOnly = 'false';
    });

    describe('FullStateBootstrapState', () => {
        test('duplicate requestFullState() while requested preserves active promise and timer without resetting state', () => {
            jest.useFakeTimers();
            const trackedPromises = [];
            window.fontCompilation = {
                setWorkerCacheDocumentReady: jest.fn(),
                trackWorkerDocumentSync: jest.fn((promise) => {
                    trackedPromises.push(promise);
                })
            };

            const sync = new WindowSync(
                makeBridge('linked-1'),
                'sm-bootstrap-dup'
            );
            try {
                expect(sync.fullStateBootstrapState).toEqual({ kind: 'idle' });

                sync.requestFullState();
                const firstState = sync.fullStateBootstrapState;
                expect(firstState.kind).toBe('requested');
                expect(firstState.resolve).toEqual(expect.any(Function));
                expect(firstState.reject).toEqual(expect.any(Function));
                expect(firstState.timer).not.toBeNull();
                expect(trackedPromises).toHaveLength(1);

                // Calling requestFullState() again while requested keeps the
                // exact same state/promise/timer and only re-sends the request.
                sync.requestFullState();
                expect(sync.fullStateBootstrapState).toBe(firstState);
                expect(trackedPromises).toHaveLength(1);
                expect(
                    window.fontCompilation.setWorkerCacheDocumentReady
                ).toHaveBeenCalledTimes(1);

                const requests = MockBroadcastChannel.channels[0].posted.filter(
                    (msg) => msg.type === 'full-state-request'
                );
                expect(requests).toHaveLength(2);

                // Transition to receiving and confirm duplicate requestFullState()
                // does not corrupt receiving state either.
                sync._handleMessage({
                    type: 'full-state-begin',
                    transferId: 'tx-1',
                    documents: [
                        {
                            documentId: 'font-core',
                            state: new Uint8Array([1, 2, 3])
                        }
                    ],
                    changeLog: [],
                    collaborationLog: [],
                    residency: {
                        sparse: false,
                        workingGlyphIds: [],
                        residentGlyphIds: [],
                        previewOnly: false
                    },
                    windowId: 'main-1',
                    sessionId: 'sm-test'
                });
                const receivingState = sync.fullStateBootstrapState;
                expect(receivingState.kind).toBe('receiving');
                expect(receivingState.transferId).toBe('tx-1');

                sync.requestFullState();
                expect(sync.fullStateBootstrapState).toBe(receivingState);
                expect(trackedPromises).toHaveLength(1);

                // Cleanly settle the tracked promise before destroy so Jest
                // does not report an unhandled rejection.
                trackedPromises[0].catch(() => {});
            } finally {
                sync.destroy();
            }
        });

        test('_failFullStateTransfer(err) transitions to failed, rejects promise, clears timer, and does not schedule flush or take-backs', async () => {
            jest.useFakeTimers();
            let trackedPromise = null;
            window.fontCompilation = {
                setWorkerCacheDocumentReady: jest.fn(),
                trackWorkerDocumentSync: jest.fn((promise) => {
                    trackedPromise = promise;
                })
            };

            const bridge = makeBridge('linked-2');
            const sync = new WindowSync(bridge, 'sm-bootstrap-fail');
            const flushSpy = jest.spyOn(sync, '_flushPendingYjsUpdates');
            const takeBackSpy = jest.spyOn(sync, '_applyHistoryTakeBacks');

            try {
                sync.requestFullState();
                expect(sync.fullStateBootstrapState.kind).toBe('requested');

                // Queue both a yjs-update and a history take-back while bootstrap is in flight.
                sync._handleMessage({
                    type: 'yjs-update',
                    updates: [
                        {
                            documentId: 'font-core',
                            update: new Uint8Array([1])
                        }
                    ],
                    windowId: 'main-1',
                    sessionId: 'sm-test'
                });
                sync._handleMessage({
                    type: 'history-entry-taken-back',
                    takeBack: {
                        historyAction: 'undo',
                        targetHistoryItemId: 'item-1',
                        entryHistoryItemId: 'entry-1',
                        windowId: 'main-1'
                    },
                    windowId: 'main-1',
                    sessionId: 'sm-test'
                });

                const err = new Error('snapshot aborted');
                sync._failFullStateTransfer(err);

                expect(sync.fullStateBootstrapState).toEqual({
                    kind: 'failed',
                    error: err
                });
                await expect(trackedPromise).rejects.toThrow(
                    'snapshot aborted'
                );

                // Flush microtasks and advance timers past timeout: neither
                // _flushPendingYjsUpdates nor _applyHistoryTakeBacks may run,
                // and no lingering timeout may fire.
                await Promise.resolve();
                await Promise.resolve();
                jest.advanceTimersByTime(120_000);
                await Promise.resolve();

                expect(flushSpy).not.toHaveBeenCalled();
                expect(takeBackSpy).not.toHaveBeenCalled();
                expect(bridge.applyRemoteUpdate).not.toHaveBeenCalled();
                expect(bridge.takeBackHistoryEntry).not.toHaveBeenCalled();
            } finally {
                sync.destroy();
            }
        });
    });

    describe('MainLivenessState', () => {
        test('late _noteMainAlive() while linked-detached stays linked-detached and does not re-arm missing-latch', () => {
            const sync = new WindowSync(
                makeBridge('linked-3'),
                'sm-liveness-detached'
            );
            try {
                expect(sync.mainLivenessState.kind).toBe('linked-alive');

                sync._handleMessage({
                    type: 'main-detached',
                    windowId: 'main-1',
                    sessionId: 'sm-test'
                });

                expect(sync.mainLivenessState).toEqual({
                    kind: 'linked-detached'
                });
                expect(sync.mainMissingLatched).toBe(true);
                expect(sync.linkedReadOnly).toBe(true);
                expect(
                    document.documentElement.classList.contains(
                        'linked-window-read-only'
                    )
                ).toBe(true);
                expect(
                    document.getElementById('linked-make-main-banner')?.dataset
                        .detached
                ).toBe('true');

                // Late main-heartbeat calling _noteMainAlive() must stay
                // linked-detached and keep read-only + detached overlay intact.
                sync._handleMessage({
                    type: 'main-heartbeat',
                    windowId: 'main-1',
                    sessionId: 'sm-test',
                    at: Date.now()
                });

                expect(sync.mainLivenessState).toEqual({
                    kind: 'linked-detached'
                });
                expect(sync.mainMissingLatched).toBe(true);
                expect(sync.linkedReadOnly).toBe(true);
                expect(
                    document.documentElement.classList.contains(
                        'linked-window-read-only'
                    )
                ).toBe(true);
                expect(
                    document.getElementById('linked-make-main-banner')?.dataset
                        .detached
                ).toBe('true');

                // _latchMainMissing() must also stay a no-op once detached.
                sync._latchMainMissing();
                expect(sync.mainLivenessState).toEqual({
                    kind: 'linked-detached'
                });
                expect(
                    document.getElementById('linked-make-main-banner')?.dataset
                        .detached
                ).toBe('true');
            } finally {
                sync.destroy();
            }
        });

        test('linked-alive -> linked-missing -> linked-alive removes overlay and read-only class', () => {
            const sync = new WindowSync(
                makeBridge('linked-4'),
                'sm-liveness-recover'
            );
            try {
                expect(sync.mainLivenessState.kind).toBe('linked-alive');
                expect(sync.mainMissingLatched).toBe(false);
                expect(sync.linkedReadOnly).toBe(false);

                sync._latchMainMissing();
                expect(sync.mainLivenessState.kind).toBe('linked-missing');
                expect(sync.mainMissingLatched).toBe(true);
                expect(sync.linkedReadOnly).toBe(true);
                expect(
                    document.documentElement.classList.contains(
                        'linked-window-read-only'
                    )
                ).toBe(true);
                expect(document.documentElement.dataset.linkedReadOnly).toBe(
                    'true'
                );
                expect(
                    document.getElementById('linked-make-main-banner')
                ).not.toBeNull();

                // Main answers: transitions back to linked-alive and clears DOM.
                sync._handleMessage({
                    type: 'main-heartbeat',
                    windowId: 'main-1',
                    sessionId: 'sm-test',
                    at: Date.now()
                });
                expect(sync.mainLivenessState.kind).toBe('linked-alive');
                expect(sync.mainMissingLatched).toBe(false);
                expect(sync.linkedReadOnly).toBe(false);
                expect(
                    document.documentElement.classList.contains(
                        'linked-window-read-only'
                    )
                ).toBe(false);
                expect(document.documentElement.dataset.linkedReadOnly).toBe(
                    'false'
                );
                expect(
                    document.getElementById('linked-make-main-banner')
                ).toBeNull();
            } finally {
                sync.destroy();
            }
        });

        test('claiming-main backs off to linked-alive when main-heartbeat arrives before probe timer fires', () => {
            jest.useFakeTimers();
            const sync = new WindowSync(
                makeBridge('linked-5'),
                'sm-liveness-claim'
            );
            const becomeMainSpy = jest
                .spyOn(sync, '_becomeMainWindow')
                .mockImplementation(() => {});

            try {
                sync._latchMainMissing();
                sync.claimMainWindow();
                expect(sync.mainLivenessState.kind).toBe('claiming-main');
                expect(sync.mainLivenessState.probeTimer).not.toBeNull();

                sync._handleMessage({
                    type: 'main-heartbeat',
                    windowId: 'main-1',
                    sessionId: 'sm-test',
                    at: Date.now()
                });
                expect(sync.mainLivenessState.kind).toBe('linked-alive');
                expect(
                    document.getElementById('linked-make-main-banner')
                ).toBeNull();

                jest.advanceTimersByTime(5_000);
                expect(becomeMainSpy).not.toHaveBeenCalled();
            } finally {
                sync.destroy();
            }
        });

        test('main window initializes in main liveness state', () => {
            window.windowRole = MAIN_ROLE;
            const sync = new WindowSync(makeBridge('main-1'), 'sm-main');
            try {
                expect(sync.mainLivenessState).toEqual({
                    kind: 'main',
                    lockRelease: null
                });
                expect(sync.mainMissingLatched).toBe(false);
                expect(sync.linkedReadOnly).toBe(false);
            } finally {
                sync.destroy();
            }
        });
    });
});
