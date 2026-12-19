const Y = require('yjs');

/** A real (complete) Yjs state: snapshots refuse bytes that are not one. */
function wholeDocState(tag) {
    const doc = new Y.Doc();
    doc.getMap('test').set('tag', tag);
    const bytes = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return bytes;
}

const {
    WindowSync,
    isLinkedPeerSnapshotSearch,
    linkedWindowSyncChannel,
    linkedWindowChangeLogSlice
} = require('../js/window-sync');

const MAIN_ROLE = {
    sessionId: 'test',
    isMainWindow: () => true,
    isLinkedWindow: () => false
};
const LINKED_ROLE = {
    sessionId: 'test',
    isMainWindow: () => false,
    isLinkedWindow: () => true
};

/** Minimal Web Locks: exclusive, FIFO, `ifAvailable`, abortable while queued. */
function createLockManager() {
    const held = new Set();
    const queues = new Map();
    const grant = (name) => {
        if (held.has(name)) return;
        const next = (queues.get(name) || []).shift();
        if (!next) return;
        held.add(name);
        Promise.resolve()
            .then(() => next.callback({ name }))
            .then(
                (value) => {
                    held.delete(name);
                    next.resolve(value);
                    grant(name);
                },
                (error) => {
                    held.delete(name);
                    next.reject(error);
                    grant(name);
                }
            );
    };
    return {
        isHeld: (name) => held.has(name),
        request(name, optionsOrCallback, maybeCallback) {
            const options =
                typeof optionsOrCallback === 'function'
                    ? {}
                    : optionsOrCallback;
            const callback =
                typeof optionsOrCallback === 'function'
                    ? optionsOrCallback
                    : maybeCallback;
            return new Promise((resolve, reject) => {
                const queue = queues.get(name) || [];
                queues.set(name, queue);
                if (options.ifAvailable && (held.has(name) || queue.length)) {
                    Promise.resolve(callback(null)).then(resolve, reject);
                    return;
                }
                const entry = { callback, resolve, reject };
                queue.push(entry);
                options.signal?.addEventListener('abort', () => {
                    const index = queue.indexOf(entry);
                    if (index < 0) return;
                    queue.splice(index, 1);
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
                grant(name);
            });
        }
    };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function makeBridge(windowId) {
    return {
        windowId,
        onLocalUpdate: () => {},
        getChangeLog: () => [],
        getCollaborationLog: () => [],
        listLiveGlyphDocumentIds: () => [],
        encodeDocumentState: () => wholeDocState('1')
    };
}

describe('linked window lifecycle', () => {
    const previousRole = window.windowRole;
    const previousFontCompilation = window.fontCompilation;
    const previousCloudPlugin = window.cloudPlugin;
    let syncs = [];

    function makeSync(role, windowId, channel = 'lifecycle-channel') {
        window.windowRole = role;
        const sync = new WindowSync(makeBridge(windowId), channel);
        syncs.push(sync);
        return sync;
    }

    beforeEach(() => {
        window.cloudPlugin = undefined;
    });

    afterEach(() => {
        for (const sync of syncs) {
            window.windowRole = LINKED_ROLE;
            sync.destroy();
        }
        syncs = [];
        delete navigator.locks;
        window.windowRole = previousRole;
        window.fontCompilation = previousFontCompilation;
        window.cloudPlugin = previousCloudPlugin;
        document.getElementById('linked-make-main-banner')?.remove();
        document.documentElement.dataset.linkedReadOnly = 'false';
    });

    test('a reloaded linked window still takes main’s document', () => {
        // The URL a linked tab reloads with, also one from before ?sync was kept.
        expect(
            isLinkedPeerSnapshotSearch(
                '?file=disk:///id/Font.glyphs&linked=1&windowSession=s'
            )
        ).toBe(true);
        expect(
            linkedWindowSyncChannel('?linked=1&syncChannel=counterpunch-font:x')
        ).toBe('counterpunch-font:x');
    });

    test('only main answers a full-state request', async () => {
        const main = makeSync(MAIN_ROLE, 'main');
        const linkedA = makeSync(LINKED_ROLE, 'linked-a');
        const sentByMain = [];
        const sentByA = [];
        main._send = (message) => sentByMain.push(message) > 0;
        linkedA._send = (message) => sentByA.push(message) > 0;
        const request = {
            type: 'full-state-request',
            windowId: 'linked-b',
            sessionId: 'test'
        };

        window.windowRole = LINKED_ROLE;
        linkedA._handleMessage(request);
        window.windowRole = MAIN_ROLE;
        main._handleMessage(request);
        await settle();

        expect(sentByA).toEqual([]);
        expect(sentByMain.map((message) => message.type)).toEqual([
            'full-state-begin',
            'full-state-end'
        ]);
    });

    test('a linked window sees main as gone only when main’s lock frees', async () => {
        const locks = createLockManager();
        navigator.locks = locks;
        const main = makeSync(MAIN_ROLE, 'main');
        const linked = makeSync(LINKED_ROLE, 'linked');
        await settle();

        expect(locks.isHeld('counterpunch-main:test:lifecycle-channel')).toBe(
            true
        );
        expect(linked.mainMissingLatched).toBe(false);
        // No liveness timers that a hidden main tab could miss.
        expect(main.mainLivenessState.kind).toBe('main');
        expect(linked.mainLivenessState.kind).toBe('linked-alive');
        expect(linked.mainLivenessState.pingTimer).toBeNull();

        // Main crashes: no closing message, only the lock goes.
        main.mainLivenessState.lockRelease();
        await settle();

        expect(linked.mainMissingLatched).toBe(true);
        expect(document.documentElement.dataset.linkedReadOnly).toBe('true');
        expect(document.getElementById('linked-make-main-banner')).toBeTruthy();
    });

    test('claiming main backs off while main still holds its lock', async () => {
        navigator.locks = createLockManager();
        const main = makeSync(MAIN_ROLE, 'main');
        const linked = makeSync(LINKED_ROLE, 'linked');
        const becomeMain = jest.fn();
        linked._becomeMainWindow = becomeMain;
        await settle();

        window.windowRole = LINKED_ROLE;
        linked.claimMainWindow();
        await settle();
        expect(becomeMain).not.toHaveBeenCalled();

        main.mainLivenessState.lockRelease();
        await settle();
        linked.claimMainWindow();
        await settle();
        expect(becomeMain).toHaveBeenCalledTimes(1);
    });

    test('another linked window closes when one becomes main', () => {
        const linked = makeSync(LINKED_ROLE, 'linked');
        const closing = jest.fn();
        linked.onMainWindowClosing(closing);
        linked._handleMessage({
            type: 'claim-main',
            windowId: 'linked-2',
            sessionId: 'test'
        });
        expect(closing).toHaveBeenCalledTimes(1);
    });

    test('main dropping the document blocks linked windows without a take-over offer', async () => {
        navigator.locks = createLockManager();
        const main = makeSync(MAIN_ROLE, 'main');
        const linked = makeSync(LINKED_ROLE, 'linked');
        await settle();

        window.windowRole = MAIN_ROLE;
        main.destroy();
        window.windowRole = LINKED_ROLE;
        await settle();

        expect(document.documentElement.dataset.linkedReadOnly).toBe('true');
        expect(linked.mainMissingLatched).toBe(true);
        const overlay = document.getElementById('linked-make-main-banner');
        expect(overlay?.dataset.detached).toBe('true');
        expect(overlay?.querySelector('[data-action="make-main"]')).toBeNull();
    });

    test('a linked window reports read-only once main is gone', async () => {
        navigator.locks = createLockManager();
        const main = makeSync(MAIN_ROLE, 'main');
        const linked = makeSync(LINKED_ROLE, 'linked');
        await settle();
        window.windowRole = LINKED_ROLE;
        expect(linked.linkedReadOnly).toBe(false);

        window.windowRole = MAIN_ROLE;
        main.destroy();
        window.windowRole = LINKED_ROLE;
        await settle();

        expect(linked.linkedReadOnly).toBe(true);
        window.windowRole = MAIN_ROLE;
        expect(linked.linkedReadOnly).toBe(false);
    });

    test('main’s failed cloud persist shows in linked windows', async () => {
        makeSync(MAIN_ROLE, 'main');
        makeSync(LINKED_ROLE, 'linked');
        const seen = [];
        const listener = (event) => seen.push(event.detail);

        window.windowRole = MAIN_ROLE;
        window.dispatchEvent(
            new CustomEvent('cloud-persist-failed', {
                detail: { documentId: 'glyph:a', reason: 'rejected' }
            })
        );
        window.addEventListener('cloud-persist-failed', listener);
        window.windowRole = LINKED_ROLE;
        await settle();
        window.removeEventListener('cloud-persist-failed', listener);

        // Both test windows share one `window`, so each relays the event once.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen[0]).toEqual({ documentId: 'glyph:a', reason: 'rejected' });
    });

    test('destroy clears the bootstrap timeout and pending hydration requests', async () => {
        jest.useFakeTimers();
        try {
            let bootstrap = null;
            window.fontCompilation = {
                setWorkerCacheDocumentReady: () => {},
                trackWorkerDocumentSync: (promise) => {
                    bootstrap = promise;
                }
            };
            const linked = makeSync(LINKED_ROLE, 'linked');
            linked.requestFullState();
            const hydration = linked.requestHydration({ glyphNames: ['a'] });
            expect(jest.getTimerCount()).toBeGreaterThan(0);

            linked.destroy();

            expect(jest.getTimerCount()).toBe(0);
            await expect(hydration).rejects.toThrow('WindowSync destroyed');
            await expect(bootstrap).rejects.toThrow('WindowSync destroyed');
        } finally {
            jest.useRealTimers();
        }
    });

    test('bootstrap history never starts inside a history item', () => {
        const entry = (historyItemId) => ({ historyItemId });
        const log = [
            entry('h1'),
            entry('h2'),
            entry('h2'),
            entry('h2'),
            entry('h3')
        ];
        expect(
            linkedWindowChangeLogSlice(log, 2).map((e) => e.historyItemId)
        ).toEqual(['h2', 'h2', 'h2', 'h3']);
        expect(linkedWindowChangeLogSlice(log, 10)).toHaveLength(5);
    });
});

describe('linked-window packets for a document not loaded here', () => {
    const previousRole = window.windowRole;
    afterEach(() => {
        window.windowRole = previousRole;
    });

    function syncWithGlyph() {
        window.windowRole = LINKED_ROLE;
        let loaded = false;
        const applied = [];
        const bridge = {
            ...makeBridge('w-hold'),
            getDocumentInstance: (documentId) =>
                documentId === 'glyph:A' && !loaded ? null : {},
            applyRemoteUpdate: jest.fn((update) => applied.push(update[0])),
            applyDocumentCatchUp: jest.fn((documentId, update) => {
                loaded = true;
                applied.push(update[0]);
            }),
            markDocumentBroken: jest.fn()
        };
        const sync = new WindowSync(bridge, 'hold-channel');
        const stats = { updateBytes: 0, collaborationMessageCount: 0 };
        const deliver = (packets) =>
            sync._applyInboundYjsMessages(
                [{ type: 'yjs-update', updates: packets }],
                stats
            );
        return { sync, bridge, applied, deliver, load: () => (loaded = true) };
    }

    it('holds deltas in order and applies them after the full state', () => {
        const { sync, bridge, applied, deliver } = syncWithGlyph();
        deliver([
            { update: new Uint8Array([1]), documentId: 'glyph:A' },
            { update: new Uint8Array([9]), documentId: 'font-core' },
            { update: new Uint8Array([2]), documentId: 'glyph:A' }
        ]);
        expect(applied).toEqual([9]);
        expect(sync.heldUntilLoadedCount('glyph:A')).toBe(2);
        expect(bridge.markDocumentBroken).not.toHaveBeenCalled();

        deliver([
            {
                update: new Uint8Array([0]),
                documentId: 'glyph:A',
                collaborationMessage: { source: 'window-sync.catch-up' }
            }
        ]);
        expect(applied).toEqual([9, 0, 1, 2]);
        expect(sync.heldUntilLoadedCount('glyph:A')).toBe(0);
        sync.destroy?.();
    });

    it('applies held deltas first once another path loaded the document', () => {
        const { sync, applied, deliver, load } = syncWithGlyph();
        deliver([{ update: new Uint8Array([1]), documentId: 'glyph:A' }]);
        load();
        deliver([{ update: new Uint8Array([2]), documentId: 'glyph:A' }]);
        expect(applied).toEqual([1, 2]);
        sync.destroy?.();
    });

    it('CT-16: preserves meta.dependsOn on outbound broadcast and fallback cloud relay', async () => {
        let localUpdateHandler = null;
        const sentMessages = [];
        const bridge = {
            windowId: 'linked-ct16',
            onLocalUpdate: (fn) => {
                localUpdateHandler = fn;
            },
            offLocalUpdate: () => {},
            isDocumentLoaded: () => true,
            applyRemoteUpdate: jest.fn(),
            markDocumentBroken: jest.fn()
        };
        const sync = new WindowSync(bridge, 'ct16-depends-on-test');
        const origPostMessage = sync._channel?.postMessage?.bind(sync._channel);
        if (sync._channel) {
            sync._channel.postMessage = (msg) => {
                sentMessages.push(msg);
                origPostMessage?.(msg);
            };
        }
        const prevCloudPlugin = window.cloudPlugin;
        const prevWindowRole = window.windowRole;
        const relaySpy = jest.fn();
        window.cloudPlugin = { relayPeerWindowUpdateToCloud: relaySpy };
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        try {
            expect(localUpdateHandler).toBeTruthy();
            const update = new Uint8Array([7, 8, 9]);
            localUpdateHandler(update, null, [], 'glyph:id-a', {
                burstKey: 'burst-1',
                dependsOn: ['font-core', 'glyph:id-b']
            });
            await Promise.resolve();
            const outbound = sentMessages.find((m) => m.type === 'yjs-update');
            expect(outbound).toBeTruthy();
            expect(outbound.updates[0].dependsOn).toEqual([
                'font-core',
                'glyph:id-b'
            ]);
            expect(outbound.updates[0].burstKey).toBe('burst-1');

            // Fallback path when bridge.relayPeerPacketToCloud is absent must
            // forward packet.dependsOn as the 4th argument to cloudPlugin.
            sync._relayLinkedPacketToCloud(outbound.updates[0], update);
            expect(relaySpy).toHaveBeenCalledWith(update, null, 'glyph:id-a', [
                'font-core',
                'glyph:id-b'
            ]);
        } finally {
            window.cloudPlugin = prevCloudPlugin;
            window.windowRole = prevWindowRole;
            sync.destroy?.();
        }
    });

    it('CT-133: catalog tombstone drops deleted glyphs from linked window model even when glyphOrder still lists them and glyph shards are still non-empty', () => {
        const { PatchSyncEngine } = require('../js/patch-sync-engine');
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-live',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-swap-a',
                    name: 'fuzz.sparse_swap_a',
                    codepoints: [],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 410,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-swap-b',
                    name: 'fuzz.sparse_swap_b',
                    codepoints: [],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 520,
                            shapes: []
                        }
                    ]
                }
            ],
            glyphCatalog: {
                'g-live': { glyphId: 'g-live', name: 'a', codepoints: [97] },
                'g-swap-a': {
                    glyphId: 'g-swap-a',
                    name: 'fuzz.sparse_swap_a',
                    codepoints: []
                },
                'g-swap-b': {
                    glyphId: 'g-swap-b',
                    name: 'fuzz.sparse_swap_b',
                    codepoints: []
                }
            },
            features: { features: [], prefixes: {}, classes: {} }
        };

        const main = new PatchSyncEngine('main-ct133');
        main.initFromJson(JSON.parse(JSON.stringify(fontData)));
        const linked = new PatchSyncEngine('linked-ct133');
        linked.applyDocumentSetState(main.encodeDocumentSet());

        const unloaded = [];
        linked._workerDocumentUnloadCallback = (ids) => unloaded.push(...ids);

        try {
            // Confirm both swap glyphs start modeled and resident on linked.
            expect(
                linked
                    .getDocView()
                    .glyphs.map((g) => g.name)
                    .sort()
            ).toEqual(['a', 'fuzz.sparse_swap_a', 'fuzz.sparse_swap_b']);
            expect(linked.hasResidentGlyphDocument('glyph:g-swap-a')).toBe(
                true
            );
            expect(linked.hasResidentGlyphDocument('glyph:g-swap-b')).toBe(
                true
            );

            // Simulate remote catalog:* tombstones arriving while font-core's
            // glyphOrder still lists fuzz.sparse_swap_a / fuzz.sparse_swap_b
            // and the glyph shards themselves have not yet received their
            // deletion deltas (still non-empty in Y.Doc).
            const relayed = [];
            main.onLocalUpdate((update, message, _entries, docId) => {
                relayed.push({ update, message, docId });
            });
            main.syncCloudOwnedProjection({
                glyphCatalog: {
                    'g-live': {
                        glyphId: 'g-live',
                        name: 'a',
                        codepoints: [97]
                    },
                    'g-swap-a': {
                        glyphId: 'g-swap-a',
                        name: 'fuzz.sparse_swap_a',
                        codepoints: [],
                        deleted: true
                    },
                    'g-swap-b': {
                        glyphId: 'g-swap-b',
                        name: 'fuzz.sparse_swap_b',
                        codepoints: [],
                        deleted: true
                    }
                },
                codepointIndex: { 97: ['g-live'] }
            });
            expect(relayed.length).toBeGreaterThan(0);
            for (const packet of relayed) {
                linked.applyRemoteUpdate(
                    packet.update,
                    undefined,
                    packet.message ? [packet.message] : undefined,
                    packet.docId
                );
            }

            // Linked model must immediately drop both tombstoned glyphs while
            // keeping the live glyph intact.
            expect(linked.getDocView().glyphs.map((g) => g.name)).toEqual([
                'a'
            ]);
            // Tombstoned shards are evicted once no longer modeled.
            expect(linked.hasResidentGlyphDocument('glyph:g-swap-a')).toBe(
                false
            );
            expect(linked.hasResidentGlyphDocument('glyph:g-swap-b')).toBe(
                false
            );
            expect(unloaded).toEqual(
                expect.arrayContaining(['glyph:g-swap-a', 'glyph:g-swap-b'])
            );
        } finally {
            main.destroy();
            linked.destroy();
        }
    });

    it('CT-133b: linked window local undo -> catalog tombstone -> local redo resurrects duplicated glyphs cleanly', () => {
        const { PatchSyncEngine } = require('../js/patch-sync-engine');
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-base',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ],
            glyphCatalog: {
                'g-base': { glyphId: 'g-base', name: 'a', codepoints: [97] }
            },
            features: { features: [], prefixes: {}, classes: {} }
        };

        const main = new PatchSyncEngine('main-ct133b');
        main.initFromJson(JSON.parse(JSON.stringify(fontData)));
        const linked = new PatchSyncEngine('linked-ct133b');
        linked.applyDocumentSetState(main.encodeDocumentSet());

        const mainRelayed = [];
        main.onLocalUpdate((update, message, _entries, docId) => {
            mainRelayed.push({ update, message, docId });
        });

        try {
            // 1. Linked window duplicates/adds a glyph in a local transaction.
            const dupGlyph = {
                id: 'g-dup',
                name: 'fuzz.renamed.001',
                category: 'Base',
                exported: true,
                codepoints: [],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: []
                    }
                ]
            };
            linked.beginTransaction('Duplicate glyphs', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            linked.getDocView().glyphs.push(dupGlyph);
            linked.recordAdd(['glyphs', 'fuzz.renamed.001'], dupGlyph);
            linked.recordChange(
                [],
                'glyphOrder',
                ['a'],
                ['a', 'fuzz.renamed.001']
            );
            linked.endTransaction();
            expect(linked.getDocView().glyphs.map((g) => g.name)).toEqual([
                'a',
                'fuzz.renamed.001'
            ]);

            // 2. Linked window undoes the duplicate locally.
            expect(linked.undo()).not.toBeNull();
            expect(linked.getDocView().glyphs.map((g) => g.name)).toEqual([
                'a'
            ]);

            // 3. Main publishes catalog tombstone for g-dup -> relayed to linked.
            mainRelayed.length = 0;
            main.syncCloudOwnedProjection({
                glyphCatalog: {
                    'g-base': {
                        glyphId: 'g-base',
                        name: 'a',
                        codepoints: [97]
                    },
                    'g-dup': {
                        glyphId: 'g-dup',
                        name: 'fuzz.renamed.001',
                        codepoints: [],
                        deleted: true
                    }
                },
                codepointIndex: { 97: ['g-base'] }
            });
            for (const packet of mainRelayed) {
                linked.applyRemoteUpdate(
                    packet.update,
                    undefined,
                    packet.message ? [packet.message] : undefined,
                    packet.docId
                );
            }
            expect(linked.getDocView().glyphs.map((g) => g.name)).toEqual([
                'a'
            ]);

            // 4. Linked window redoes the duplicate BEFORE main updates catalog
            // back to deleted:false. Linked must immediately resurrect g-dup!
            expect(linked.redo()).not.toBeNull();
            expect(linked.getDocView().glyphs.map((g) => g.name)).toEqual([
                'a',
                'fuzz.renamed.001'
            ]);

            // 5. Main updates catalog to deleted:false -> linked stays intact.
            mainRelayed.length = 0;
            main.syncCloudOwnedProjection({
                glyphCatalog: {
                    'g-base': {
                        glyphId: 'g-base',
                        name: 'a',
                        codepoints: [97]
                    },
                    'g-dup': {
                        glyphId: 'g-dup',
                        name: 'fuzz.renamed.001',
                        codepoints: [],
                        deleted: false
                    }
                },
                codepointIndex: { 97: ['g-base'] }
            });
            for (const packet of mainRelayed) {
                linked.applyRemoteUpdate(
                    packet.update,
                    undefined,
                    packet.message ? [packet.message] : undefined,
                    packet.docId
                );
            }
            expect(linked.getDocView().glyphs.map((g) => g.name)).toEqual([
                'a',
                'fuzz.renamed.001'
            ]);
        } finally {
            main.destroy();
            linked.destroy();
        }
    });

    it('CT-133c: catchUpCloudDocument relays full state (not deltaCatchUp) when resurrecting a previously-empty glyph shard so evicted linked windows load it immediately', async () => {
        const { catchUpCloudDocument } = require('../js/cloud-adapter-support');
        const { PatchSyncEngine } = require('../js/patch-sync-engine');

        const encodeFrame = (type, logId, payload) => {
            const out = new Uint8Array(16 + payload.byteLength);
            const view = new DataView(out.buffer);
            view.setUint32(0, type, false);
            view.setUint32(4, Math.floor(logId / 0x100000000), false);
            view.setUint32(8, logId >>> 0, false);
            view.setUint32(12, payload.byteLength, false);
            out.set(payload, 16);
            return out;
        };
        const encodeTailPayload = (txId, bytes) => {
            const txBytes = new TextEncoder().encode(txId);
            const out = new Uint8Array(
                12 + txBytes.byteLength + bytes.byteLength
            );
            const view = new DataView(out.buffer);
            view.setUint32(0, 0, false);
            view.setUint32(4, 1, false);
            view.setUint32(8, txBytes.byteLength, false);
            out.set(txBytes, 12);
            out.set(bytes, 12 + txBytes.byteLength);
            return out;
        };

        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-live',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-res',
                    name: 'fuzz.l1add',
                    category: 'Base',
                    exported: true,
                    codepoints: [],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 540,
                            shapes: []
                        }
                    ]
                }
            ],
            glyphCatalog: {
                'g-live': { glyphId: 'g-live', name: 'a', codepoints: [97] },
                'g-res': {
                    glyphId: 'g-res',
                    name: 'fuzz.l1add',
                    codepoints: []
                }
            },
            features: { features: [], prefixes: {}, classes: {} }
        };

        const main = new PatchSyncEngine('main-ct133c');
        main.initFromJson(JSON.parse(JSON.stringify(fontData)));
        const linked = new PatchSyncEngine('linked-ct133c');
        linked.applyDocumentSetState(main.encodeDocumentSet());

        // Produce delete + undo-resurrect delta on a peer engine.
        const peer = new PatchSyncEngine('peer-ct133c');
        peer.applyDocumentSetState(main.encodeDocumentSet());
        const glyphDocId = 'glyph:g-res';
        const peerGlyphDoc = peer._docForId(glyphDocId);
        const beforeDeleteSv = Y.encodeStateVector(peerGlyphDoc);
        peer.beginTransaction('Delete fuzz.l1add', null, {
            compileChangeSource: 'test',
            compileEditType: null
        });
        const delIdx = peer
            .getDocView()
            .glyphs.findIndex((g) => g.name === 'fuzz.l1add');
        const removedGlyph = JSON.parse(
            JSON.stringify(peer.getDocView().glyphs[delIdx])
        );
        peer.getDocView().glyphs.splice(delIdx, 1);
        peer.recordRemove(['glyphs', 'fuzz.l1add'], removedGlyph);
        peer.recordChange([], 'glyphOrder', ['a', 'fuzz.l1add'], ['a']);
        peer.endTransaction();
        const deleteDelta = Y.encodeStateAsUpdate(peerGlyphDoc, beforeDeleteSv);

        // Apply delete delta to main so main's shard is resident & empty.
        main.applyDocumentCatchUp(glyphDocId, deleteDelta);
        expect(main.isEmptyGlyphDocument(glyphDocId)).toBe(true);
        // Simulate linked having dropped + evicted the tombstoned shard via CT-133/PM-153.
        const linkedDelIdx = linked
            .getDocView()
            .glyphs.findIndex((g) => g.name === 'fuzz.l1add');
        if (linkedDelIdx >= 0)
            linked.getDocView().glyphs.splice(linkedDelIdx, 1);
        linked._evictGlyphShard('g-res', 'fuzz.l1add');
        expect(linked.hasResidentGlyphDocument(glyphDocId)).toBe(false);
        expect(
            linked.getDocView().glyphs.find((g) => g.name === 'fuzz.l1add')
        ).toBeUndefined();

        // Peer undoes deletion -> produces resurrection delta.
        const beforeResurrectSv = Y.encodeStateVector(peerGlyphDoc);
        expect(peer.undo()).not.toBeNull();
        const resurrectDelta = Y.encodeStateAsUpdate(
            peerGlyphDoc,
            beforeResurrectSv
        );

        const body = new Uint8Array([
            ...encodeFrame(1, 0, new Uint8Array(0)),
            ...encodeFrame(2, 3, encodeTailPayload('tx-res', resurrectDelta)),
            ...encodeFrame(3, 3, new Uint8Array(0))
        ]);
        const prevFetch = global.fetch;
        const prevWindowRole = window.windowRole;
        const prevWindowSync = window.windowSync;
        const relayedCalls = [];
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({
                'content-type': 'application/octet-stream'
            }),
            arrayBuffer: async () => body.buffer.slice(0)
        }));
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false,
            instanceId: 'main-ct133c'
        };
        window.windowSync = {
            hasLinkedPeers: () => true,
            broadcastCloudRelayUpdate: jest.fn((bytes, envelope, docId) => {
                relayedCalls.push({ bytes, envelope, docId });
            })
        };

        try {
            const ok = await catchUpCloudDocument({
                bridge: main,
                token: 'tok',
                roomUrl: 'https://rooms.example.test',
                websiteBaseUrl: 'https://site.example.test',
                assetId: 'asset-ct133c',
                documentId: glyphDocId
            });
            expect(ok).toBe(true);
            expect(relayedCalls).toHaveLength(1);
            // Must NOT be deltaCatchUp: linked evicted the shard and needs full state.
            expect(relayedCalls[0].envelope?.metadata?.deltaCatchUp).not.toBe(
                true
            );
            expect(relayedCalls[0].bytes).toBeInstanceOf(Uint8Array);

            // Applying the relayed full state on evicted linked restores the glyph!
            linked.applyDocumentCatchUp(glyphDocId, relayedCalls[0].bytes, [
                relayedCalls[0].envelope
            ]);
            expect(linked.hasResidentGlyphDocument(glyphDocId)).toBe(true);
            const restored = linked
                .getDocView()
                .glyphs.find((g) => g.name === 'fuzz.l1add');
            expect(restored).toBeDefined();
            expect(restored.layers[0].width).toBe(540);
        } finally {
            global.fetch = prevFetch;
            window.windowRole = prevWindowRole;
            window.windowSync = prevWindowSync;
            main.destroy();
            linked.destroy();
            peer.destroy();
        }
    });
});
