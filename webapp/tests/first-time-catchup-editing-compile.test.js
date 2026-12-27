import { jest } from '@jest/globals';
import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { firstTimeHydratedGlyphsAffectEditingSubset } from '../js/change-bridge-init';
import { fontCompilation } from '../js/font-compilation';

function makeGlyph(name, shapes = []) {
    return {
        name,
        category: 'Base',
        codepoints: [],
        exported: true,
        layers: [
            {
                id: 'M1',
                name: 'Regular',
                master: { type: 'DefaultForMaster', master: 'M1' },
                width: 500,
                shapes,
                anchors: [],
                guides: []
            }
        ]
    };
}

describe('First-time glyph catch-up hydration triggers editing font recompile', () => {
    describe('firstTimeHydratedGlyphsAffectEditingSubset', () => {
        test('returns true when a transitive component dependent is in the editing subset', () => {
            const fontModel = {
                collectComponentDependentGlyphs: jest.fn((seeds) => {
                    const set = new Set(seeds);
                    return set.has('fuzz.unexp_helper')
                        ? new Set(['q'])
                        : new Set();
                })
            };
            expect(
                firstTimeHydratedGlyphsAffectEditingSubset(
                    ['fuzz.unexp_helper'],
                    {
                        fontModel,
                        visibleEditingGlyphs: ['a', 'o', 'q']
                    }
                )
            ).toBe(true);
        });

        test('returns true when the newly hydrated glyph itself is in the editing subset', () => {
            const fontModel = {
                collectComponentDependentGlyphs: jest.fn(() => new Set())
            };
            expect(
                firstTimeHydratedGlyphsAffectEditingSubset(['fuzz.new'], {
                    fontModel,
                    visibleEditingGlyphs: ['a', 'fuzz.new']
                })
            ).toBe(true);
        });

        test('returns false for unrelated off-subset glyphs (e.g. overview scroll)', () => {
            const fontModel = {
                collectComponentDependentGlyphs: jest.fn(
                    () => new Set(['other.comp'])
                )
            };
            expect(
                firstTimeHydratedGlyphsAffectEditingSubset(['other.base'], {
                    fontModel,
                    visibleEditingGlyphs: ['a', 'o', 'q']
                })
            ).toBe(false);
        });

        test('falls back to component-dependent presence when visibleEditingGlyphs is empty', () => {
            const withDep = {
                collectComponentDependentGlyphs: jest.fn(() => new Set(['q']))
            };
            const withoutDep = {
                collectComponentDependentGlyphs: jest.fn(() => new Set())
            };
            expect(
                firstTimeHydratedGlyphsAffectEditingSubset(
                    ['fuzz.unexp_helper'],
                    {
                        fontModel: withDep,
                        visibleEditingGlyphs: []
                    }
                )
            ).toBe(true);
            expect(
                firstTimeHydratedGlyphsAffectEditingSubset(['unrelated'], {
                    fontModel: withoutDep,
                    visibleEditingGlyphs: []
                })
            ).toBe(false);
        });
    });

    test('PatchSyncEngine passes firstTimeHydration: true only when describedBefore is null', () => {
        const engine = new PatchSyncEngine('first-time-flag');
        engine.initFromJson({
            upm: 1000,
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [makeGlyph('a')]
        });
        const docIdA = engine.documentIdForPath(['glyphs', 'a']);
        const delta = (() => {
            const d = new Y.Doc();
            d.clientID = 91;
            d.transact(() => d.getMap('glyph').set('production_name', 'a.alt'));
            const bytes = Y.encodeStateAsUpdate(d);
            d.destroy();
            return bytes;
        })();

        const cb = jest.fn();
        engine.setWorkerDocumentReplaceCallback(cb, { lazyState: true });

        engine._notifyCatchUpDocumentApplied(docIdA, delta, null, 'a', false);
        expect(cb).toHaveBeenLastCalledWith(docIdA, new Uint8Array(0), {
            firstTimeHydration: true
        });

        const described = engine._readCatchUpDescription(docIdA);
        expect(described).not.toBeNull();
        engine._notifyCatchUpDocumentApplied(
            docIdA,
            delta,
            described,
            'a',
            false
        );
        expect(cb).toHaveBeenLastCalledWith(docIdA, new Uint8Array(0), {
            firstTimeHydration: false
        });
    });

    test('change-bridge-init schedules an editing recompile when first-time hydrated helper is referenced by an in-subset composite', async () => {
        let capturedCatchUpCallback = null;
        const setCatchUpSpy = jest
            .spyOn(
                PatchSyncEngine.prototype,
                'setCatchUpReconciliationCallback'
            )
            .mockImplementation(function (cb) {
                capturedCatchUpCallback = cb;
            });
        const scheduleReplaceSpy = jest
            .spyOn(fontCompilation, 'scheduleReplaceWorkerDocument')
            .mockImplementation(() => {});
        const awaitReadySpy = jest
            .spyOn(fontCompilation, 'awaitWorkerDocumentReadyForCompile')
            .mockResolvedValue(undefined);

        const originalFontManager = window.fontManager;
        const originalAutoCompile = window.autoCompileManager;
        const originalBridge = window.patchSyncEngine;

        let compileRequestVersion = 1;
        const requestRecompileWithoutDataChange = jest.fn(() => {
            compileRequestVersion += 1;
        });
        const bumpSparseTopologyVersion = jest.fn();
        const forceTrigger = jest.fn(async () => {
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: { fontRevisionKey: compileRequestVersion }
                })
            );
        });
        const mockFontModel = {
            collectComponentDependentGlyphs: jest.fn((seeds) => {
                const s = new Set(seeds);
                return s.has('fuzz.unexp_helper') ? new Set(['q']) : new Set();
            })
        };
        const mockFontManager = {
            currentFont: {
                changeVersion: 1,
                get compileRequestVersion() {
                    return compileRequestVersion;
                },
                fontModel: mockFontModel,
                requestRecompileWithoutDataChange
            },
            editingFont: { compiled: true },
            sparseHydrationState: { kind: 'idle' },
            getLiveVisibleGlyphNames: jest.fn(() => ['a', 'o', 'q']),
            bumpSparseTopologyVersion,
            clearPendingFusedPreviewOverlay: jest.fn(),
            clearEditingCompileContext: jest.fn()
        };
        window.fontManager = mockFontManager;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn(),
            forceTrigger,
            getStatus: jest.fn(() => ({
                isEnabled: true,
                isStartupBlocked: false,
                isCompiling: false,
                isCurrentRequestFailureLatched: false
            }))
        };

        try {
            window.dispatchEvent(
                new CustomEvent('fontModelReady', {
                    detail: {
                        babelfontData: {
                            upm: 1000,
                            masters: [
                                { id: 'M1', name: 'Regular', location: {} }
                            ],
                            glyphs: [
                                makeGlyph('a'),
                                makeGlyph('q'),
                                makeGlyph('fuzz.unexp_helper'),
                                makeGlyph('unrelated')
                            ]
                        },
                        path: 'first-time-catchup-compile-test.babelfont'
                    }
                })
            );

            expect(typeof capturedCatchUpCallback).toBe('function');
            const bridge = window.patchSyncEngine;
            const helperDocId = bridge.documentIdForPath([
                'glyphs',
                'fuzz.unexp_helper'
            ]);
            const unrelatedDocId = bridge.documentIdForPath([
                'glyphs',
                'unrelated'
            ]);
            const makeEvent = (documentId, glyphName, firstTimeHydration) => ({
                documentId,
                kind: 'glyph',
                update: new Uint8Array(0),
                firstTimeHydration,
                topology: {
                    glyphAdded: firstTimeHydration ? [glyphName] : [],
                    glyphRemoved: [],
                    glyphOrderChanged: false,
                    layoutKeysChanged: []
                },
                affectedGlyphNames: [glyphName],
                pythonRebasePaths: [],
                committedEntries: [],
                fromCollaborator: false
            });

            // 1. First-time hydration of an in-subset composite's helper MUST recompile.
            capturedCatchUpCallback(
                makeEvent(helperDocId, 'fuzz.unexp_helper', true)
            );
            await new Promise((r) => setTimeout(r, 20));
            expect(bumpSparseTopologyVersion).toHaveBeenCalledTimes(1);
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
            expect(forceTrigger).toHaveBeenCalledTimes(1);

            // 2. First-time hydration of an unrelated off-subset glyph MUST NOT recompile.
            capturedCatchUpCallback(
                makeEvent(unrelatedDocId, 'unrelated', true)
            );
            await new Promise((r) => setTimeout(r, 20));
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);

            // 3. First-time hydration while sparseHydrationState is 'hydrating' MUST NOT double-compile.
            mockFontManager.sparseHydrationState = { kind: 'hydrating' };
            capturedCatchUpCallback(
                makeEvent(helperDocId, 'fuzz.unexp_helper', true)
            );
            await new Promise((r) => setTimeout(r, 20));
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);

            // 4. Already-resident catch-up (firstTimeHydration: false) MUST NOT duplicate compile.
            mockFontManager.sparseHydrationState = { kind: 'idle' };
            capturedCatchUpCallback(
                makeEvent(helperDocId, 'fuzz.unexp_helper', false)
            );
            await new Promise((r) => setTimeout(r, 20));
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        } finally {
            setCatchUpSpy.mockRestore();
            scheduleReplaceSpy.mockRestore();
            awaitReadySpy.mockRestore();
            window.fontManager = originalFontManager;
            window.autoCompileManager = originalAutoCompile;
            window.patchSyncEngine = originalBridge;
        }
    });
});
