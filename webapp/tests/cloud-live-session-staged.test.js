// A held burst's outbox row is written without sending anything, and the
// burst's earlier row is replaced.

const { CloudLiveSession } = require('../js/cloud-live-session');

function session() {
    const live = new CloudLiveSession({
        assetId: 'asset-1',
        websiteBaseUrl: 'https://editor.example',
        token: 'token',
        roomUrl: 'wss://rooms.example/room/asset-1',
        bridge: {},
        bootstrapMode: 'skip'
    });
    const rows = new Map();
    live._wal = {
        isLoaded: true,
        recordsFor: () => [...rows.values()],
        append: jest.fn(async (record, supersedes) => {
            rows.set(record.clientTransactionId, record);
            if (supersedes) rows.delete(supersedes);
        }),
        acknowledgeMany: jest.fn(async (_asset, _doc, ids) => {
            for (const id of ids) rows.delete(id);
        }),
        holdStaged: jest.fn(),
        releaseStaged: jest.fn(),
        isHeldStaged: jest.fn(() => false),
        health: 'ready'
    };
    live._transitionWalLoad({
        kind: 'loading',
        promise: Promise.resolve(),
        attempts: 0,
        retryTimer: null
    });
    live._ensureWalLoaded = async () => {};
    const adapter = { noteOutboundWalReady: jest.fn() };
    live._transportStates.set('glyph:a', { kind: 'socket', adapter: adapter });
    return { live, rows, adapter };
}

function envelope(sequence) {
    return {
        windowId: 'w',
        transactionId: `t${sequence}`,
        timestamp: sequence,
        localSequence: sequence,
        changes: [],
        metadata: { historyAction: 'change' }
    };
}

test('a staged row is written without a send, and replaces the earlier one', async () => {
    const { live, rows, adapter } = session();
    expect(
        await live.stageHeldUpdate(new Uint8Array([1]), envelope(1), 'glyph:a')
    ).toBe(true);
    expect(rows.size).toBe(1);
    const [firstId] = rows.keys();
    await live.stageHeldUpdate(
        new Uint8Array([2]),
        envelope(2),
        'glyph:a',
        firstId
    );
    expect(rows.size).toBe(1);
    expect(rows.has(firstId)).toBe(false);
    expect(adapter.noteOutboundWalReady).not.toHaveBeenCalled();
    // The hold owns staged rows: resends leave them out until it sends.
    expect(live._wal.holdStaged).toHaveBeenCalledTimes(2);
    expect(live._wal.releaseStaged).not.toHaveBeenCalled();

    // An ordinary row still tells the socket it may send.
    await live.persistOutgoingUpdate(
        new Uint8Array([3]),
        envelope(3),
        'glyph:a'
    );
    expect(adapter.noteOutboundWalReady).toHaveBeenCalledTimes(1);
    expect(live._wal.releaseStaged).toHaveBeenCalledTimes(1);

    const [stagedId] = rows.keys();
    await live.dropStagedUpdate('glyph:a', stagedId);
    expect(rows.has(stagedId)).toBe(false);
});

describe('an envelope too large for the room', () => {
    const { EnvelopeTooLargeError } = require('../js/cloud-envelope-budget');
    const {
        MAX_METADATA_BYTES
    } = require('../js/generated/collab-protocol-limits');
    // No lossless step shortens a label, so this never fits.
    const oversized = (sequence) => ({
        ...envelope(sequence),
        label: 'x'.repeat(MAX_METADATA_BYTES + 16)
    });

    test('still gets its outbox row, marks the document broken and throws', async () => {
        const { live, rows } = session();
        const markDocumentBroken = jest.fn();
        live._options.bridge = { markDocumentBroken };
        const message = oversized(1);
        await expect(
            live.persistOutgoingUpdate(new Uint8Array([1]), message, 'glyph:a')
        ).rejects.toBeInstanceOf(EnvelopeTooLargeError);
        // Never dropped: the row keeps the envelope as it came.
        expect(rows.size).toBe(1);
        expect([...rows.values()][0].collaborationMessage).toBe(message);
        expect(markDocumentBroken).toHaveBeenCalledWith(
            'glyph:a',
            expect.any(EnvelopeTooLargeError)
        );
    });

    test('is refused before an HTTP publish, and the head stays queued', async () => {
        const { live } = session();
        const fetchSpy = jest.fn();
        const previousFetch = global.fetch;
        global.fetch = fetchSpy;
        try {
            const head = {
                clientTransactionId: 'tx-1',
                update: new Uint8Array([1]),
                collaborationMessage: oversized(1),
                seq: 1,
                walRecord: null,
                written: true
            };
            const outbox = { packets: [head], attempts: 0 };
            await expect(
                live._publishHttpHead('glyph:a', outbox)
            ).rejects.toBeInstanceOf(EnvelopeTooLargeError);
            expect(outbox.packets).toEqual([head]);
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            global.fetch = previousFetch;
        }
    });
});

describe('CT-23: _writeHttpOutboxRow staged / mismatched byte handling', () => {
    function makeOutboxPacket(id, bytes, seq = 1) {
        return {
            clientTransactionId: id,
            update: new Uint8Array(bytes),
            collaborationMessage: envelope(seq),
            seq,
            walRecord: null,
            written: false
        };
    }

    test('re-appends and preserves metadata when existing row is held-staged', async () => {
        const { live, rows } = session();
        const existingRecord = {
            assetId: 'asset-1',
            documentId: 'glyph:a',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([1, 2, 3]),
            collaborationMessage: envelope(1),
            createdAt: 12345,
            attempts: 3,
            state: 'applied',
            dependsOn: ['dep-a'],
            revisionObligations: [{ glyphId: 'a', revision: 'w:1' }]
        };
        rows.set('tx-1', existingRecord);
        live._wal.isHeldStaged.mockReturnValue(true);

        const packet = makeOutboxPacket('tx-1', [1, 2, 3], 1);
        const outbox = { packets: [packet], attempts: 0 };
        live._transportStates.set('glyph:a', { kind: 'http', outbox });

        await live._writeHttpOutboxRow('glyph:a', packet);

        expect(live._wal.append).toHaveBeenCalledTimes(1);
        const written = live._wal.append.mock.calls[0][0];
        expect(written.createdAt).toBe(12345);
        expect(written.attempts).toBe(3);
        expect(written.dependsOn).toEqual(['dep-a']);
        expect(written.revisionObligations).toEqual([
            { glyphId: 'a', revision: 'w:1' }
        ]);
        expect(live._wal.releaseStaged).toHaveBeenCalledTimes(1);
        expect(packet.written).toBe(true);
    });

    test('re-appends when existing row bytes differ from packet.update', async () => {
        const { live, rows } = session();
        rows.set('tx-2', {
            assetId: 'asset-1',
            documentId: 'glyph:a',
            clientTransactionId: 'tx-2',
            updateBytes: new Uint8Array([1, 2, 3]),
            collaborationMessage: envelope(2),
            createdAt: 54321,
            attempts: 1,
            state: 'applied',
            dependsOn: ['dep-b']
        });
        live._wal.isHeldStaged.mockReturnValue(false);

        const packet = makeOutboxPacket('tx-2', [1, 2, 9], 2);
        const outbox = { packets: [packet], attempts: 0 };
        live._transportStates.set('glyph:a', { kind: 'http', outbox });

        await live._writeHttpOutboxRow('glyph:a', packet);

        expect(live._wal.append).toHaveBeenCalledTimes(1);
        const written = live._wal.append.mock.calls[0][0];
        expect(Array.from(written.updateBytes)).toEqual([1, 2, 9]);
        expect(written.dependsOn).toEqual(['dep-b']);
        expect(written.createdAt).toBe(54321);
        expect(written.attempts).toBe(1);
        expect(live._wal.releaseStaged).toHaveBeenCalledTimes(1);
    });

    test('reuses existing row without re-appending when not held-staged and bytes match', async () => {
        const { live, rows } = session();
        const existingRecord = {
            assetId: 'asset-1',
            documentId: 'glyph:a',
            clientTransactionId: 'tx-3',
            updateBytes: new Uint8Array([7, 8, 9]),
            collaborationMessage: envelope(3),
            createdAt: 99999,
            attempts: 0,
            state: 'applied'
        };
        rows.set('tx-3', existingRecord);
        live._wal.isHeldStaged.mockReturnValue(false);

        const packet = makeOutboxPacket('tx-3', [7, 8, 9], 3);
        const outbox = { packets: [packet], attempts: 0 };
        live._transportStates.set('glyph:a', { kind: 'http', outbox });

        await live._writeHttpOutboxRow('glyph:a', packet);

        expect(live._wal.append).not.toHaveBeenCalled();
        expect(packet.walRecord).toBe(existingRecord);
        expect(packet.written).toBe(true);
    });
});
