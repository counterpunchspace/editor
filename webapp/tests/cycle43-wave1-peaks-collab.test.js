import { collectAddedComponentReferencesForSparseTopology } from '../js/committed-change-policy';
import {
    CloudPlugin,
    CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT
} from '../js/filesystem-plugins/plugins/cloud-plugin';

describe('Cycle 43 Wave 1 — Pure-TS Final Commit Peak Pass', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('PM-350: collectAddedComponentReferencesForSparseTopology', () => {
        test('returns [] for outline, width, component removal, and isolated glyph-root add/remove', () => {
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    {
                        op: 'replace',
                        path: 'glyphs.a:layers.M1.width',
                        oldValue: 500,
                        newValue: 520
                    },
                    {
                        op: 'remove',
                        path: 'glyphs.agrave:layers.M1.shapes.1',
                        oldValue: { Component: { reference: 'gravecomb' } },
                        newValue: undefined
                    },
                    {
                        op: 'add',
                        path: 'glyphs.newGlyph',
                        newValue: { name: 'newGlyph', layers: [] }
                    },
                    {
                        op: 'remove',
                        path: 'glyphs.oldGlyph',
                        oldValue: { name: 'oldGlyph', layers: [] }
                    }
                ])
            ).toEqual([]);
        });

        test('extracts deduplicated newly added component references across shape, array, drawing-snapshot, leaf reference, and glyph-add forms', () => {
            const refs = collectAddedComponentReferencesForSparseTopology([
                {
                    op: 'add',
                    path: 'glyphs.agrave:layers.M1.shapes.0',
                    oldValue: undefined,
                    newValue: { Component: { reference: 'a' } }
                },
                {
                    op: 'replace',
                    path: 'glyphs.aacute:layers.M1.shapes',
                    oldValue: [{ Component: { reference: 'a' } }],
                    newValue: [
                        { Component: { reference: 'a' } },
                        { Component: { reference: 'acutecomb' } }
                    ]
                },
                {
                    op: 'replace',
                    path: 'glyphs.adieresis:layers.M1',
                    oldValue: {
                        id: 'M1',
                        shapes: [{ Component: { reference: 'a' } }]
                    },
                    newValue: {
                        id: 'M1',
                        shapes: [
                            { Component: { reference: 'a' } },
                            { Component: { reference: 'dieresiscomb' } }
                        ]
                    }
                },
                {
                    op: 'replace',
                    path: 'glyphs.atilde:layers.M1.shapes.1.reference',
                    oldValue: 'gravecomb',
                    newValue: 'tildecomb'
                },
                {
                    op: 'add',
                    path: 'glyphs.aring',
                    newValue: {
                        name: 'aring',
                        layers: [
                            {
                                id: 'M1',
                                shapes: [
                                    { Component: { reference: 'a' } },
                                    { Component: { reference: 'ringcomb' } }
                                ]
                            }
                        ]
                    }
                }
            ]);
            expect(refs).toEqual([
                'a',
                'acutecomb',
                'dieresiscomb',
                'tildecomb',
                'ringcomb'
            ]);
        });

        test('returns null for topology-invalidating metadata or opaque component payloads', () => {
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    {
                        op: 'replace',
                        path: 'features',
                        oldValue: '',
                        newValue: 'a'
                    }
                ])
            ).toBeNull();
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    { op: 'add', path: 'axes.0', newValue: { tag: 'wght' } }
                ])
            ).toBeNull();
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    { op: 'replace', path: 'masters.0.name', newValue: 'Bold' }
                ])
            ).toBeNull();
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    {
                        op: 'replace',
                        path: 'glyphs.a:codepoints',
                        oldValue: [97],
                        newValue: [97, 65]
                    }
                ])
            ).toBeNull();
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    {
                        op: 'replace',
                        path: 'glyphs.a:exported',
                        oldValue: true,
                        newValue: false
                    }
                ])
            ).toBeNull();
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    {
                        op: 'replace',
                        path: 'glyphs.agrave:layers.M1.shapes.0',
                        oldValue: undefined,
                        newValue: '[summarized]'
                    }
                ])
            ).toBeNull();
            expect(
                collectAddedComponentReferencesForSparseTopology([
                    {
                        op: 'replace',
                        path: 'glyphs.agrave:layers.M1.shapes.0.Component',
                        oldValue: undefined,
                        newValue: '[summarized]'
                    }
                ])
            ).toBeNull();
        });
    });

    describe('PM-351: CloudPlugin.ensureSparseHydration event gating', () => {
        test('does not dispatch fontModelSync or cloudSparseResidencyChanged when residency did not change', async () => {
            const plugin = Object.create(CloudPlugin.prototype);
            plugin._activeAssetId = 'asset-1';
            plugin._hydrationGeneration = 1;
            plugin._overviewHydrationState = { kind: 'idle' };
            plugin._glyphNamesAwaitingEdit = new Set();
            plugin._lastOverviewHydrationChangedResidency = null;
            plugin._hydrateOverviewGlyphs = jest.fn(async () => {
                plugin._lastOverviewHydrationChangedResidency = false;
                return ['a'];
            });

            const syncEvents = [];
            const residencyEvents = [];
            const onSync = () => syncEvents.push(1);
            const onResidency = () => residencyEvents.push(1);
            window.addEventListener('fontModelSync', onSync);
            window.addEventListener(
                CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
                onResidency
            );
            try {
                const result = await plugin.ensureSparseHydration({
                    glyphNames: ['a'],
                    purpose: 'compile'
                });
                expect(result).toEqual(['a']);
                expect(syncEvents).toHaveLength(0);
                expect(residencyEvents).toHaveLength(0);
            } finally {
                window.removeEventListener('fontModelSync', onSync);
                window.removeEventListener(
                    CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
                    onResidency
                );
            }
        });

        test('dispatches fontModelSync and cloudSparseResidencyChanged when residency changed', async () => {
            const plugin = Object.create(CloudPlugin.prototype);
            plugin._activeAssetId = 'asset-1';
            plugin._hydrationGeneration = 1;
            plugin._overviewHydrationState = { kind: 'idle' };
            plugin._glyphNamesAwaitingEdit = new Set();
            plugin._lastOverviewHydrationChangedResidency = null;
            plugin._hydrateOverviewGlyphs = jest.fn(async () => {
                plugin._lastOverviewHydrationChangedResidency = true;
                return ['a', 'b'];
            });

            const syncEvents = [];
            const residencyEvents = [];
            const onSync = () => syncEvents.push(1);
            const onResidency = () => residencyEvents.push(1);
            window.addEventListener('fontModelSync', onSync);
            window.addEventListener(
                CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
                onResidency
            );
            try {
                const result = await plugin.ensureSparseHydration({
                    glyphNames: ['a', 'b'],
                    purpose: 'ui'
                });
                expect(result).toEqual(['a', 'b']);
                expect(syncEvents).toHaveLength(1);
                expect(residencyEvents).toHaveLength(1);
            } finally {
                window.removeEventListener('fontModelSync', onSync);
                window.removeEventListener(
                    CLOUD_SPARSE_RESIDENCY_CHANGED_EVENT,
                    onResidency
                );
            }
        });
    });
});
