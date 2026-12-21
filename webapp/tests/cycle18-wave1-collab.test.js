const Y = require('../js/rust-yrs');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

function makeJwtWithRole(role) {
    const payload = Buffer.from(JSON.stringify({ role }))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
    return `hdr.${payload}.sig`;
}

describe('Cycle 18 Wave 1 Collab & Memory fixes', () => {
    test('CT-74: viewer -> editor updateDirectToken transitions outboundQueueState to idle and closes open WS for role-upgraded reconnect', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-ct74' });
        const closeCalls = [];
        adapter._ws = {
            readyState: 1, // WebSocket.OPEN
            close: (code, reason) => closeCalls.push({ code, reason })
        };
        adapter.cacheAssetRole('asset-ct74', 'viewer');
        adapter._transitionOutboundQueue({
            kind: 'read-only-kept',
            kept: 1
        });

        adapter.updateDirectToken(makeJwtWithRole('editor'));

        expect(adapter.getCachedAssetRole('asset-ct74')).toBe('editor');
        expect(adapter.outboundQueueState.kind).toBe('idle');
        expect(closeCalls).toHaveLength(1);
        expect(closeCalls[0].reason).toBe('role-upgraded');
        adapter.disconnect();
    });

    test('CT-75: font-core edits while _layoutCoreOutbox is pending are held and flushed in order after publishAdoptedRoomLayout', () => {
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
                    id: 'g-a',
                    name: 'A',
                    codepoints: [65],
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
            features: { features: [], prefixes: {}, classes: {} }
        };
        const engine = new PatchSyncEngine('win-ct75');
        engine.initFromJson(fontData);

        const emittedCore = [];
        engine.onLocalUpdate((update, collabMessage, _meta, documentId) => {
            if (documentId === 'font-core') {
                emittedCore.push({
                    byteLength: update.byteLength,
                    label: collabMessage?.label ?? null
                });
            }
        });

        expect(
            engine.adoptRoomLayout({
                version: 2,
                catalogBuckets: 1,
                kerningBuckets: 1
            })
        ).toBe(true);
        expect(emittedCore).toHaveLength(0);

        // Make a font-core edit (upm) while layout adoption has not published yet.
        engine.beginTransaction('Edit UPM', 'font', {
            compileChangeSource: 'font-info',
            compileEditType: null
        });
        engine.recordChange('set', ['upm'], 1000, 1200);
        engine.endTransaction();

        // Must NOT emit ahead of the room-layout update!
        expect(emittedCore).toHaveLength(0);
        expect(engine.hasUnsentLocalUpdates('font-core')).toBe(true);

        // Publishing the adopted room layout emits room-layout FIRST, then deferred core edit.
        expect(engine.publishAdoptedRoomLayout()).toBe(true);
        expect(emittedCore).toHaveLength(2);
        expect(emittedCore[0].label).toBe('Room layout');
        expect(emittedCore[1].label).toBe('Edit UPM');
        engine.destroy();
    });

    test('CT-76: keepUnsentEditsAfterWriteAccessLost bails if write access was restored while awaiting in-flight enqueue', async () => {
        let resolveEnqueue;
        const enqueuePromise = new Promise((resolve) => {
            resolveEnqueue = resolve;
        });
        const onWriteAccessLost = jest.fn();
        const session = new CloudLiveSession({
            assetId: 'asset-ct76',
            websiteBaseUrl: 'https://counterpunch.space',
            bridge: {
                listLiveGlyphDocumentIds: () => [],
                onLocalUpdate: () => () => {}
            },
            onWriteAccessLost
        });
        session._httpEnqueueInFlight.add(enqueuePromise);

        const losingPromise = session.keepUnsentEditsAfterWriteAccessLost();
        // Simulate write access returning before the in-flight enqueue finishes.
        session._sessionLifecycle = { kind: 'active', writeAccess: 'writable' };
        resolveEnqueue();
        await losingPromise;

        expect(onWriteAccessLost).not.toHaveBeenCalled();
        expect(session._sessionLifecycle).toEqual({
            kind: 'active',
            writeAccess: 'writable'
        });
    });

    test('PM-137: RustYrsDoc destroy() and clientID reassignment clear doc.share', () => {
        const doc = new Y.Doc();
        doc.getMap('font');
        expect(doc.share.size).toBeGreaterThan(0);

        doc.clientID = doc.clientID + 1;
        expect(doc.share.size).toBe(0);

        doc.getMap('font');
        expect(doc.share.size).toBeGreaterThan(0);
        doc.destroy();
        expect(doc.share.size).toBe(0);
    });
});
