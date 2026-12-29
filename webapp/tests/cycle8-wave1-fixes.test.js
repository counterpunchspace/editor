jest.mock('../js/rust-kernel', () => ({
    isWasmSharedMemoryUnifiedMode: jest.fn(() => true),
    getWasmSharedMemory: jest.fn(() => null)
}));

jest.mock('../js/rust-doc-store', () => ({
    ...jest.requireActual('../js/rust-doc-store'),
    publishRustDocToSharedActiveFont: jest.fn()
}));

const fontManagerModule = require('../js/font-manager');
const { fontCompilation } = require('../js/font-compilation');
const {
    planFeatureAwareSuffixRenames
} = require('../js/skills/feature-code-reader');

describe('Cycle 8 Wave 1 Fixes', () => {
    describe('PM-61: monotonic _syncSharedFontPostedSeq guards isPostedSyncSharedFont', () => {
        test('forwardWorkerYjsUpdate requires postedSeqAfter > postedSeqBefore for isPostedSyncSharedFont', async () => {
            const fm = fontManagerModule.default || window.fontManager;
            let seq = 10;
            const seqSpy = jest
                .spyOn(fontCompilation, 'getSyncSharedFontPostedSeq')
                .mockImplementation(() => seq);
            const canPipeSpy = jest
                .spyOn(fontCompilation, 'canPipelineBehindPostedSyncSharedFont')
                .mockReturnValue(true);
            const trackSpy = jest
                .spyOn(fm, 'trackWorkerCacheUpdate')
                .mockImplementation((p) => p);
            const internalSpy = jest
                .spyOn(fm, 'forwardWorkerYjsUpdateInternal')
                .mockImplementationOnce(async () => {
                    // Does NOT advance posted seq (e.g. queued or non-syncSharedFont path)
                    return true;
                })
                .mockImplementationOnce(async () => {
                    // Advances posted seq synchronously before returning
                    seq += 1;
                    return true;
                });

            try {
                await fm.forwardWorkerYjsUpdate(new Uint8Array([1]), ['a']);
                expect(trackSpy).toHaveBeenLastCalledWith(expect.any(Promise), {
                    isPostedSyncSharedFont: false
                });

                await fm.forwardWorkerYjsUpdate(new Uint8Array([2]), ['a']);
                expect(trackSpy).toHaveBeenLastCalledWith(expect.any(Promise), {
                    isPostedSyncSharedFont: true
                });
            } finally {
                seqSpy.mockRestore();
                canPipeSpy.mockRestore();
                trackSpy.mockRestore();
                internalSpy.mockRestore();
            }
        });

        test('FontCompilation.syncSharedFont increments getSyncSharedFontPostedSeq synchronously when posting', async () => {
            const prevInitialized = fontCompilation.isInitialized;
            const prevWorker = fontCompilation.worker;
            const handleSpy = jest
                .spyOn(fontCompilation, 'getActiveRustDocHandle')
                .mockReturnValue(1);
            const unifiedSpy = jest
                .spyOn(fontCompilation, 'isSharedMemoryUnifiedMode')
                .mockReturnValue(true);
            const sendSpy = jest
                .spyOn(fontCompilation, 'sendMessage')
                .mockResolvedValue({ ok: true });
            try {
                fontCompilation.isInitialized = true;
                fontCompilation.worker = {};
                const before = fontCompilation.getSyncSharedFontPostedSeq();
                const promise = fontCompilation.syncSharedFont({
                    changedGlyphs: ['a'],
                    metaChanged: false
                });
                const immediatelyAfterCall =
                    fontCompilation.getSyncSharedFontPostedSeq();
                expect(immediatelyAfterCall).toBe(before + 1);
                await promise;
            } finally {
                fontCompilation.isInitialized = prevInitialized;
                fontCompilation.worker = prevWorker;
                handleSpy.mockRestore();
                unifiedSpy.mockRestore();
                sendSpy.mockRestore();
            }
        });
    });

    describe('PM-62: planFeatureAwareSuffixRenames records all locl tags and bases before filtering', () => {
        test('skips dst targeted by both a known and an unknown locl tag', () => {
            const features = {
                features: [
                    [
                        'locl',
                        {
                            code: `
script cyrl;
language SRB;
sub be-cy by be-cy.alt;
language XXX;
sub be-cy by be-cy.alt;
`
                        }
                    ]
                ],
                prefixes: []
            };
            const renames = planFeatureAwareSuffixRenames(
                features,
                new Set(['be-cy', 'be-cy.alt']),
                new Set(['be-cy'])
            );
            expect(renames.has('be-cy.alt')).toBe(false);
        });

        test('skips dst targeted by multiple base glyphs under the same known locl tag', () => {
            const features = {
                features: [
                    [
                        'locl',
                        {
                            code: `
script cyrl;
language SRB;
sub be-cy by shared.alt;
sub ghe-cy by shared.alt;
`
                        }
                    ]
                ],
                prefixes: []
            };
            const renames = planFeatureAwareSuffixRenames(
                features,
                new Set(['be-cy', 'ghe-cy', 'shared.alt']),
                new Set(['be-cy', 'ghe-cy'])
            );
            expect(renames.has('shared.alt')).toBe(false);
        });

        test('renames dst when unambiguously targeted by one known locl tag and one base', () => {
            const features = {
                features: [
                    [
                        'locl',
                        {
                            code: `
script cyrl;
language SRB;
sub be-cy by be-cy.alt;
`
                        }
                    ]
                ],
                prefixes: []
            };
            const renames = planFeatureAwareSuffixRenames(
                features,
                new Set(['be-cy', 'be-cy.alt']),
                new Set(['be-cy'])
            );
            expect(renames.get('be-cy.alt')).toBe('be-cy.loclSRB');
        });
    });

    describe('PM-64: cached getGlyphResidency and changeVersion-independent constrainSubsetToHydratedGlyphs', () => {
        test('getGlyphResidency reads yGlyphOrder.length directly and caches across visual edits', () => {
            const fm = fontManagerModule.default || window.fontManager;
            const prevBridge = window.patchSyncEngine;
            const toArraySpy = jest.fn(() => ['a', 'b', 'c']);
            const fakeFontModel = {
                topologyVersion: 3,
                glyphs: [{ name: 'a' }, { name: 'b' }]
            };
            const fakeCurrentFont = {
                documentState: { changeVersion: 1 },
                fontModel: fakeFontModel,
                babelfontData: {}
            };
            const currentFontSpy = jest
                .spyOn(fm, 'currentFont', 'get')
                .mockReturnValue(fakeCurrentFont);
            const hydratedSpy = jest.spyOn(fm, 'getHydratedGlyphNames');
            try {
                window.patchSyncEngine = {
                    listGlyphRevisionTokens: () => [],
                    fontMap: {
                        get: (key) =>
                            key === 'glyphOrder'
                                ? { length: 5, toArray: toArraySpy }
                                : undefined
                    }
                };
                fm.bumpSparseTopologyVersion();

                const first = fm.getGlyphResidency();
                expect(first).toEqual({ resident: 2, total: 5 });
                expect(toArraySpy).not.toHaveBeenCalled();
                expect(hydratedSpy).toHaveBeenCalledTimes(1);

                // Visual edit bumps changeVersion only — must still hit cache.
                fakeCurrentFont.documentState.changeVersion = 2;
                const second = fm.getGlyphResidency();
                expect(second).toEqual({ resident: 2, total: 5 });
                expect(hydratedSpy).toHaveBeenCalledTimes(1);

                // Topology bump invalidates the cache.
                fm.bumpSparseTopologyVersion();
                const third = fm.getGlyphResidency();
                expect(third).toEqual({ resident: 2, total: 5 });
                expect(hydratedSpy).toHaveBeenCalledTimes(2);
            } finally {
                hydratedSpy.mockRestore();
                currentFontSpy.mockRestore();
                window.patchSyncEngine = prevBridge;
                fm.bumpSparseTopologyVersion();
            }
        });

        test('constrainSubsetToHydratedGlyphs hits cache before getHydratedGlyphNames across changeVersion bumps', () => {
            const fm = fontManagerModule.default || window.fontManager;
            const prevBridge = window.patchSyncEngine;
            const fakeFontModel = {
                topologyVersion: 7,
                glyphs: [{ name: '.notdef' }, { name: 'a' }, { name: 'b' }],
                findGlyph: (name) =>
                    fakeFontModel.glyphs.find((g) => g.name === name) || null
            };
            const fakeCurrentFont = {
                documentState: { changeVersion: 10 },
                fontModel: fakeFontModel,
                babelfontData: {}
            };
            const currentFontSpy = jest
                .spyOn(fm, 'currentFont', 'get')
                .mockReturnValue(fakeCurrentFont);
            const hydratedSpy = jest.spyOn(fm, 'getHydratedGlyphNames');
            try {
                window.patchSyncEngine = {
                    listGlyphRevisionTokens: () => [],
                    fontMap: { get: () => undefined }
                };
                fm.bumpSparseTopologyVersion();

                // Warm residency cache first, then measure constrainSubsetToHydratedGlyphs.
                fm.getGlyphResidency();
                hydratedSpy.mockClear();

                const first = fm.constrainSubsetToHydratedGlyphs([
                    'a',
                    'missing'
                ]);
                expect(first).toEqual(['a']);
                expect(hydratedSpy).toHaveBeenCalledTimes(1);

                // Visual edit bumps changeVersion — constrainSubsetToHydratedGlyphs
                // must hit _constrainedSubsetCache BEFORE calling getHydratedGlyphNames().
                fakeCurrentFont.documentState.changeVersion = 11;
                const second = fm.constrainSubsetToHydratedGlyphs([
                    'a',
                    'missing'
                ]);
                expect(second).toEqual(['a']);
                expect(hydratedSpy).toHaveBeenCalledTimes(1);

                // Topology bump invalidates cache.
                fm.bumpSparseTopologyVersion();
                fm.getGlyphResidency();
                hydratedSpy.mockClear();
                const third = fm.constrainSubsetToHydratedGlyphs([
                    'a',
                    'missing'
                ]);
                expect(third).toEqual(['a']);
                expect(hydratedSpy).toHaveBeenCalledTimes(1);
            } finally {
                hydratedSpy.mockRestore();
                currentFontSpy.mockRestore();
                window.patchSyncEngine = prevBridge;
                fm.bumpSparseTopologyVersion();
            }
        });
    });
});
