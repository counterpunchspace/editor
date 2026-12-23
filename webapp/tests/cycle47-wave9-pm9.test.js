jest.mock('../js/logger', () => ({
    Logger: class {
        log() {}
        warn() {}
        error() {}
    }
}));

const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    MAX_SHARD_BYTES,
    MAX_YJS_PACKET_BYTES,
    evaluateCollabSubmit
} = require('../js/filesystem-plugins/cloud-shard-limits');
const rustYrs = require('../js/rust-yrs');

function makeFont(note = '') {
    return {
        upm: 1000,
        version: [1, 0],
        date: '2024-01-01',
        names: { familyName: 'PM9Test' },
        note,
        features: { classes: {}, prefixes: {}, features: [] },
        masters: [
            {
                id: 'master-1',
                name: 'Regular',
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        glyphs: [
            {
                name: 'p',
                id: 'id-p',
                category: 'Base',
                codepoints: [112],
                exported: true,
                layers: [
                    {
                        id: 'master-1',
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-1'
                        },
                        width: 600,
                        shapes: [
                            {
                                id: 'path-1',
                                closed: true,
                                nodes: [
                                    { id: 'n0', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n1',
                                        x: 500,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 500,
                                        y: 500,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

function createCloudSubmitPlugin() {
    const submissions = [];
    const rejections = [];
    return {
        getId: () => 'cloud',
        submissions,
        rejections,
        canSubmitCollabUpdate(requests) {
            submissions.push(requests);
            return evaluateCollabSubmit(requests);
        },
        notifyCollabSubmitRejected(decision) {
            rejections.push(decision);
        }
    };
}

function installPlugin(plugin) {
    const previousManager = window.fontManager;
    const previousBridge = window.patchSyncEngine;
    window.fontManager = {
        currentFont: { sourcePlugin: plugin }
    };
    return () => {
        window.fontManager = previousManager;
        window.patchSyncEngine = previousBridge;
    };
}

describe('PM-9: deduplicate synchronous shard byte measurement in _commitOperationsInner', () => {
    jest.setTimeout(60000);

    test('normal local commits measure a shard at most once on cold cache and zero times when warm', () => {
        const plugin = createCloudSubmitPlugin();
        const restore = installPlugin(plugin);
        const bridge = new PatchSyncEngine('pm9-normal');
        bridge.initFromJson(makeFont());
        window.patchSyncEngine = bridge;

        const measureSpy = jest.spyOn(bridge, '_measureShardEncodedBytes');
        try {
            // Cold cache: first commit on font-core measures once pre-write,
            // and reuses preWriteBytes + update.byteLength post-write.
            bridge.recordChange([], 'note', '', 'first-edit');
            expect(measureSpy).toHaveBeenCalledTimes(1);
            expect(plugin.rejections).toEqual([]);

            // Warm cache below MAX_SHARD_BYTES: subsequent small commits do not
            // re-encode the shard synchronously.
            measureSpy.mockClear();
            bridge.recordChange([], 'note', 'first-edit', 'second-edit');
            bridge.recordChange([], 'note', 'second-edit', 'third-edit');
            expect(measureSpy).toHaveBeenCalledTimes(0);
            expect(plugin.rejections).toEqual([]);
        } finally {
            measureSpy.mockRestore();
            restore();
            bridge.destroy();
        }
    });

    test('near-threshold replacement commit on a !doc.gc shard calls collectedEncodedByteLength only once (not twice)', () => {
        const plugin = createCloudSubmitPlugin();
        const restore = installPlugin(plugin);
        const bridge = new PatchSyncEngine('pm9-near-threshold');
        const initialValue = 'a'.repeat(8192);
        const replacementValue = 'b'.repeat(8192);
        bridge.initFromJson(makeFont(initialValue));
        window.patchSyncEngine = bridge;

        // Simulate a !doc.gc shard whose collected size is right below
        // MAX_SHARD_BYTES so `preWriteBytes + update.byteLength >= MAX_SHARD_BYTES`
        // while `preWriteBytes + size.total - replaced < MAX_SHARD_BYTES`.
        bridge.yDoc.gc = false;
        const nearCapBytes = MAX_SHARD_BYTES - 512;
        const collectedSpy = jest
            .spyOn(rustYrs, 'getCollectedEncodedByteLength')
            .mockReturnValue(nearCapBytes);
        const measureSpy = jest.spyOn(bridge, '_measureShardEncodedBytes');

        try {
            bridge.recordChange([], 'note', initialValue, replacementValue);
            expect(plugin.rejections).toEqual([]);
            // Previously this called collectedEncodedByteLength TWICE in one
            // commit (once in _estimateCommitSubmitRequests and again before
            // _emitLocalUpdateBatch). PM-9 reuses preWriteBytes + update.byteLength.
            expect(measureSpy).toHaveBeenCalledTimes(1);
            expect(collectedSpy).toHaveBeenCalledTimes(1);
            expect(bridge.getFontJsonSnapshot().note).toBe(replacementValue);

            // Upper bound stored in _lastEncodedShardBytes is >= MAX_SHARD_BYTES,
            // so the next commit will re-measure accurately before writing.
            expect(
                bridge._lastEncodedShardBytes.get('font-core')
            ).toBeGreaterThanOrEqual(MAX_SHARD_BYTES);

            measureSpy.mockClear();
            collectedSpy.mockClear();
            // Second commit still measures exactly once (pre-write) and allows
            // when the true collected size remains below MAX_SHARD_BYTES.
            const nextValue = 'c'.repeat(8192);
            bridge.recordChange([], 'note', replacementValue, nextValue);
            expect(plugin.rejections).toEqual([]);
            expect(measureSpy).toHaveBeenCalledTimes(1);
            expect(collectedSpy).toHaveBeenCalledTimes(1);
        } finally {
            measureSpy.mockRestore();
            collectedSpy.mockRestore();
            restore();
            bridge.destroy();
        }
    });

    test('commits crossing shard or packet size limits still reject identically', () => {
        const plugin = createCloudSubmitPlugin();
        const restore = installPlugin(plugin);
        const bridge = new PatchSyncEngine('pm9-limits');
        const initialValue = 'a'.repeat(8192);
        bridge.initFromJson(makeFont(initialValue));
        window.patchSyncEngine = bridge;

        bridge.yDoc.gc = false;
        let simulatedShardBytes = MAX_SHARD_BYTES - 512;
        const collectedSpy = jest
            .spyOn(rustYrs, 'getCollectedEncodedByteLength')
            .mockImplementation(() => simulatedShardBytes);

        try {
            // 1. Replacement that keeps shard under cap succeeds.
            bridge.recordChange([], 'note', initialValue, 'b'.repeat(8192));
            expect(plugin.rejections).toEqual([]);

            // 2. Now the shard has crossed MAX_SHARD_BYTES; next commit that
            // does not shrink it must be rejected by the pre-write gate.
            simulatedShardBytes = MAX_SHARD_BYTES + 1024;
            bridge.recordChange(
                ['names'],
                'familyName',
                'PM9Test',
                'PM9Test2'
            );
            expect(plugin.rejections).toHaveLength(1);
            expect(plugin.rejections[0].kind).toBe('shard');
            expect(bridge.getFontJsonSnapshot().names.familyName).toBe(
                'PM9Test'
            );

            // 3. Oversize packet (>= MAX_YJS_PACKET_BYTES) is still rejected.
            bridge.recordChange(
                [],
                'note',
                'b'.repeat(8192),
                'p'.repeat(MAX_YJS_PACKET_BYTES)
            );
            expect(plugin.rejections).toHaveLength(2);
            expect(plugin.rejections[1].kind).toBe('packet');
        } finally {
            collectedSpy.mockRestore();
            restore();
            bridge.destroy();
        }
    });
});
