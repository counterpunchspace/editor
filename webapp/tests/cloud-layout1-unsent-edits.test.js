/**
 * Edits made in room layout 1 and still unsent when another window
 * moved the font to layout 2. Font-core no longer holds features and
 * kerning, so the row’s own update lands in deleted content: the window
 * that sends it carries the edit over to the new rooms.
 */
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { CloudAdapter } = require('../js/cloud-adapter');

function font() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'Move' },
        axes: [],
        features: {
            classes: {},
            prefixes: {},
            features: [['kern', { code: 'old code' }]]
        },
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: { 'A:V': -10, 'V:A': -20 }
            }
        ],
        glyphs: ['A', 'V'].map((name, index) => ({
            id: `g${index}`,
            name,
            codepoints: [65 + index],
            exported: true,
            layers: [
                {
                    id: `L${index}`,
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    shapes: [],
                    anchors: []
                }
            ]
        }))
    };
}

const read = (engine) => {
    const json = JSON.parse(JSON.stringify(engine.getFontJsonSnapshot()));
    return {
        kerning: json.masters[0].kerning,
        code: json.features.features[0][1].code
    };
};

describe('unsent layout 1 edits after the font moved to layout 2', () => {
    let engines;
    let owner;
    let offline;
    let rows;

    function engine(name) {
        const made = new PatchSyncEngine(name);
        engines.push(made);
        return made;
    }

    beforeEach(() => {
        engines = [];
        owner = engine('owner');
        owner.initFromJson(font());
        offline = engine('offline');
        offline.applyDocumentSetState(owner.encodeDocumentSet());
        rows = [];
        offline.onLocalUpdate((update, message, _entries, documentId) => {
            if (documentId === 'font-core')
                rows.push({
                    update,
                    collaborationMessage: message,
                    clientTransactionId: `row-${rows.length}`
                });
        });
        offline.recordChange(['masters', 0, 'kerning'], 'A:V', -10, -99);
        offline.recordChange(['masters', 0, 'kerning'], 'A:A', undefined, -5);
        offline.recordChange(['masters', 0, 'kerning'], 'V:A', -20, undefined);
        offline.recordChange(
            ['features', 'features', 0, 1],
            'code',
            'old code',
            'new code'
        );
        expect(rows).toHaveLength(4);
        owner.adoptRoomLayout({
            version: 2,
            catalogBuckets: 1,
            kerningBuckets: 1
        });
        owner.publishAdoptedRoomLayout();
    });

    afterEach(() => {
        for (const made of engines) made.destroy();
    });

    function replay(bridge) {
        const adapter = new CloudAdapter({
            assetId: 'asset-layout1',
            websiteBaseUrl: 'https://example.test'
        });
        adapter._bridge = bridge;
        adapter._applyUnsentRows(rows, {
            final: false,
            stage: 'restore',
            apply: (row) => adapter._applyUnsentRowToBridge(row)
        });
    }

    const carried = {
        kerning: { 'A:V': -99, 'A:A': -5 },
        code: 'new code'
    };

    test('a reopened window carries them into the new rooms, once', () => {
        const reopened = engine('reopened');
        reopened.applyDocumentSetState(owner.encodeDocumentSet());
        const sent = [];
        reopened.onLocalUpdate((update, message, entries, documentId) =>
            sent.push({ update, message, entries, documentId })
        );

        replay(reopened);

        expect(read(reopened)).toEqual(carried);
        expect(new Set(sent.map((packet) => packet.documentId))).toEqual(
            new Set(['kerning:0', 'features'])
        );
        for (const { update, message, entries, documentId } of sent)
            owner.applyRemoteUpdate(update, entries, [message], documentId);
        expect(read(owner)).toEqual(carried);

        const before = sent.length;
        replay(reopened);
        expect(sent).toHaveLength(before);
    });

    test('a window that stayed open carries them once it holds the new rooms', async () => {
        const states = owner.encodeDocumentSet();
        const core = states.find((shard) => shard.documentId === 'font-core');
        offline.applyFullState(core.bytes);
        replay(offline);
        for (const { documentId, bytes } of states) {
            if (/^(features|kerning:|catalog:)/.test(documentId))
                offline.applyDocumentCatchUp(documentId, bytes);
        }
        await Promise.resolve();
        await Promise.resolve();

        expect(read(offline)).toEqual(carried);
    });

    test('a value edited in the new rooms since then stays', () => {
        owner.recordChange(['masters', 0, 'kerning'], 'A:V', -10, -42);
        const reopened = engine('reopened');
        reopened.applyDocumentSetState(owner.encodeDocumentSet());

        replay(reopened);

        expect(read(reopened).kerning).toEqual({ 'A:V': -42, 'A:A': -5 });
    });

    test('an edit undone before it was sent is not brought back', () => {
        offline.recordChange(['masters', 0, 'kerning'], 'V:V', undefined, -7);
        offline.undo();
        expect(rows.at(-1).collaborationMessage.metadata.historyAction).toBe(
            'undo'
        );
        const reopened = engine('reopened');
        reopened.applyDocumentSetState(owner.encodeDocumentSet());

        replay(reopened);

        expect(read(reopened)).toEqual(carried);
    });

    test('nothing is carried while the font is still in layout 1', () => {
        const sent = [];
        offline.onLocalUpdate((_update, _message, _entries, documentId) =>
            sent.push(documentId)
        );
        replay(offline);
        expect(sent).toEqual([]);
        expect(offline.roomLayout).toBeNull();
    });
});
