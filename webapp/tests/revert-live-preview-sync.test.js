const fontManagerModule = require('../js/font-manager.ts');
const { PatchSyncEngine } = require('../js/patch-sync-engine.ts');

describe('CW-11: revertLivePreviewDrawings tracks shared font sync and dispatches glyphChanged', () => {
    test('syncSharedFontCacheForGlyphs chains into workerCacheUpdatePromise and dispatches glyphChanged after syncSharedFont resolves', async () => {
        const fontManagerProto = Object.getPrototypeOf(
            fontManagerModule.default || window.fontManager
        );
        const fm = Object.create(fontManagerProto);
        fm.workerCacheUpdatePromise = null;
        fm.fontSessionEpoch = 1;
        Object.defineProperty(fm, 'currentFont', {
            value: { id: 'font-1' },
            configurable: true
        });

        let resolveSync;
        const syncPromise = new Promise((resolve) => {
            resolveSync = resolve;
        });
        const syncSharedFont = jest.fn(() => syncPromise);
        const prevFc = window.fontCompilation;
        const prevFm = window.fontManager;
        window.fontCompilation = {
            isSharedMemoryUnifiedMode: () => true,
            syncSharedFont
        };
        window.fontManager = fm;

        const events = [];
        const onGlyphChanged = (e) => events.push(e.detail);
        window.addEventListener('glyphChanged', onGlyphChanged);

        // Minimal PatchSyncEngine stub exercising revertLivePreviewDrawings
        const engine = Object.create(PatchSyncEngine.prototype);
        engine._patchDrawingFromYDoc = jest.fn();
        engine._syncPatchedDrawingsIntoObjectModel = jest.fn();

        try {
            engine.revertLivePreviewDrawings([
                { glyphName: 'adieresis', layerId: 'M1' },
                { glyphName: 'adieresis.ss01', layerId: 'M1' }
            ]);

            expect(syncSharedFont).toHaveBeenCalledTimes(1);
            expect(syncSharedFont).toHaveBeenCalledWith({
                changedGlyphs: ['adieresis', 'adieresis.ss01'],
                metaChanged: false
            });
            // Must not dispatch glyphChanged before syncSharedFont resolves.
            expect(events).toHaveLength(0);

            let awaited = false;
            const waitPromise = fm.awaitWorkerCacheUpdate().then(() => {
                awaited = true;
            });
            await Promise.resolve();
            await Promise.resolve();
            // awaitWorkerCacheUpdate() must still be waiting while syncSharedFont is pending.
            expect(awaited).toBe(false);

            resolveSync();
            await waitPromise;

            expect(awaited).toBe(true);
            expect(fm.workerCacheUpdatePromise).toBeNull();
            expect(events).toHaveLength(1);
            expect(events[0]).toEqual({
                glyphName: 'adieresis',
                glyphNames: ['adieresis', 'adieresis.ss01'],
                layerId: undefined
            });
        } finally {
            window.removeEventListener('glyphChanged', onGlyphChanged);
            if (prevFc === undefined) delete window.fontCompilation;
            else window.fontCompilation = prevFc;
            if (prevFm === undefined) delete window.fontManager;
            else window.fontManager = prevFm;
        }
    });
});
