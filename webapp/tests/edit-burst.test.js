const { collaborationMessageKey } = require('../js/collaboration-message');
const { webcrypto } = require('crypto');
const { TextDecoder, TextEncoder } = require('util');
Object.defineProperty(global, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true
});
global.TextDecoder = TextDecoder;
global.TextEncoder = TextEncoder;

const Y = require('yjs');
const { EditBurstTracker, CloudSendHold } = require('../js/edit-burst');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    applyCloudOwnedData
} = require('../js/filesystem-plugins/cloud-glyph-catalog');
const {
    glyphDocumentId
} = require('../js/filesystem-plugins/cloud-document-set');

function fakeClock() {
    let now = 0;
    const timers = new Map();
    let nextHandle = 1;
    return {
        clock: {
            now: () => now,
            setTimer: (callback, ms) => {
                const handle = nextHandle++;
                timers.set(handle, { callback, at: now + ms });
                return handle;
            },
            clearTimer: (handle) => timers.delete(handle)
        },
        advance(ms) {
            const target = now + ms;
            for (;;) {
                const due = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= target)
                    .sort((left, right) => left[1].at - right[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].at;
                due[1].callback();
            }
            now = target;
        }
    };
}

describe('EditBurstTracker', () => {
    function makeTracker(overrides = {}) {
        const time = fakeClock();
        const events = [];
        let historyCounter = 0;
        const tracker = new EditBurstTracker({
            idleMs: 1000,
            maxMs: 5000,
            clock: time.clock,
            createHistoryItemId: () => `history-${++historyCounter}`,
            dispatch: (detail) => events.push(detail),
            ...overrides
        });
        return { tracker, time, events };
    }

    it('keeps one burst and one history item while ticks keep coming', () => {
        const { tracker, time, events } = makeTracker();
        const first = tracker.tick('kerning:A:V');
        time.advance(400);
        const second = tracker.tick('kerning:A:V');
        time.advance(400);
        const third = tracker.tick('kerning:A:V');

        expect(second.id).toBe(first.id);
        expect(third.historyItemId).toBe(first.historyItemId);
        expect(third.ticks).toBe(3);
        expect(events.map((event) => event.phase)).toEqual([
            'tick',
            'tick',
            'tick'
        ]);
    });

    it('finalizes after the idle delay, then opens a new history item', async () => {
        const { tracker, time, events } = makeTracker();
        const first = tracker.tick('k');
        time.advance(1000);
        await Promise.resolve();
        await Promise.resolve();

        expect(events.map((event) => event.phase)).toEqual([
            'tick',
            'finalized'
        ]);
        const next = tracker.tick('k');
        expect(next.id).not.toBe(first.id);
        expect(next.historyItemId).not.toBe(first.historyItemId);
    });

    it('keeps the history item a relayed burst names', () => {
        const { tracker } = makeTracker();
        expect(
            tracker.tick('relayed', {
                shareHistory: false,
                historyItemId: 'history-of-sender'
            }).historyItemId
        ).toBe('history-of-sender');
    });

    it('does not share a history item when asked not to', () => {
        const { tracker } = makeTracker();
        expect(
            tracker.tick('undo', { shareHistory: false }).historyItemId
        ).toBe(null);
    });

    it('closes a burst that outlives the maximum length', () => {
        const { tracker, time } = makeTracker();
        const first = tracker.tick('k');
        for (let i = 0; i < 8; i += 1) {
            time.advance(900);
            tracker.tick('k');
        }
        const latest = tracker.get('k');
        expect(latest.id).not.toBe(first.id);
    });

    it('runs finalize handlers before announcing finalized', async () => {
        const { tracker, events } = makeTracker();
        const order = [];
        tracker.onFinalize(() => {
            order.push('handler');
            return Promise.resolve().then(() => order.push('handler-done'));
        });
        tracker.tick('k');
        await tracker.finalize('k');
        order.push(events[events.length - 1].phase);
        expect(order).toEqual(['handler', 'handler-done', 'finalized']);
    });
});

describe('CloudSendHold', () => {
    function makeHold() {
        const time = fakeClock();
        const flushed = [];
        const hold = new CloudSendHold({
            minGapMs: 200,
            trailingMs: 250,
            clock: time.clock,
            flush: (packets) => flushed.push(packets)
        });
        return { hold, time, flushed };
    }
    const packet = (name, burstKey = null) => ({
        kind: 'local',
        burstKey,
        documentId: 'font-core',
        update: new Uint8Array([name.charCodeAt(0)]),
        envelope: null,
        entries: []
    });

    it('lets an isolated edit through at once', () => {
        const { hold, flushed } = makeHold();
        expect(hold.submit(packet('a'), 1)).toBe('passthrough');
        expect(flushed).toHaveLength(0);
    });

    it('keeps the packets of one commit together', () => {
        const { hold } = makeHold();
        expect(hold.submit(packet('a'), 1)).toBe('passthrough');
        expect(hold.submit(packet('b'), 1)).toBe('passthrough');
    });

    it('merges commits that follow each other faster than the minimum gap', () => {
        const { hold, time, flushed } = makeHold();
        expect(hold.submit(packet('a'), 1)).toBe('passthrough');
        time.advance(50);
        expect(hold.submit(packet('b'), 2)).toBe('held');
        time.advance(50);
        expect(hold.submit(packet('c'), 3)).toBe('held');
        expect(flushed).toHaveLength(0);

        time.advance(250);
        expect(flushed).toHaveLength(1);
        expect(flushed[0].map((held) => held.update[0])).toEqual([98, 99]);
    });

    it('sends a commit after the gap has passed without holding it', () => {
        const { hold, time } = makeHold();
        hold.submit(packet('a'), 1);
        time.advance(300);
        expect(hold.submit(packet('b'), 2)).toBe('passthrough');
    });

    it('holds a burst until it is flushed', () => {
        const { hold, time, flushed } = makeHold();
        expect(hold.submit(packet('a', 'k'), 1)).toBe('held');
        time.advance(60_000);
        expect(hold.submit(packet('b', 'k'), 2)).toBe('held');
        expect(flushed).toHaveLength(0);

        hold.flushBurst('k');
        expect(flushed).toHaveLength(1);
        expect(flushed[0]).toHaveLength(2);
    });

    it('sends an unrelated edit behind the held burst, in order', () => {
        const { hold, flushed } = makeHold();
        hold.submit(packet('a', 'k'), 1);
        expect(hold.submit(packet('b'), 2)).toBe('held');
        expect(flushed).toHaveLength(1);
        expect(flushed[0].map((held) => held.update[0])).toEqual([97, 98]);
    });

    it('keeps rate limited packets with a burst that starts behind them', () => {
        const { hold, time, flushed } = makeHold();
        hold.submit(packet('a'), 1);
        time.advance(50);
        expect(hold.submit(packet('b'), 2)).toBe('held');
        expect(hold.submit(packet('c', 'k'), 3)).toBe('held');
        time.advance(500);
        // The trailing send waits for the burst, so it all goes out once.
        expect(flushed).toHaveLength(0);
        hold.flushBurst('k');
        expect(flushed).toHaveLength(1);
        expect(flushed[0].map((held) => held.update[0])).toEqual([98, 99]);
    });

    it('announces each packet it keeps, but not one flushed in the same call', () => {
        const time = fakeClock();
        const flushed = [];
        const announced = [];
        const hold = new CloudSendHold({
            minGapMs: 200,
            trailingMs: 250,
            clock: time.clock,
            flush: (packets) => flushed.push(packets),
            onHeld: (held) => announced.push(held.update[0])
        });
        hold.submit(packet('a', 'k'), 1);
        hold.submit(packet('b', 'k'), 2);
        // Closes the burst's run: it goes out with the burst at once.
        expect(hold.submit(packet('c'), 3)).toBe('held');
        expect(flushed).toHaveLength(1);
        expect(announced).toEqual(['a'.charCodeAt(0), 'b'.charCodeAt(0)]);
        // Rate limited: kept until the trailing send, and announced.
        time.advance(10);
        expect(hold.submit(packet('d'), 4)).toBe('held');
        expect(announced.at(-1)).toBe('d'.charCodeAt(0));
    });

    it('does not count an empty flush as a send', () => {
        const { hold, time } = makeHold();
        time.advance(1000);
        hold.flushAll();
        expect(hold.submit(packet('a'), 1)).toBe('passthrough');
    });

    it('ignores a flush for a burst it does not hold', () => {
        const { hold, flushed } = makeHold();
        hold.flushBurst('other');
        expect(flushed).toHaveLength(0);
    });
});

function makeFont() {
    return {
        upm: 1000,
        names: { familyName: 'Burst' },
        masters: [
            {
                name: 'Regular',
                id: 'master-regular',
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        glyphs: [
            {
                name: 'A',
                id: 'id-a',
                production_name: 'A',
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        name: 'Regular',
                        width: 500,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [
                            {
                                type: 'path',
                                nodes: [
                                    {
                                        x: 10,
                                        y: 20,
                                        nodetype: 'Line',
                                        smooth: false
                                    }
                                ],
                                closed: false
                            }
                        ]
                    }
                ]
            }
        ]
    };
}

describe('PatchSyncEngine edit bursts', () => {
    let originalCloudPlugin;
    let originalFontManager;
    let bridge;
    let persisted;
    let cloudPackets;
    let localPackets;

    beforeEach(() => {
        originalCloudPlugin = window.cloudPlugin;
        originalFontManager = window.fontManager;
        persisted = [];
        cloudPackets = [];
        localPackets = [];
        window.fontManager = {
            currentFont: { isCloudBacked: () => true }
        };
        window.cloudPlugin = {
            persistOutgoingCloudUpdate: jest.fn(
                async (update, message, documentId) => {
                    persisted.push({ update, message, documentId });
                    return true;
                }
            ),
            relayPeerWindowUpdateToCloud: jest.fn(),
            // The device outbox, keyed by row id: staged held bursts land
            // here too, and the merged row replaces them.
            outbox: new Map(),
            stageHeldCloudUpdate: jest.fn(
                async (update, message, documentId, replaceId) => {
                    const outbox = window.cloudPlugin.outbox;
                    outbox.set(collaborationMessageKey(message), {
                        update,
                        message,
                        documentId,
                        staged: true
                    });
                    if (replaceId) outbox.delete(replaceId);
                    return true;
                }
            ),
            dropStagedCloudUpdate: jest.fn(async (_documentId, id) => {
                window.cloudPlugin.outbox.delete(id);
            })
        };
        const persist = window.cloudPlugin.persistOutgoingCloudUpdate;
        window.cloudPlugin.persistOutgoingCloudUpdate = jest.fn(
            async (update, message, documentId, dependsOn) => {
                if (message) {
                    window.cloudPlugin.outbox.set(
                        collaborationMessageKey(message),
                        { update, message, documentId, staged: false }
                    );
                }
                return persist(update, message, documentId, dependsOn);
            }
        );
        const fontJson = makeFont();
        applyCloudOwnedData(fontJson);
        bridge = new PatchSyncEngine('burst-test');
        bridge.initFromJson(fontJson);
        bridge.onLocalUpdate(
            (update, message, _entries, documentId) => {
                cloudPackets.push({ update, message, documentId });
            },
            { cloud: true }
        );
        bridge.onLocalUpdate((update, message, _entries, documentId, meta) => {
            localPackets.push({ update, message, documentId, meta });
        });
    });

    afterEach(() => {
        bridge.destroy();
        window.cloudPlugin = originalCloudPlugin;
        window.fontManager = originalFontManager;
    });

    function nudge(value, previous) {
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'x',
            previous,
            value
        );
    }

    async function settle() {
        await bridge.waitForPendingCloudCommits();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await bridge.waitForPendingCloudCommits();
    }

    it('shows every tick to local listeners and sends the room one merged packet', async () => {
        // The first commit is an isolated edit and goes straight out.
        nudge(11, 10);
        await settle();
        const sentBeforeBurst = persisted.length;
        expect(sentBeforeBurst).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 250));

        const localBefore = localPackets.length;
        for (let value = 12; value <= 16; value += 1) {
            bridge.runInEditBurst('nudge', () => nudge(value, value - 1));
        }
        await settle();

        const glyphDoc = glyphDocumentId('id-a');
        const localGlyphTicks = localPackets
            .slice(localBefore)
            .filter((packet) => packet.documentId === glyphDoc);
        expect(localGlyphTicks).toHaveLength(5);
        expect(localGlyphTicks.every((p) => p.meta.burstKey === 'nudge')).toBe(
            true
        );
        // Nothing reached the room while the burst was open.
        expect(persisted).toHaveLength(sentBeforeBurst);
        expect(bridge.hasHeldCloudSends).toBe(true);

        await bridge.flushPendingCloudSends();
        await settle();

        const glyphRows = persisted
            .slice(sentBeforeBurst)
            .filter((row) => row.documentId === glyphDoc);
        expect(glyphRows).toHaveLength(1);
        // The room gets the burst as one change, from the value before the
        // first tick to the value after the last, under the first label.
        const burstChanges = glyphRows[0].message.changes;
        expect(burstChanges).toHaveLength(1);
        expect(burstChanges[0].replayOldValue).toBe(11);
        expect(burstChanges[0].replayNewValue).toBe(16);
        expect(glyphRows[0].message.summary).not.toMatch(/\d+ changes/);
        expect(bridge.hasHeldCloudSends).toBe(false);
        const cloudGlyph = cloudPackets.filter(
            (packet) => packet.documentId === glyphDoc
        );
        expect(cloudGlyph[cloudGlyph.length - 1].update).toBe(
            glyphRows[0].update
        );
    });

    function nodeX(engine) {
        const glyph = engine
            .getFontJsonSnapshot()
            .glyphs.find((candidate) => candidate.name === 'A');
        return glyph.layers.find((drawing) => drawing.id === 'layer-1')
            .shapes[0].nodes[0].x;
    }

    async function heldBurst(key, last) {
        nudge(11, 10);
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 250));
        const before = bridge.encodeDocumentSet();
        for (let value = 12; value <= last; value += 1) {
            bridge.runInEditBurst(key, () => nudge(value, value - 1));
        }
        await settle();
        return before;
    }

    function stagedRows(documentId) {
        return [...window.cloudPlugin.outbox.values()].filter(
            (row) => row.staged && row.documentId === documentId
        );
    }

    it('keeps a held burst in the device outbox, and the merged row replaces it', async () => {
        const glyphDoc = glyphDocumentId('id-a');
        const sentBefore = persisted.length + 1;
        await heldBurst('nudge', 16);
        // Nothing went to the room, but the burst is on the device, in one
        // row that holds every tick.
        expect(
            persisted.filter((row) => row.documentId === glyphDoc)
        ).toHaveLength(1);
        const staged = stagedRows(glyphDoc);
        expect(staged).toHaveLength(1);
        expect(staged[0].message.changes[0].replayOldValue).toBe(11);
        expect(staged[0].message.changes.at(-1).replayNewValue).toBe(16);

        await bridge.flushPendingCloudSends();
        await settle();
        // The merged row is written and the staged copy is gone.
        expect(stagedRows(glyphDoc)).toHaveLength(0);
        const burstRows = persisted
            .slice(sentBefore - 1)
            .filter((row) => row.documentId === glyphDoc);
        expect(burstRows.at(-1).message.changes[0].replayNewValue).toBe(16);
    });

    it('closing the tab mid-burst leaves the whole burst on the device', async () => {
        const glyphDoc = glyphDocumentId('id-a');
        const before = await heldBurst('drag', 20);
        // The tab closes before the burst ends: nothing was flushed.
        const [row] = stagedRows(glyphDoc);
        expect(row).toBeTruthy();
        // The next open sends that row. A peer with the glyph as it was
        // before the burst ends at the last tick from the row alone.
        const peer = new PatchSyncEngine('burst-peer');
        peer.initFromJson({});
        peer.applyDocumentSetState(before);
        expect(nodeX(peer)).toBe(11);
        peer.applyDocumentCatchUp(glyphDoc, row.update);
        expect(nodeX(peer)).toBe(20);
        peer.destroy();
    });

    it('merges a burst into the state the last tick left', async () => {
        const glyphDoc = glyphDocumentId('id-a');
        nudge(11, 10);
        await settle();
        const baseline = persisted.length;
        await new Promise((resolve) => setTimeout(resolve, 250));

        // A peer that has everything up to the first edit.
        const peer = new Y.Doc({ gc: true });
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(bridge._docForId(glyphDoc)));

        for (let value = 12; value <= 20; value += 1) {
            bridge.runInEditBurst('nudge', () => nudge(value, value - 1));
        }
        await bridge.flushPendingCloudSends();
        await settle();
        const merged = persisted
            .slice(baseline)
            .filter((row) => row.documentId === glyphDoc);
        expect(merged).toHaveLength(1);
        Y.applyUpdate(peer, merged[0].update);

        // The peer holds every operation the sender made, in one packet.
        const senderDoc = bridge._docForId(glyphDoc);
        expect(Array.from(Y.encodeStateVector(peer))).toEqual(
            Array.from(Y.encodeStateVector(senderDoc))
        );
        expect(Y.encodeStateAsUpdate(peer).length).toBe(
            Y.encodeStateAsUpdate(senderDoc).length
        );
    });

    it('gives the whole burst one history item', async () => {
        nudge(11, 10);
        await settle();
        for (let value = 12; value <= 15; value += 1) {
            bridge.runInEditBurst('nudge', () => nudge(value, value - 1));
        }
        await bridge.flushPendingCloudSends();
        const entries = bridge
            .getChangeLog()
            .filter((entry) => entry.path.includes('nodes'));
        const burstEntries = entries.slice(1);
        expect(new Set(burstEntries.map((e) => e.historyItemId)).size).toBe(1);
        expect(burstEntries[0].historyItemId).not.toBe(
            entries[0].historyItemId
        );
    });

    it('keeps the commit history of a burst opened without sharing it', async () => {
        nudge(11, 10);
        for (let value = 12; value <= 14; value += 1) {
            bridge.runInEditBurst('undo', () => nudge(value, value - 1), {
                shareHistory: false
            });
        }
        const entries = bridge
            .getChangeLog()
            .filter((entry) => entry.path.includes('nodes'));
        expect(new Set(entries.map((e) => e.historyItemId)).size).toBe(
            entries.length
        );
        await bridge.flushPendingCloudSends();
    });

    it('sends a commit that follows right after another one only once the gap has passed', async () => {
        nudge(11, 10);
        nudge(12, 11);
        nudge(13, 12);
        await settle();
        const glyphDoc = glyphDocumentId('id-a');
        // The first goes straight out; the others wait for the trailing send.
        expect(
            persisted.filter((row) => row.documentId === glyphDoc)
        ).toHaveLength(1);
        expect(bridge.hasHeldCloudSends).toBe(true);
        await bridge.flushPendingCloudSends();
        await settle();
        expect(
            persisted.filter((row) => row.documentId === glyphDoc)
        ).toHaveLength(2);
    });

    it('relays a linked window burst to the room merged', async () => {
        const plugin = window.cloudPlugin;
        const source = new Y.Doc();
        const update = (value) => {
            const before = Y.encodeStateVector(source);
            source.getMap('m').set('k', value);
            return Y.encodeStateAsUpdate(source, before);
        };
        const message = {
            transactionId: 'tx',
            changes: [],
            metadata: { historyItemId: 'history-linked' }
        };
        // Spend the isolated-edit allowance first.
        bridge.relayPeerPacketToCloud(update(0), message, 'font-core', null);
        expect(plugin.relayPeerWindowUpdateToCloud).toHaveBeenCalledTimes(1);

        await new Promise((resolve) => setTimeout(resolve, 250));
        bridge.relayPeerPacketToCloud(update(1), message, 'font-core', 'k');
        bridge.relayPeerPacketToCloud(update(2), message, 'font-core', 'k');
        expect(plugin.relayPeerWindowUpdateToCloud).toHaveBeenCalledTimes(1);

        await bridge.flushPendingCloudSends();
        expect(plugin.relayPeerWindowUpdateToCloud).toHaveBeenCalledTimes(2);
    });

    function linkedTick(source, value) {
        const before = Y.encodeStateVector(source);
        source.getMap('glyph').set('k', value);
        return Y.encodeStateAsUpdate(source, before);
    }

    function linkedMessage(sequence) {
        return {
            windowId: 'linked',
            transactionId: `tx-linked-${sequence}`,
            timestamp: sequence,
            localSequence: sequence,
            changes: [],
            metadata: {
                historyAction: 'change',
                historyItemId: 'history-linked'
            }
        };
    }

    /** What reached the room for `documentId`, in order: relays and own packets. */
    function roomOrder(documentId) {
        const order = [];
        window.cloudPlugin.relayPeerWindowUpdateToCloud = jest.fn(
            (_update, _message, relayDocumentId) => {
                if (relayDocumentId === documentId) order.push('relay');
            }
        );
        bridge.onLocalUpdate(
            (_update, _message, _entries, packetDocumentId) => {
                if (packetDocumentId === documentId) order.push('own');
            },
            { cloud: true }
        );
        return order;
    }

    it('sends an own edit made on top of a held linked-window burst after it', async () => {
        const glyphDoc = glyphDocumentId('id-a');
        nudge(11, 10);
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 250));
        const order = roomOrder(glyphDoc);
        const source = new Y.Doc();
        bridge.relayPeerPacketToCloud(
            linkedTick(source, 1),
            linkedMessage(1),
            glyphDoc,
            'drag'
        );
        bridge.relayPeerPacketToCloud(
            linkedTick(source, 2),
            linkedMessage(2),
            glyphDoc,
            'drag'
        );
        const persistedBefore = persisted.length;
        // An edit here while the linked burst is held flushes it.
        nudge(12, 11);
        await settle();
        expect(order).toEqual(['relay', 'own']);
        // The own row was written once the relay had taken its place.
        const relayCall =
            window.cloudPlugin.relayPeerWindowUpdateToCloud.mock
                .invocationCallOrder[0];
        const ownRows = window.cloudPlugin.persistOutgoingCloudUpdate.mock;
        const ownGlyphRow = ownRows.calls.findIndex(
            (call, index) => index >= persistedBefore && call[2] === glyphDoc
        );
        expect(ownGlyphRow).toBeGreaterThanOrEqual(0);
        expect(ownRows.invocationCallOrder[ownGlyphRow]).toBeGreaterThan(
            relayCall
        );
        expect(bridge.hasCloudPersistInFlight).toBe(false);
    });

    it('keeps one document’s relayed and own held runs in arrival order', async () => {
        const glyphDoc = glyphDocumentId('id-a');
        nudge(11, 10);
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 250));
        const order = roomOrder(glyphDoc);
        const source = new Y.Doc();
        bridge.relayPeerPacketToCloud(
            linkedTick(source, 1),
            linkedMessage(1),
            glyphDoc,
            'drag'
        );
        bridge.runInEditBurst('nudge', () => nudge(12, 11));
        bridge.relayPeerPacketToCloud(
            linkedTick(source, 2),
            linkedMessage(2),
            glyphDoc,
            'drag'
        );
        // Each run is staged in the device outbox on its own.
        await settle();
        expect(stagedRows(glyphDoc)).toHaveLength(3);
        await bridge.flushPendingCloudSends();
        await settle();
        expect(order).toEqual(['relay', 'own', 'relay']);
        expect(
            window.cloudPlugin.relayPeerWindowUpdateToCloud
        ).toHaveBeenCalledTimes(2);
    });

    it('relays at once for a font that is not in the cloud', () => {
        window.fontManager.currentFont.isCloudBacked = () => false;
        const message = {
            transactionId: 'tx',
            changes: [],
            metadata: { historyItemId: 'history-linked' }
        };
        bridge.relayPeerPacketToCloud(
            new Uint8Array([1]),
            message,
            'font-core',
            'k'
        );
        expect(
            window.cloudPlugin.relayPeerWindowUpdateToCloud
        ).toHaveBeenCalledTimes(1);
        expect(bridge.hasHeldCloudSends).toBe(false);
    });

    it('leaves work a tick awaits out of the burst', async () => {
        nudge(11, 10);
        await bridge.runInEditBurst('nudge', async () => {
            nudge(12, 11);
            await Promise.resolve();
            // An edit made while the tick waits is not part of the burst.
            nudge(13, 12);
        });
        const entries = bridge
            .getChangeLog()
            .filter((entry) => entry.path.includes('nodes'));
        const burstItem = entries[1].historyItemId;
        expect(entries[2].historyItemId).not.toBe(burstItem);
        await bridge.flushPendingCloudSends();
    });

    it('starts a new history item for a tick after undo', async () => {
        bridge.runInEditBurst('nudge', () => nudge(11, 10));
        bridge.runInEditBurst('nudge', () => nudge(12, 11));
        const firstItem = bridge
            .getChangeLog()
            .filter((entry) => entry.path.includes('nodes'))[0].historyItemId;
        bridge.undo('A', 'layer-1');
        bridge.runInEditBurst('nudge', () => nudge(11, 10));
        const changes = bridge
            .getChangeLog()
            .filter(
                (entry) =>
                    entry.path.includes('nodes') &&
                    entry.historyAction === 'change'
            );
        expect(changes[changes.length - 1].historyItemId).not.toBe(firstItem);
        await bridge.flushPendingCloudSends();
    });

    it('still sends a burst whose bridge is replaced before the outbox write ends', async () => {
        nudge(11, 10);
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 250));
        // Glyph row and core revision row each wait for their write.
        const pendingWrites = [];
        window.cloudPlugin.persistOutgoingCloudUpdate = jest.fn(
            () =>
                new Promise((resolve) => {
                    pendingWrites.push(() => resolve(true));
                })
        );
        const before = cloudPackets.length;
        bridge.runInEditBurst('nudge', () => nudge(12, 11));
        const flushed = bridge.flushPendingCloudSends();
        bridge.destroy();
        // Each write starts once the persist chain gets to it.
        for (let round = 0; round < 10; round += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            pendingWrites.splice(0).forEach((release) => release());
        }
        await flushed;
        expect(cloudPackets.length).toBeGreaterThan(before);
        // afterEach destroys it again; a fresh one keeps that harmless.
        bridge = new PatchSyncEngine('burst-test-after');
    });

    it('CT-24: preserves and deduplicates dependsOn across held cloud packets', async () => {
        const receivedDependsOn = [];
        window.cloudPlugin.persistOutgoingCloudUpdate = jest.fn(
            async (_update, _message, _documentId, dependsOn) => {
                receivedDependsOn.push(dependsOn);
                return true;
            }
        );
        const docId = 'glyph:id-a';
        const makeMsg = (seq) => ({
            schemaVersion: 1,
            transactionId: `tx-${seq}`,
            localSequence: seq,
            roomSequence: null,
            baseRevision: null,
            changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }],
            metadata: {
                editType: 'outline',
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [],
                historyItemId: `h-${seq}`,
                historyAction: 'change',
                undoScope: 'layer'
            },
            source: 'test',
            label: 'Nudge',
            summary: 'Nudge',
            windowId: 'burst-test',
            timestamp: 1000 + seq
        });
        const Y = require('yjs');
        const ydoc = new Y.Doc();
        ydoc.getMap('m').set('k', 1);
        const update = Y.encodeStateAsUpdate(ydoc);
        // Submit two packets with overlapping dependsOn into _flushHeldCloudPackets.
        bridge._flushHeldCloudPackets([
            {
                kind: 'local',
                documentId: docId,
                update,
                envelope: makeMsg(1),
                entries: [],
                dependsOn: ['dep-a', 'dep-b']
            },
            {
                kind: 'local',
                documentId: docId,
                update,
                envelope: makeMsg(2),
                entries: [],
                dependsOn: ['dep-b', 'dep-c']
            }
        ]);
        await bridge.flushPendingCloudSends();
        expect(receivedDependsOn).toContainEqual(['dep-a', 'dep-b', 'dep-c']);
    });

    it('CT-28: _stageHeldCloudPacket merges and retains dependsOn across staged packets in a run', async () => {
        const stagedDeps = [];
        window.cloudPlugin.stageHeldCloudUpdate = jest.fn(
            async (_u, _e, _d, _r, deps) => {
                stagedDeps.push(deps);
                return true;
            }
        );
        const docId = 'glyph:id-a';
        const makeMsg = (seq) => ({
            schemaVersion: 1,
            transactionId: `tx-stage-${seq}`,
            localSequence: seq,
            roomSequence: null,
            baseRevision: null,
            changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }],
            metadata: {
                editType: 'outline',
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [],
                historyItemId: `h-stage-${seq}`,
                historyAction: 'change',
                undoScope: 'layer'
            },
            source: 'test',
            label: 'Nudge',
            summary: 'Nudge',
            windowId: 'burst-test',
            timestamp: 2000 + seq
        });
        const ydoc = new Y.Doc();
        ydoc.getMap('m').set('k', 1);
        const update = Y.encodeStateAsUpdate(ydoc);

        bridge._stageHeldCloudPacket({
            kind: 'local',
            documentId: docId,
            update,
            envelope: makeMsg(1),
            entries: [],
            dependsOn: ['dep-1']
        });
        bridge._stageHeldCloudPacket({
            kind: 'local',
            documentId: docId,
            update,
            envelope: makeMsg(2),
            entries: [],
            dependsOn: ['dep-1', 'dep-2']
        });
        const entry = [...bridge._stagedHeld.values()][0];
        await entry.written;
        expect(entry.dependsOn).toEqual(['dep-1', 'dep-2']);
        expect(stagedDeps).toEqual([['dep-1'], ['dep-1', 'dep-2']]);
    });
});
