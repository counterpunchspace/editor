// A cloud font opened with “Load outlines later” holds only the loaded
// glyphs; Save As would write a copy without the others, so it is refused.

function jqueryStub() {
    const chain = new Proxy(function () {}, {
        get: (_target, key) =>
            key === 'ready' ? (callback) => callback() : () => chain,
        apply: () => chain
    });
    return chain;
}

const { freshState } = require('./helpers/document-state');

describe('Save As of a partially loaded font', () => {
    beforeAll(() => {
        global.$ = jqueryStub();
        require('../js/save-button');
    });

    beforeEach(() => {
        window.fontManager = {
            currentFont: {
                path: 'cloud:///asset-1',
                documentState: { isUnsaved: false },
                sourcePlugin: { getId: () => 'cloud' }
            }
        };
    });

    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    test('the menu offers Save As only for a fully loaded font', () => {
        window.patchSyncEngine = { hasSparseWorkingSet: () => false };
        expect(window.saveButton.canSaveAs()).toBe(true);
        window.patchSyncEngine = { hasSparseWorkingSet: () => true };
        expect(window.saveButton.canSaveAs()).toBe(false);
    });

    test('saving as refuses before anything is written', async () => {
        const { saveCurrentFontAs } = require('../js/font-files');
        const writeFile = jest.fn();
        window.patchSyncEngine = { hasSparseWorkingSet: () => true };
        const plugin = {
            getId: () => 'disk',
            getAdapter: () => ({ writeFile })
        };
        await expect(
            saveCurrentFontAs(plugin, '/Copy.glyphs', { exists: false })
        ).rejects.toThrow('Load outlines later');
        expect(writeFile).not.toHaveBeenCalled();
    });

    test('the Save As dialog explains instead of opening', async () => {
        const dialogs = require('../js/font-windows/dialogs');
        const notice = jest
            .spyOn(dialogs, 'showNotice')
            .mockImplementation(() => {});
        const {
            showSaveAsDialog
        } = require('../js/font-windows/save-as-dialog');
        window.patchSyncEngine = { hasSparseWorkingSet: () => true };
        await showSaveAsDialog();
        expect(notice).toHaveBeenCalledWith(
            expect.stringContaining('Load outlines later')
        );
        expect(document.querySelector('.dialog-overlay, dialog')).toBeNull();
    });

    test('a memory/local font is never blocked by the cloud Load outlines later check', () => {
        const {
            isPartiallyLoadedFont
        } = require('../js/font-windows/font-formats');
        window.fontManager = {
            currentFont: {
                path: '/user/Fustat.glyphs',
                documentState: { isUnsaved: false },
                isCloudBacked: () => false,
                sourcePlugin: { getId: () => 'memory' }
            },
            isLocalSparseFont: () => false
        };
        window.patchSyncEngine = { hasSparseWorkingSet: () => true };
        expect(isPartiallyLoadedFont()).toBe(false);
        expect(window.saveButton.canSaveAs()).toBe(true);
    });
});

describe('SparseResidencyMode and local sparse full-hydration transitions', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.windowRole;
        delete window.windowSync;
        delete window.saveButton;
    });

    test('FontManager.getSparseResidencyMode cleanly separates full, local-owner, local-linked, and cloud', () => {
        const fontManagerSingleton = require('../js/font-manager').default;
        const proto = Object.getPrototypeOf(fontManagerSingleton);
        const makeFm = (overrides) => {
            const obj = Object.create(proto);
            const { currentFont, ...rest } = overrides;
            Object.defineProperty(obj, 'currentFont', {
                value: currentFont ?? { isCloudBacked: () => false },
                configurable: true
            });
            return Object.assign(obj, {
                localSparseHydrator: null,
                isHydrationSparse: () => false,
                ...rest
            });
        };

        window.patchSyncEngine = { hasSparseWorkingSet: () => false };
        window.windowRole = { isLinkedWindow: () => false };
        const fullLocal = makeFm({});
        expect(fullLocal.getSparseResidencyMode()).toBe('full');
        expect(fullLocal.isCloudSparseFont()).toBe(false);
        expect(fullLocal.isLocalSparseFont()).toBe(false);
        expect(fullLocal.usesLocalSparseHydration()).toBe(false);

        window.patchSyncEngine = { hasSparseWorkingSet: () => true };
        const localOwner = makeFm({
            localSparseHydrator: { isActive: () => true }
        });
        expect(localOwner.getSparseResidencyMode()).toBe('local-owner');
        expect(localOwner.isLocalSparseFont()).toBe(true);
        expect(localOwner.usesLocalSparseHydration()).toBe(true);
        expect(localOwner.isCloudSparseFont()).toBe(false);

        // Even if a stale _sparseSession lingered after allHydrated=true on a
        // local font, mode must never report 'cloud'.
        const localAfterHydrate = makeFm({
            localSparseHydrator: { isActive: () => false }
        });
        expect(localAfterHydrate.getSparseResidencyMode()).toBe('full');
        expect(localAfterHydrate.isCloudSparseFont()).toBe(false);

        window.windowRole = { isLinkedWindow: () => true };
        const localLinked = makeFm({
            isHydrationSparse: () => true
        });
        expect(localLinked.getSparseResidencyMode()).toBe('local-linked');
        expect(localLinked.isLinkedLocalSparseFont()).toBe(true);
        expect(localLinked.usesLocalSparseHydration()).toBe(true);
        expect(localLinked.isCloudSparseFont()).toBe(false);

        const cloudSparse = makeFm({
            currentFont: { isCloudBacked: () => true }
        });
        expect(cloudSparse.getSparseResidencyMode()).toBe('cloud');
        expect(cloudSparse.isCloudSparseFont()).toBe(true);
        expect(cloudSparse.usesLocalSparseHydration()).toBe(false);
    });

    test('LocalSparseHydrator.hydrateAll clears bridge sparse residency and broadcasts sparse: false', async () => {
        const { LocalSparseHydrator } = require('../js/local-sparse-hydrator');
        const { fontCompilation } = require('../js/font-compilation');
        const unifiedSpy = jest
            .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
            .mockReturnValue(true);
        try {
            const residentDocs = new Set(['glyph:g1']);
            let sparse = true;
            const setSparseResidency = jest.fn((active) => {
                sparse = active;
            });
            const broadcastSparseResidency = jest.fn();
            const updateButtonState = jest.fn();

            window.patchSyncEngine = {
                hasSparseWorkingSet: () => sparse,
                listSparseWorkingGlyphIds: () => (sparse ? ['g1'] : []),
                listLiveGlyphDocumentIds: () => [...residentDocs],
                isTombstonedGlyphDocument: () => false,
                hasResidentGlyphDocument: (docId) => residentDocs.has(docId),
                hydrateLocalGlyphsFromSharedWorker: (pairs) => {
                    return pairs.map(({ glyphId }) => {
                        const documentId = `glyph:${glyphId}`;
                        residentDocs.add(documentId);
                        return { documentId, bytes: new Uint8Array([1, 2, 3]) };
                    });
                },
                setSparseResidency
            };
            window.windowSync = {
                broadcastDocumentCatchUpBatch: jest.fn(),
                broadcastSparseResidency
            };
            window.saveButton = { updateButtonState };

            const hydrator = new LocalSparseHydrator({
                coreData: {},
                glyphOrder: ['A', 'B'],
                glyphCatalog: {},
                codepointIndex: {},
                glyphIdByName: new Map([
                    ['A', 'g1'],
                    ['B', 'g2']
                ]),
                glyphNameById: new Map([
                    ['g1', 'A'],
                    ['g2', 'B']
                ]),
                fontDeps: { edges: {}, sourceRevision: {} },
                forwardDepsByName: new Map(),
                reverseDepsByName: new Map(),
                isSparse: true
            });

            expect(hydrator.isActive()).toBe(true);
            await hydrator.hydrateAll();

            expect(hydrator.isActive()).toBe(false);
            expect(setSparseResidency).toHaveBeenCalledWith(false);
            expect(sparse).toBe(false);
            expect(broadcastSparseResidency).toHaveBeenLastCalledWith(
                expect.objectContaining({ sparse: false, workingGlyphIds: [] })
            );
            expect(updateButtonState).toHaveBeenCalled();
        } finally {
            unifiedSpy.mockRestore();
        }
    });

    test('LocalSparseHydrator.hydrateAll does not mark allHydrated when a non-tombstoned glyph stays missing', async () => {
        const { LocalSparseHydrator } = require('../js/local-sparse-hydrator');
        const setSparseResidency = jest.fn();
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            listSparseWorkingGlyphIds: () => ['g1'],
            listLiveGlyphDocumentIds: () => ['glyph:g1'],
            isTombstonedGlyphDocument: () => false,
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g1',
            hydrateLocalGlyphsFromSharedWorker: () => [],
            setSparseResidency
        };
        const hydrator = new LocalSparseHydrator({
            coreData: {},
            glyphOrder: ['A', 'B'],
            glyphCatalog: {},
            codepointIndex: {},
            glyphIdByName: new Map([
                ['A', 'g1'],
                ['B', 'g2']
            ]),
            glyphNameById: new Map([
                ['g1', 'A'],
                ['g2', 'B']
            ]),
            fontDeps: { edges: {}, sourceRevision: {} },
            forwardDepsByName: new Map(),
            reverseDepsByName: new Map(),
            isSparse: true
        });

        await hydrator.hydrateAll();
        expect(hydrator.isActive()).toBe(true);
        expect(setSparseResidency).not.toHaveBeenCalled();
    });

    test('CloudPlugin.prepareToSeed hydrates local sparse fonts before reading font JSON', async () => {
        const {
            CloudPlugin
        } = require('../js/filesystem-plugins/plugins/cloud-plugin');
        const order = [];
        const hydrateAllLocalGlyphs = jest.fn(async () => {
            order.push('hydrate');
        });
        window.fontManager = {
            usesLocalSparseHydration: () => true,
            isLocalSparseFont: () => true,
            hydrateAllLocalGlyphs
        };
        const fakeHost = {
            _lastPreparedSeed: null,
            _currentFontJson: jest.fn(() => {
                order.push('readJson');
                return null;
            })
        };

        await CloudPlugin.prototype.prepareToSeed.call(fakeHost);
        expect(hydrateAllLocalGlyphs).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['hydrate', 'readJson']);
    });

    test('GlyphOverviewView.isSparseHiddenSupportGlyph returns false for non-cloud fonts', () => {
        const { GlyphOverviewView } = require('../js/glyph-overview-view');
        const view = Object.create(GlyphOverviewView.prototype);
        view.isGlyphHydrated = () => true;
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            isSparseWorkingGlyphName: () => false
        };

        window.fontManager = {
            getSparseResidencyMode: () => 'full'
        };
        expect(view.isSparseHiddenSupportGlyph('B')).toBe(false);

        window.fontManager = {
            getSparseResidencyMode: () => 'local-owner'
        };
        expect(view.isSparseHiddenSupportGlyph('B')).toBe(false);

        window.fontManager = {
            getSparseResidencyMode: () => 'cloud'
        };
        expect(view.isSparseHiddenSupportGlyph('B')).toBe(true);
    });

    test('LocalSparseHydrator.hydrateAll ignores tombstoned glyphs and still transitions to full', async () => {
        const { LocalSparseHydrator } = require('../js/local-sparse-hydrator');
        const { fontCompilation } = require('../js/font-compilation');
        const unifiedSpy = jest
            .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
            .mockReturnValue(true);
        try {
            const residentDocs = new Set(['glyph:g1']);
            const tombstonedDocs = new Set(['glyph:g2']);
            const hydratedPairs = [];
            let sparse = true;
            const setSparseResidency = jest.fn((active) => {
                sparse = active;
            });

            window.patchSyncEngine = {
                hasSparseWorkingSet: () => sparse,
                listSparseWorkingGlyphIds: () => (sparse ? ['g1'] : []),
                listLiveGlyphDocumentIds: () => [...residentDocs],
                isTombstonedGlyphDocument: (docId) => tombstonedDocs.has(docId),
                hasResidentGlyphDocument: (docId) => residentDocs.has(docId),
                hydrateLocalGlyphsFromSharedWorker: (pairs) => {
                    hydratedPairs.push(...pairs);
                    return pairs.map(({ glyphId }) => {
                        const documentId = `glyph:${glyphId}`;
                        residentDocs.add(documentId);
                        return { documentId, bytes: new Uint8Array([1]) };
                    });
                },
                setSparseResidency
            };
            window.windowSync = {
                broadcastDocumentCatchUpBatch: jest.fn(),
                broadcastSparseResidency: jest.fn()
            };
            window.saveButton = { updateButtonState: jest.fn() };

            const hydrator = new LocalSparseHydrator({
                coreData: {},
                glyphOrder: ['A', 'B', 'C'],
                glyphCatalog: {},
                codepointIndex: {},
                glyphIdByName: new Map([
                    ['A', 'g1'],
                    ['B', 'g2'],
                    ['C', 'g3']
                ]),
                glyphNameById: new Map([
                    ['g1', 'A'],
                    ['g2', 'B'],
                    ['g3', 'C']
                ]),
                fontDeps: { edges: {}, sourceRevision: {} },
                forwardDepsByName: new Map(),
                reverseDepsByName: new Map(),
                isSparse: true
            });

            await hydrator.hydrateAll();
            expect(hydratedPairs.map((p) => p.glyphName)).toEqual(['C']);
            expect(residentDocs.has('glyph:g2')).toBe(false);
            expect(hydrator.isActive()).toBe(false);
            expect(setSparseResidency).toHaveBeenCalledWith(false);
            expect(sparse).toBe(false);
        } finally {
            unifiedSpy.mockRestore();
        }
    });

    test('linked-window hydrateAllLocalGlyphs clears sparse residency once all catalog glyphs are resident', async () => {
        const fontManagerSingleton = require('../js/font-manager').default;
        const proto = Object.getPrototypeOf(fontManagerSingleton);
        const resident = new Set(['A']);
        let sparse = true;
        const setSparseResidency = jest.fn((active) => {
            sparse = active;
        });
        const updateButtonState = jest.fn();

        window.windowRole = { isLinkedWindow: () => true };
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => sparse,
            listLiveCatalogGlyphNames: () => ['A', 'B'],
            setSparseResidency
        };
        window.saveButton = { updateButtonState };

        const fm = Object.create(proto);
        Object.defineProperty(fm, 'currentFont', {
            value: {
                isCloudBacked: () => false,
                fontModel: {
                    findGlyph: (name) => (resident.has(name) ? {} : null)
                }
            },
            configurable: true
        });
        fm.localSparseHydrator = null;
        fm.isHydrationSparse = () => resident.size < 2;
        fm.ensureSparseHydration = jest.fn(async ({ glyphNames }) => {
            for (const name of glyphNames) resident.add(name);
            return glyphNames;
        });

        expect(fm.getSparseResidencyMode()).toBe('local-linked');
        await fm.hydrateAllLocalGlyphs();

        expect(fm.ensureSparseHydration).toHaveBeenCalledWith({
            glyphNames: ['B'],
            purpose: 'ui'
        });
        expect(setSparseResidency).toHaveBeenCalledWith(false);
        expect(sparse).toBe(false);
        expect(fm.getSparseResidencyMode()).toBe('full');
        expect(updateButtonState).toHaveBeenCalled();
    });

    test('WindowSync._applySparseResidency updates saveButton state when sparse flips to false', () => {
        const { WindowSync } = require('../js/window-sync');
        const setSparseResidency = jest.fn();
        const updateButtonState = jest.fn();
        window.saveButton = { updateButtonState };
        const fakeSync = Object.create(WindowSync.prototype);
        fakeSync._bridge = { setSparseResidency };

        fakeSync._applySparseResidency(
            {
                sparse: false,
                workingGlyphIds: [],
                residentGlyphIds: ['g1', 'g2'],
                previewOnly: false
            },
            { unload: false }
        );

        expect(setSparseResidency).toHaveBeenCalledWith(false, []);
        expect(updateButtonState).toHaveBeenCalledTimes(1);
    });

    test('linked-window saveCurrentFontAs hydrates all local glyphs before syncJsonFromModel', async () => {
        const { saveCurrentFontAs } = require('../js/font-files');
        const order = [];
        const hydrateAllLocalGlyphs = jest.fn(async () => {
            order.push('hydrate');
        });
        const syncJsonFromModel = jest.fn(() => {
            order.push('syncJson');
        });
        const writeFile = jest.fn(async () => {
            order.push('writeFile');
        });
        window.patchSyncEngine = { hasSparseWorkingSet: () => true };
        window.fontManager = {
            getSparseResidencyMode: () => 'local-linked',
            isLocalSparseFont: () => false,
            isLinkedLocalSparseFont: () => true,
            usesLocalSparseHydration: () => true,
            hydrateAllLocalGlyphs,
            updateFontDisplay: jest.fn(async () => {}),
            updateDirtyIndicator: jest.fn(async () => {}),
            currentFont: {
                name: 'Fustat',
                path: '/user/Fustat.glyphs',
                isCloudBacked: () => false,
                sourcePlugin: { getId: () => 'memory' },
                syncJsonFromModel,
                babelfontJsonSource: () => JSON.stringify({ glyphs: [] }),
                documentState: freshState(),
                runExclusiveSave: (save) => save()
            }
        };
        const plugin = {
            getId: () => 'memory',
            getAdapter: () => ({ writeFile }),
            afterSave: jest.fn(async () => {})
        };

        await saveCurrentFontAs(plugin, '/Copy.babelfont', { exists: false });

        expect(hydrateAllLocalGlyphs).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['hydrate', 'syncJson', 'writeFile']);
    });

    test('failed Cloud prepareToSeed after hydrateAllLocalGlyphs leaves local font in healthy full mode', async () => {
        const {
            CloudPlugin
        } = require('../js/filesystem-plugins/plugins/cloud-plugin');
        const {
            isPartiallyLoadedFont
        } = require('../js/font-windows/font-formats');
        let sparse = true;
        let hydratorActive = true;
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => sparse,
            setSparseResidency: (active) => {
                sparse = active;
            }
        };
        window.fontManager = {
            currentFont: {
                path: '/user/Fustat.glyphs',
                isCloudBacked: () => false,
                sourcePlugin: { getId: () => 'memory' }
            },
            getSparseResidencyMode: () =>
                hydratorActive ? 'local-owner' : 'full',
            isLocalSparseFont: () => hydratorActive,
            usesLocalSparseHydration: () => hydratorActive,
            hydrateAllLocalGlyphs: jest.fn(async () => {
                hydratorActive = false;
                sparse = false;
            })
        };
        const fakeHost = {
            _lastPreparedSeed: null,
            _currentFontJson: () => ({ glyphs: [] }),
            getSaveAsBlocker: async () => ({
                note: 'Too many glyphs',
                title: 'Cloud save blocked: quota exceeded'
            })
        };

        await expect(
            CloudPlugin.prototype.prepareToSeed.call(fakeHost)
        ).rejects.toThrow('Cloud save blocked: quota exceeded');
        expect(window.fontManager.hydrateAllLocalGlyphs).toHaveBeenCalledTimes(
            1
        );
        expect(sparse).toBe(false);
        expect(isPartiallyLoadedFont()).toBe(false);
    });
});
