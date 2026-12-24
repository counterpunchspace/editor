describe('Cycle 53 Wave 1 — Linked-Window Commit & Undo/Redo Peak Elimination', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('fontManager.forwardWorkerYjsUpdate forwards glyphTopologyOnly: true to fontCompilation.syncSharedFont', async () => {
        const fontManager = require('../js/font-manager').default;
        const { fontCompilation } = require('../js/font-compilation');

        const prevMirrorState = fontManager._workerMirrorState;
        const prevInitialized = fontCompilation.isInitialized;
        fontManager._workerMirrorState = { kind: 'synced' };
        fontCompilation.isInitialized = true;

        try {
            jest.spyOn(
                fontCompilation,
                'isSharedMemoryUnifiedMode'
            ).mockReturnValue(true);
            jest.spyOn(
                fontCompilation,
                'isWorkerDocReadySynchronously'
            ).mockReturnValue(true);
            jest.spyOn(
                fontCompilation,
                'awaitWorkerDocumentSync'
            ).mockResolvedValue(undefined);
            const syncSharedFontSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);

            const sent = await fontManager.forwardWorkerYjsUpdate(
                new Uint8Array([1, 2, 3]),
                ['off_old', 'off_new'],
                {
                    invalidateLayoutClosure: true,
                    nonGlyphChangeHints: ['top-level:glyphOrder'],
                    glyphRenames: [{ oldName: 'off_old', newName: 'off_new' }],
                    skipRestingCheck: true,
                    glyphTopologyOnly: true
                }
            );

            expect(sent).toBe(true);
            expect(syncSharedFontSpy).toHaveBeenCalledTimes(1);
            expect(syncSharedFontSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    changedGlyphs: ['off_old', 'off_new'],
                    glyphTopologyOnly: true
                })
            );
        } finally {
            fontManager._workerMirrorState = prevMirrorState;
            fontCompilation.isInitialized = prevInitialized;
        }
    });

    test('fontManager treats top-level:glyphCatalog alongside top-level:glyphOrder in isGlyphOrderOnlyBatch', async () => {
        const fontManager = require('../js/font-manager').default;
        const { fontCompilation } = require('../js/font-compilation');

        const prevMirrorState = fontManager._workerMirrorState;
        const prevInitialized = fontCompilation.isInitialized;
        fontManager._workerMirrorState = { kind: 'synced' };
        fontCompilation.isInitialized = true;

        try {
            jest.spyOn(
                fontCompilation,
                'isSharedMemoryUnifiedMode'
            ).mockReturnValue(true);
            jest.spyOn(
                fontCompilation,
                'isWorkerDocReadySynchronously'
            ).mockReturnValue(true);
            jest.spyOn(
                fontCompilation,
                'awaitWorkerDocumentSync'
            ).mockResolvedValue(undefined);
            const syncSharedFontSpy = jest
                .spyOn(fontCompilation, 'syncSharedFont')
                .mockResolvedValue(true);

            const sent = await fontManager.forwardWorkerYjsUpdate(
                new Uint8Array([1, 2, 3]),
                ['off_added'],
                {
                    invalidateLayoutClosure: false,
                    nonGlyphChangeHints: [
                        'top-level:glyphOrder',
                        'top-level:glyphCatalog'
                    ],
                    documentId: 'font-core',
                    skipRestingCheck: true,
                    glyphTopologyOnly: true
                }
            );

            expect(sent).toBe(true);
            expect(syncSharedFontSpy).toHaveBeenCalledTimes(1);
            expect(syncSharedFontSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    changedGlyphs: ['off_added'],
                    metaChanged: false,
                    invalidateLayoutClosure: false,
                    glyphTopologyOnly: true
                })
            );
        } finally {
            fontManager._workerMirrorState = prevMirrorState;
            fontCompilation.isInitialized = prevInitialized;
        }
    });
});
