/**
 * Cycle 44 — Pure-TS L1 glyph-delete peak pass unit tests (PM-353, PM-354, PM-355).
 */

const fontManager = require('../js/font-manager').default;
const {
    shouldBumpSparseTopologyVersionForWorkerUpdate,
    entriesTouchOnlyGlyphsOrGlyphOrder
} = require('../js/change-bridge-init');
const { applyGlyphDeleteUiContext } = require('../js/delete-glyphs-ui-context');

describe('Cycle 44 — L1 glyph-delete peak pass', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('PM-353: FontManager.getGlyphResidency & shouldBumpSparseTopologyVersionForWorkerUpdate', () => {
        const origBridge = window.patchSyncEngine;

        afterEach(() => {
            window.patchSyncEngine = origBridge;
        });

        test('getGlyphResidency filters locally emptied/deleted tokens and catalog entries so local glyph-delete never triggers phantom sparse mode', () => {
            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm._sparseTopologyVersion = 0;
            fm._sparseHydrationSetVersion = 0;
            fm._glyphResidencyCache = null;
            fm._catalogCountCache = null;
            const glyphs = {
                a: { name: 'a', layers: [] }
            };
            const fontModel = {
                topologyVersion: 1,
                glyphs,
                get glyphCount() {
                    return Object.keys(glyphs).length;
                }
            };
            Object.defineProperty(fm, 'currentFont', {
                configurable: true,
                value: {
                    fontModel,
                    babelfontData: {
                        glyphs,
                        glyphCatalog: {
                            idA: { name: 'a', deleted: false },
                            idDeleted: { name: 'b', deleted: false }
                        }
                    }
                }
            });
            jest.spyOn(fm, 'getHydratedGlyphNames').mockReturnValue(['a']);

            window.patchSyncEngine = {
                isDeletedGlyphDocument: (docId) => docId === 'glyph:idDeleted',
                isEmptyGlyphDocument: () => false,
                listGlyphRevisionTokens: () => [
                    { glyphId: 'idA', revision: '1' },
                    { glyphId: 'idDeleted', revision: '2' }
                ],
                fontMap: new Map([['glyphOrder', ['a']]])
            };

            const res1 = fm.getGlyphResidency();
            expect(res1).toEqual({ resident: 1, total: 1 });
            expect(fm.isHydrationSparse()).toBe(false);

            // Also verify locally emptied shard (before tombstone projection)
            window.patchSyncEngine = {
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: (docId) => docId === 'glyph:idDeleted',
                listGlyphRevisionTokens: () => [
                    { glyphId: 'idA', revision: '1' },
                    { glyphId: 'idDeleted', revision: '2' }
                ],
                fontMap: new Map([['glyphOrder', ['a']]])
            };
            fm._glyphResidencyCache = null;

            const res2 = fm.getGlyphResidency();
            expect(res2).toEqual({ resident: 1, total: 1 });
            expect(fm.isHydrationSparse()).toBe(false);
        });

        test('getGlyphResidency preserves genuine sparse invariant (total > resident) for unloaded glyphs', () => {
            const fm = Object.create(Object.getPrototypeOf(fontManager));
            fm._sparseTopologyVersion = 0;
            fm._sparseHydrationSetVersion = 0;
            fm._glyphResidencyCache = null;
            fm._catalogCountCache = null;
            const glyphs = {
                a: { name: 'a', layers: [] }
            };
            const fontModel = {
                topologyVersion: 1,
                glyphs,
                glyphCount: 1
            };
            Object.defineProperty(fm, 'currentFont', {
                configurable: true,
                value: {
                    fontModel,
                    babelfontData: {
                        glyphs,
                        glyphCatalog: {
                            idA: { name: 'a', deleted: false },
                            idUnloaded: { name: 'b', deleted: false }
                        }
                    }
                }
            });
            jest.spyOn(fm, 'getHydratedGlyphNames').mockReturnValue(['a']);

            // Genuine sparse room: idUnloaded is NOT held locally, so both
            // isDeletedGlyphDocument and isEmptyGlyphDocument return false.
            window.patchSyncEngine = {
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: () => false,
                listGlyphRevisionTokens: () => [
                    { glyphId: 'idA', revision: '1' },
                    { glyphId: 'idUnloaded', revision: '2' }
                ],
                fontMap: new Map([['glyphOrder', ['a', 'b']]])
            };

            const res = fm.getGlyphResidency();
            expect(res).toEqual({ resident: 1, total: 2 });
            expect(fm.isHydrationSparse()).toBe(true);
        });

        test('shouldBumpSparseTopologyVersionForWorkerUpdate skips bump for local pure glyph-delete + glyphOrder', () => {
            const bridge = { hasSparseWorkingSet: () => false };

            // Single-shard or combined entries: glyph-root remove + glyphOrder
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [
                        { path: 'glyphs.foo', op: 'remove' },
                        { path: 'glyphOrder', op: 'set' }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(false);

            // Multi-shard font-core synthetic glyphOrder entry
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [{ path: 'glyphOrder', op: 'set' }],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: [
                        'top-level:glyphOrder',
                        'cache-neutral'
                    ]
                })
            ).toBe(false);
        });

        test('shouldBumpSparseTopologyVersionForWorkerUpdate still bumps for remote deletes, renames, feature edits, and glyph adds with glyphOrder', () => {
            const bridge = { hasSparseWorkingSet: () => false };

            // Remote delete must still bump
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [
                        { path: 'glyphs.foo', op: 'remove' },
                        { path: 'glyphOrder', op: 'set' }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'remote',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(true);

            // Glyph rename must still bump
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [{ path: 'glyphOrder', op: 'set' }],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 1,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(true);

            // Feature-code edit must still bump
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [{ path: 'glyphOrder', op: 'set' }],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: [
                        'top-level:glyphOrder',
                        'feature-code'
                    ]
                })
            ).toBe(true);

            // PM-17: Local pure glyph-add + glyphOrder with 0 unloaded component refs skips bump
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [
                        { path: 'glyphs.bar', op: 'add' },
                        { path: 'glyphOrder', op: 'set' }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(false);

            // Local glyph-add with an unloaded component ref must still bump
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [
                        {
                            path: 'glyphs.bar',
                            op: 'add',
                            newValue: {
                                name: 'bar',
                                layers: [
                                    {
                                        id: 'M1',
                                        shapes: [
                                            {
                                                Component: {
                                                    reference: 'missing'
                                                }
                                            }
                                        ]
                                    }
                                ]
                            }
                        },
                        { path: 'glyphOrder', op: 'set' }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(true);

            // Remote glyph-add + glyphOrder must still bump
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font-core',
                    changeLogEntries: [
                        { path: 'glyphs.bar', op: 'add' },
                        { path: 'glyphOrder', op: 'set' }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'remote',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(true);
        });
    });

    describe('PM-354: applyGlyphDeleteUiContext skips text-run reshape and UI refresh for unrelated glyphs', () => {
        const origCanvas = window.glyphCanvas;
        const origStateManager = window.stateManager;

        afterEach(() => {
            window.glyphCanvas = origCanvas;
            window.stateManager = origStateManager;
        });

        function setupCanvas(overrides = {}) {
            const shapeText = jest.fn();
            const call = jest.fn();
            const doUIUpdateAsync = jest.fn();
            const exitGlyphEditMode = jest.fn();
            window.stateManager = {
                editor_glyph_stack: overrides.glyphStack ?? ''
            };
            window.glyphCanvas = {
                exitGlyphEditMode,
                doUIUpdateAsync,
                textRunEditor: {
                    textBuffer: overrides.textBuffer ?? 'ab',
                    glyphNameBuffer: overrides.glyphNameBuffer ?? ['a', 'b'],
                    shapeText,
                    call
                },
                outlineEditor: {
                    active: overrides.active ?? true,
                    currentGlyphName: overrides.currentGlyphName ?? 'a',
                    glyphStack: overrides.glyphStack ?? 'a@M1'
                }
            };
            return { shapeText, call, doUIUpdateAsync, exitGlyphEditMode };
        }

        test('skips shapeText, textchanged, and doUIUpdateAsync when deleted glyph and codepoints are absent from text run and stack', () => {
            const spies = setupCanvas();
            applyGlyphDeleteUiContext(
                new Set(['z']),
                new Map([['z', [0x007a]]])
            );
            expect(spies.exitGlyphEditMode).not.toHaveBeenCalled();
            expect(spies.shapeText).not.toHaveBeenCalled();
            expect(spies.call).not.toHaveBeenCalled();
            expect(spies.doUIUpdateAsync).not.toHaveBeenCalled();
        });

        test('runs shapeText, textchanged, and doUIUpdateAsync when deleted glyph is in glyphNameBuffer', () => {
            const spies = setupCanvas();
            applyGlyphDeleteUiContext(new Set(['b']), new Map());
            expect(spies.exitGlyphEditMode).not.toHaveBeenCalled();
            expect(spies.shapeText).toHaveBeenCalledTimes(1);
            expect(spies.call).toHaveBeenCalledWith('textchanged', {
                programmatic: true
            });
            expect(spies.doUIUpdateAsync).toHaveBeenCalledTimes(1);
        });

        test('runs shapeText, textchanged, and doUIUpdateAsync when deleted glyph codepoint is in textBuffer', () => {
            const spies = setupCanvas({
                textBuffer: 'a\u00e9',
                glyphNameBuffer: ['a', '.notdef']
            });
            applyGlyphDeleteUiContext(
                new Set(['eacute']),
                new Map([['eacute', [0x00e9]]])
            );
            expect(spies.shapeText).toHaveBeenCalledTimes(1);
            expect(spies.call).toHaveBeenCalledWith('textchanged', {
                programmatic: true
            });
            expect(spies.doUIUpdateAsync).toHaveBeenCalledTimes(1);
        });

        test('exits edit mode, clears stack, and refreshes when deleted glyph is in active editor stack', () => {
            const spies = setupCanvas({
                textBuffer: 'x',
                glyphNameBuffer: ['x'],
                active: true,
                currentGlyphName: 'a',
                glyphStack: 'a@M1>acute@M1'
            });
            applyGlyphDeleteUiContext(new Set(['acute']), new Map());
            expect(spies.exitGlyphEditMode).toHaveBeenCalledTimes(1);
            expect(window.glyphCanvas.outlineEditor.glyphStack).toBe('');
            expect(window.stateManager.editor_glyph_stack).toBe('');
            expect(spies.shapeText).toHaveBeenCalledTimes(1);
            expect(spies.doUIUpdateAsync).toHaveBeenCalledTimes(1);
        });
    });

    describe('PM-355: entriesTouchOnlyGlyphsOrGlyphOrder allows off-subset glyph-delete/glyph-add to skip layer fetch', () => {
        test('returns true for glyph entries plus glyphOrder', () => {
            expect(
                entriesTouchOnlyGlyphsOrGlyphOrder([
                    { path: 'glyphs.foo', op: 'remove' },
                    { path: 'glyphOrder', op: 'set' }
                ])
            ).toBe(true);
            expect(
                entriesTouchOnlyGlyphsOrGlyphOrder([
                    { path: 'glyphs.bar', op: 'add' },
                    { path: 'glyphOrder.3', op: 'add' }
                ])
            ).toBe(true);
            expect(
                entriesTouchOnlyGlyphsOrGlyphOrder([
                    {
                        path: 'font-core',
                        semanticChangeLogEntries: [
                            { path: 'glyphs.foo', op: 'remove' },
                            { path: 'glyphOrder', op: 'set' }
                        ]
                    }
                ])
            ).toBe(true);
        });

        test('returns false for renames, non-glyphOrder metadata, or empty entries', () => {
            expect(entriesTouchOnlyGlyphsOrGlyphOrder([])).toBe(false);
            expect(
                entriesTouchOnlyGlyphsOrGlyphOrder([
                    {
                        path: 'glyphs.foo',
                        op: 'set',
                        glyphRenames: [{ from: 'foo', to: 'bar' }]
                    }
                ])
            ).toBe(false);
            expect(
                entriesTouchOnlyGlyphsOrGlyphOrder([
                    { path: 'glyphs.foo', op: 'remove' },
                    { path: 'features', op: 'set' }
                ])
            ).toBe(false);
            expect(
                entriesTouchOnlyGlyphsOrGlyphOrder([
                    { path: 'masters.M1.kerning.A:V', op: 'remove' }
                ])
            ).toBe(false);
        });
    });
});
