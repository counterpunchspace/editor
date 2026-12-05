/**
 * Cycle 59 cloud/collab audit regression tests (CO-1).
 */
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

describe('Cycle 59 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowRole;
        delete window.windowSync;
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    test('CO-1: layout-2 catalog:* remote update passes includeUnloaded: false in sparse mode and does not fetch or pin evicted glyphs', async () => {
        const plugin = new CloudPlugin();
        const catchUpDocuments = jest.fn(async () => []);
        const replaceSparseWorkingGlyphIds = jest.fn();
        const sparseBridge = {
            hasSparseWorkingSet: () => true,
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g-resident',
            listSparseWorkingGlyphIds: () => ['g-resident'],
            replaceSparseWorkingGlyphIds,
            getGlyphRevisionToken: (id) =>
                id === 'g-evicted'
                    ? 'rev-evicted'
                    : id === 'g-resident'
                      ? 'rev-resident'
                      : undefined,
            listGlyphRevisionTokens: () => [
                { glyphId: 'g-evicted', revision: 'rev-evicted' },
                { glyphId: 'g-resident', revision: 'rev-resident' }
            ],
            glyphHasCatchUpRevision: () => false,
            glyphDocumentIdForName: () => null,
            listLiveGlyphDocumentIds: () => ['glyph:g-resident']
        };
        plugin._activeAssetId = 'asset-sparse';
        plugin._activeAssetSizeBridge = sparseBridge;
        plugin._liveSession = {
            catchUpDocuments,
            hasSyncedLiveDocument: () => false
        };
        plugin._seenGlyphRevisions = new Map([
            ['g-evicted', 'rev-evicted'],
            ['g-resident', 'rev-resident']
        ]);

        const enqueueSpy = jest.spyOn(plugin, '_enqueueGlyphCatchUp');

        plugin._syncGlyphCatchUpFromCommittedChange(
            [
                {
                    path: ['glyphCatalog', 'g-evicted'],
                    op: 'replace',
                    newValue: {
                        glyphId: 'g-evicted',
                        name: 'p',
                        export: false
                    }
                }
            ],
            { origin: 'remote', documentId: 'catalog:0' }
        );

        expect(enqueueSpy).toHaveBeenCalledWith(
            ['g-evicted'],
            { includeUnloaded: false },
            undefined
        );
        expect(catchUpDocuments).not.toHaveBeenCalled();
        expect(replaceSparseWorkingGlyphIds).not.toHaveBeenCalled();
    });

    test('CO-1: layout-2 catalog:* remote update keeps includeUnloaded: true in non-sparse mode (CT-01 preserved)', () => {
        const plugin = new CloudPlugin();
        const fullBridge = {
            hasSparseWorkingSet: () => false,
            hasResidentGlyphDocument: () => false,
            listGlyphRevisionTokens: () => [
                { glyphId: 'g-restored', revision: 'rev-2' }
            ]
        };
        plugin._activeAssetId = 'asset-full';
        plugin._activeAssetSizeBridge = fullBridge;
        plugin._liveSession = {
            catchUpDocuments: jest.fn(async () => []),
            hasSyncedLiveDocument: () => false
        };
        plugin._seenGlyphRevisions = new Map([['g-restored', 'rev-2']]);

        const enqueueSpy = jest
            .spyOn(plugin, '_enqueueGlyphCatchUp')
            .mockImplementation(() => {});

        plugin._syncGlyphCatchUpFromCommittedChange(
            [
                {
                    path: ['glyphCatalog', 'g-restored'],
                    op: 'replace',
                    newValue: {
                        glyphId: 'g-restored',
                        name: 'a',
                        deleted: false
                    }
                }
            ],
            { origin: 'remote', documentId: 'catalog:0' }
        );

        expect(enqueueSpy).toHaveBeenCalledWith(
            ['g-restored'],
            { includeUnloaded: true },
            undefined
        );
    });
});
