// Main holds an edit of a linked window otherwise than that window wrote it:
// it tells its other windows, which take main’s entries once they have the edit.

const { WindowSync } = require('../js/window-sync');

const CORRECTION = {
    windowId: 'linked',
    historyItemId: 'linked:item-1',
    timestamp: 5,
    replaced: ['set glyphs.A:exported'],
    entries: []
};

describe('history entries corrected across windows', () => {
    const previousRole = window.windowRole;
    let sync;

    function open(windowId, extra = {}) {
        sync = new WindowSync(
            {
                windowId,
                onLocalUpdate: () => {},
                getChangeLog: () => [],
                getCollaborationLog: () => [],
                listLiveGlyphDocumentIds: () => [],
                ...extra
            },
            'history-correction'
        );
        return sync;
    }
    const receive = (correction = CORRECTION) =>
        sync._handleMessage({
            type: 'history-corrected',
            correction,
            windowId: 'main',
            sessionId: 'test'
        });

    beforeEach(() => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        window.__collabTrace = { enabled: true, entries: [] };
    });
    afterEach(() => {
        sync.destroy();
        window.windowRole = previousRole;
        delete window.__collabTrace;
    });
    const traced = () => window.__collabTrace.entries.map(({ kind }) => kind);

    test('main sends one after the packets queued before it', () => {
        let announce;
        const unsubscribe = jest.fn();
        open('main', {
            onHistoryCorrected: (listener) => {
                announce = listener;
                return unsubscribe;
            }
        });
        const sent = [];
        sync._send = (message) => {
            sent.push(message);
            return true;
        };
        sync._queueOutboundBroadcast(new Uint8Array([1]), null, 'glyph:a');
        announce(CORRECTION);
        expect(sent.map(({ type }) => type)).toEqual([
            'yjs-update',
            'history-corrected'
        ]);
        expect(sent[1].correction).toEqual(CORRECTION);
        expect(traced()).toContain('history-correction-sent');
        sync.destroy();
        expect(unsubscribe).toHaveBeenCalled();
    });

    test('it applies after the packets that arrived before it', () => {
        const order = [];
        open('linked', {
            correctHistoryEntries: () => {
                order.push('correction');
                return true;
            }
        });
        sync._applyInboundYjsMessages = () => order.push('packets');
        sync._queueYjsUpdate({
            type: 'yjs-update',
            updates: [{ update: new Uint8Array([1]), documentId: 'glyph:a' }],
            windowId: 'other',
            sessionId: 'test'
        });
        receive();
        expect(order).toEqual([]);
        sync._flushPendingYjsUpdates();
        expect(order).toEqual(['packets', 'correction']);
        expect(traced()).toContain('history-corrected');
        sync._flushPendingYjsUpdates();
        expect(order).toHaveLength(2);
    });

    test('one whose edit isn’t here yet is tried again, the last twenty', () => {
        let known = false;
        const correctHistoryEntries = jest.fn(() => known);
        open('linked', { correctHistoryEntries });
        for (let timestamp = 0; timestamp < 25; timestamp += 1)
            receive({ ...CORRECTION, timestamp });
        known = true;
        correctHistoryEntries.mockClear();
        receive({ ...CORRECTION, timestamp: 25 });
        expect(
            correctHistoryEntries.mock.calls.map(([{ timestamp }]) => timestamp)
        ).toEqual(Array.from({ length: 21 }, (_, index) => index + 5));
        receive({ ...CORRECTION, timestamp: 26 });
        expect(correctHistoryEntries).toHaveBeenCalledTimes(22);
    });
});
