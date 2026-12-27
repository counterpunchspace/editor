/**
 * Edits made in room layout 1 and still unsent when another window
 * moved the font to layout 2. Font-core no longer holds features and
 * kerning, so the row’s own update lands in deleted content: the window
 * that sends it carries the edit over to the new rooms.
 */
require('fake-indexeddb/auto');
const fs = require('fs');
const path = require('path');
globalThis.structuredClone ??= (value) =>
    require('v8').deserialize(require('v8').serialize(value));
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const {
    applyCloudOwnedData,
    tombstoneCloudOwnedGlyphs
} = require('../js/filesystem-plugins/cloud-glyph-catalog');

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
            'half-typed code'
        );
        offline.recordChange(
            ['features', 'features', 0, 1],
            'code',
            'half-typed code',
            'new code'
        );
        expect(rows).toHaveLength(5);
        owner.adoptRoomLayout({
            version: 2,
            catalogBuckets: 1,
            kerningBuckets: 1
        });
        owner.publishAdoptedRoomLayout();
    });

    afterEach(() => {
        for (const made of engines) made.destroy();
        delete window.cloudPlugin;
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

    test('a reopened window carries them into the new rooms, once', async () => {
        const reported = jest.fn();
        window.cloudPlugin = { reportEditsNotCarriedOver: reported };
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
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(reported).not.toHaveBeenCalled();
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

    /**
     * The rows a user of v0.5.0 left unsent, written by that release’s own
     * code (the document set, the edits after it and the font they gave):
     * check its tag out, open the document set in a `PatchSyncEngine`, make
     * the edits and save each `onLocalUpdate` packet.
     */
    test('rows v0.5.0 wrote are carried over, except text it overwrote as a whole', () => {
        const written = JSON.parse(
            fs.readFileSync(
                path.join(
                    __dirname,
                    'fixtures/legacy-rooms/v0.5.0.unsent-rows.json'
                ),
                'utf8'
            )
        );
        const bytesOf = (base64) =>
            new Uint8Array(Buffer.from(base64, 'base64'));
        const mover = engine('mover');
        mover.applyDocumentSetState(
            written.documents.map(({ documentId, bytes }) => ({
                documentId,
                bytes: bytesOf(bytes)
            }))
        );
        mover.adoptRoomLayout({
            version: 2,
            catalogBuckets: 2,
            kerningBuckets: 1
        });
        mover.publishAdoptedRoomLayout();
        const reopened = engine('reopened');
        reopened.applyDocumentSetState(mover.encodeDocumentSet());
        const unsent = written.unsentRows.map((row, index) => ({
            ...row,
            update: bytesOf(row.update),
            clientTransactionId: `row-${index}`
        }));
        for (const row of unsent)
            reopened.applyRemoteUpdate(
                row.update,
                undefined,
                [row.collaborationMessage],
                row.documentId
            );
        const lost = jest.fn();
        const coreRows = unsent.filter(
            ({ documentId }) => documentId === 'font-core'
        );

        reopened.carryOverLayout1Edits(coreRows, lost);

        const font = JSON.parse(JSON.stringify(reopened.getFontJsonSnapshot()));
        const { features, glyphCatalog } = written.result;
        expect(font.masters[0].kerning).toEqual({ 'A:V': -99 });
        expect(font.features).toEqual({
            ...features,
            features: features.features.map(([tag, code]) =>
                tag === 'liga'
                    ? [tag, { ...code, code: 'old liga' }]
                    : [tag, code]
            )
        });
        const catalog = reopened._readCatalogJson();
        for (const glyphId of ['g0', 'g1', 'g2'])
            for (const field of ['name', 'exported', 'deleted'])
                expect([glyphId, field, catalog[glyphId][field]]).toEqual([
                    glyphId,
                    field,
                    glyphCatalog[glyphId][field]
                ]);
        expect(font.glyphs.map((glyph) => glyph.name).sort()).toEqual([
            'B',
            'W'
        ]);
        expect(lost.mock.calls).toEqual([
            [[coreRows.at(-1).clientTransactionId], ['OpenType feature code']]
        ]);
    });

    describe('what a row names without its value', () => {
        const glyph = (id, name, codepoint) => ({
            id,
            name,
            category: 'Base',
            codepoints: [codepoint],
            exported: true,
            layers: [
                {
                    id: `L-${id}`,
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    shapes: [],
                    anchors: []
                }
            ]
        });
        const snapshot = (engine) =>
            JSON.parse(JSON.stringify(engine.getFontJsonSnapshot()));
        const catalogOf = (engine) =>
            Object.fromEntries(
                Object.values(engine._readCatalogJson()).map(
                    ({ glyphId, name, codepoints, exported, deleted }) => [
                        glyphId,
                        { name, codepoints, exported, deleted }
                    ]
                )
            );
        let sentGlyphs;

        /** Layout 1 with a catalog, then `edit` offline, then the move. */
        function moveAfter(edit) {
            const source = font();
            const owned = applyCloudOwnedData(source);
            owner = engine('catalog-owner');
            owner.initFromJson(source);
            owner.syncCloudOwnedProjection(owned);
            offline = engine('catalog-offline');
            offline.applyDocumentSetState(owner.encodeDocumentSet());
            rows = [];
            sentGlyphs = [];
            offline.onLocalUpdate((update, message, entries, documentId) => {
                if (documentId === 'font-core')
                    rows.push({
                        update,
                        collaborationMessage: message,
                        clientTransactionId: `row-${rows.length}`
                    });
                else if (documentId.startsWith('glyph:'))
                    sentGlyphs.push({ update, message, entries, documentId });
            });
            edit(offline);
            expect(rows.length).toBeGreaterThan(0);
            owner.adoptRoomLayout({
                version: 2,
                catalogBuckets: 2,
                kerningBuckets: 1
            });
            owner.publishAdoptedRoomLayout();
        }

        /** Open the moved font; the glyph rows reach their rooms too. */
        function reopen() {
            const reopened = engine('reopened');
            reopened.applyDocumentSetState(owner.encodeDocumentSet());
            for (const { update, message, entries, documentId } of sentGlyphs)
                reopened.applyRemoteUpdate(
                    update,
                    entries,
                    [message],
                    documentId
                );
            return reopened;
        }

        test('added, renamed and deleted glyphs are carried over', () => {
            moveAfter((editor) => {
                editor.recordChange(
                    ['glyphs'],
                    'B',
                    undefined,
                    glyph('g2', 'B', 66)
                );
                editor.syncCloudOwnedProjection(
                    applyCloudOwnedData(snapshot(editor)),
                    {}
                );
                editor.recordChange(['glyphs', 'V'], 'name', 'V', 'W');
                editor.recordChange(['glyphs', 'W'], 'codepoints', [66], [87]);
                editor.recordChange(['glyphs', 'W'], 'exported', true, false);
                editor.syncCloudOwnedProjection(
                    applyCloudOwnedData(snapshot(editor)),
                    {}
                );
                editor.syncCloudOwnedProjection(
                    tombstoneCloudOwnedGlyphs(snapshot(editor), ['g0']),
                    {}
                );
            });
            const expected = catalogOf(offline);
            const reopened = reopen();
            const sent = [];
            reopened.onLocalUpdate((update, message, entries, documentId) =>
                sent.push({ update, message, entries, documentId })
            );

            replay(reopened);

            expect(expected.g2).toMatchObject({ name: 'B', codepoints: [66] });
            expect(catalogOf(reopened)).toEqual(expected);
            for (const { update, message, entries, documentId } of sent)
                owner.applyRemoteUpdate(update, entries, [message], documentId);
            expect(catalogOf(owner)).toEqual(expected);

            const before = sent.length;
            replay(reopened);
            expect(sent).toHaveLength(before);
        });

        test('a rename waits for the glyph’s own document', async () => {
            moveAfter((editor) => {
                editor.recordChange(['glyphs', 'V'], 'name', 'V', 'W');
                editor.recordChange(['glyphs', 'W'], 'codepoints', [66], [87]);
                editor.syncCloudOwnedProjection(
                    applyCloudOwnedData(snapshot(editor)),
                    {}
                );
            });
            const reopened = engine('sparse');
            const states = owner.encodeDocumentSet();
            reopened.applyDocumentSetState(
                states.filter(({ documentId }) => documentId !== 'glyph:g1')
            );
            replay(reopened);
            expect(catalogOf(reopened).g1.name).toBe('V');

            for (const { update, message, entries, documentId } of sentGlyphs)
                owner.applyRemoteUpdate(update, entries, [message], documentId);
            reopened.applyDocumentSetState(
                owner
                    .encodeDocumentSet()
                    .filter(({ documentId }) => documentId === 'glyph:g1'),
                { replaceAllGlyphs: false }
            );
            await Promise.resolve();
            await Promise.resolve();
            expect(catalogOf(reopened).g1.name).toBe('W');
        });

        test('added features, classes and prefixes are carried over', async () => {
            moveAfter((editor) => {
                editor.recordChange(
                    ['features'],
                    'features',
                    [['kern', { code: 'old code' }]],
                    [
                        ['kern', { code: 'old code' }],
                        ['liga', { code: '' }]
                    ]
                );
                editor.recordChange(
                    ['features', 'features', 1, 1],
                    'code',
                    '',
                    'sub f i by fi;'
                );
                editor.recordChange(['features', 'prefixes'], 'P', undefined, {
                    code: 'languagesystem DFLT dflt;'
                });
                editor.recordChange(['features', 'classes'], 'X', undefined, {
                    code: 'A V'
                });
            });
            const reported = jest.fn();
            const reopened = reopen();
            window.cloudPlugin = { reportEditsNotCarriedOver: reported };

            replay(reopened);
            replay(reopened);

            expect(snapshot(reopened).features).toEqual(
                snapshot(offline).features
            );
            await settle();
            expect(reported).not.toHaveBeenCalled();
        });

        const rewriteAll = (editor) =>
            editor.recordChange([], 'features', snapshot(editor).features, {
                classes: {},
                prefixes: {},
                features: [['kern', { code: 'rewritten code' }]]
            });

        async function openWithLog(reopened, assetId) {
            const wal = new CloudDurableWal();
            await wal.load(assetId);
            for (const row of rows)
                await wal.append({
                    assetId,
                    documentId: 'font-core',
                    clientTransactionId: row.clientTransactionId,
                    collaborationMessage: row.collaborationMessage,
                    updateBytes: row.update,
                    attempts: 0,
                    createdAt: 1
                });
            const adapter = new CloudAdapter({
                assetId,
                websiteBaseUrl: 'https://example.test',
                wal
            });
            adapter._bridge = reopened;
            return { wal, adapter };
        }
        const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
        const storedRows = () =>
            new Promise((resolve, reject) => {
                const open = indexedDB.open('counterpunch-cloud-outbox');
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const request = open.result
                        .transaction('pending-transactions')
                        .objectStore('pending-transactions')
                        .getAll();
                    request.onsuccess = () => {
                        open.result.close();
                        resolve(request.result);
                    };
                };
            });

        test('text whose place is lost stays on the device, and is named once', async () => {
            moveAfter(rewriteAll);
            const reported = jest.fn();
            window.cloudPlugin = { reportEditsNotCarriedOver: reported };
            const reopened = reopen();
            const { wal, adapter } = await openWithLog(reopened, 'asset-lost');

            await adapter._restorePersistentOutboxIntoBridge();
            await settle();
            await adapter._restorePersistentOutboxIntoBridge();
            await settle();
            expect(reported.mock.calls).toEqual([[['OpenType feature code']]]);

            // The room takes the row: only the copy is left, and no window
            // sends or counts it.
            await wal.acknowledgeMany(
                'asset-lost',
                'font-core',
                rows.map((row) => row.clientTransactionId)
            );
            wal.close();
            const kept = await storedRows();
            expect(kept).toHaveLength(1);
            expect(kept[0].notCarriedOver).toEqual(['OpenType feature code']);
            expect(Buffer.from(kept[0].updateBytes).toString()).toContain(
                'rewritten code'
            );
            const next = new CloudDurableWal();
            expect(await next.load('asset-lost')).toEqual([]);
            next.close();
        });

        test('text rewritten and undone before the move is not reported', () => {
            moveAfter((editor) => {
                rewriteAll(editor);
                editor.undo();
            });
            const lost = jest.fn();
            reopen().carryOverLayout1Edits(rows, lost);
            expect(lost).not.toHaveBeenCalled();
        });
    });
});
