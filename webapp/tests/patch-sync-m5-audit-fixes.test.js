const Y = require('yjs');
const {
    deleteYPath,
    getYPath,
    jsonToYDoc,
    yDocToJson
} = require('../js/change-bridge-ydoc');
const {
    createLogEntry,
    getPathSegments,
    isEditorOwnedFontPath,
    isSidebearingKeyMetadataPath,
    isStationKerningPath,
    joinPathWithGlyphSeparator
} = require('../js/change-log');
const {
    shouldInvalidateLayoutClosureForCommittedEntries
} = require('../js/change-bridge-init');
const {
    computeDrawingRecompositionClosure
} = require('../js/recomposition-closure');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    LAYOUT_MAP_KEY
} = require('../js/filesystem-plugins/cloud-room-layout');
const { Font, withSuppressedModelRecording } = require('../js/babelfont-model');

function makeMinimalFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: {},
                kerning_rtl: {}
            }
        ],
        instances: [],
        first_kern_groups: {
            A: ['A', 'Aacute'],
            O: ['O', 'Oacute']
        },
        second_kern_groups: {
            V: ['V', 'W']
        },
        features: {
            classes: { upper: ['A', 'O'] },
            prefixes: { p1: '# prefix' },
            features: [
                ['kern', 'pos A V -50;'],
                ['liga', 'sub f i by fi;']
            ]
        },
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                codepoints: [65, 97],
                layers: [
                    {
                        id: 'L1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [
                            { id: 'anc-1', name: 'top', x: 300, y: 700 },
                            { id: 'anc-2', name: 'bottom', x: 300, y: 0 }
                        ],
                        guides: [
                            {
                                id: 'g-1',
                                pos: [0, 500, 0],
                                name: 'mid'
                            },
                            {
                                id: 'g-2',
                                pos: [0, 200, 0],
                                name: 'low'
                            }
                        ]
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 5 sync & model audit fixes', () => {
    test('deleteYPath removes entries from membership dicts, codepoints, and features', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFontJson(), fontMap);

        // Delete a whole kerning group
        deleteYPath(fontMap, ['first_kern_groups', 'A']);
        expect(getYPath(fontMap, ['first_kern_groups'])).toEqual({
            O: ['O', 'Oacute']
        });

        // Delete a single glyph from a kerning group by index
        deleteYPath(fontMap, ['second_kern_groups', 'V', 0]);
        expect(getYPath(fontMap, ['second_kern_groups', 'V'])).toEqual(['W']);

        // Delete a codepoint by index
        deleteYPath(fontMap, ['glyphs', 'A', 'codepoints', 0]);
        expect(getYPath(fontMap, ['glyphs', 'A', 'codepoints'])).toEqual([97]);

        // Delete a key inside features (which holds featuresById)
        deleteYPath(fontMap, ['features', 'classes']);
        const afterClasses = yDocToJson(fontMap);
        expect(afterClasses.features.classes).toBeUndefined();
        expect(afterClasses.features.prefixes).toEqual({ p1: '# prefix' });

        // Delete the indexed features list itself
        deleteYPath(fontMap, ['features', 'features']);
        const afterFeatures = yDocToJson(fontMap);
        expect(afterFeatures.features.features).toBeUndefined();
    });

    test('shouldInvalidateLayoutClosureForCommittedEntries detects colon-separated :shapes. and shapeDataById component references', () => {
        const baseFields = {
            timestamp: 1,
            windowId: 'w1',
            windowRoleLabel: 'Main',
            transactionLabel: 'Swap component',
            transactionId: 1,
            op: 'set',
            oldValue: 'a',
            newValue: 'b'
        };

        const shapesRefEntry = createLogEntry({
            ...baseFields,
            path: joinPathWithGlyphSeparator([
                'glyphs',
                'adieresis',
                'layers',
                'L1',
                'shapes',
                0,
                'reference'
            ])
        });
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([shapesRefEntry])
        ).toBe(true);

        const shapeDataRefEntry = createLogEntry({
            ...baseFields,
            path: joinPathWithGlyphSeparator([
                'glyphs',
                'adieresis',
                'layers',
                'L1',
                'shapeDataById',
                'shape-1',
                'reference'
            ])
        });
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([
                shapeDataRefEntry
            ])
        ).toBe(true);

        const nonRefShapeEntry = createLogEntry({
            ...baseFields,
            path: joinPathWithGlyphSeparator([
                'glyphs',
                'adieresis',
                'layers',
                'L1',
                'shapes',
                0,
                'transform',
                'translation'
            ]),
            oldValue: [0, 0],
            newValue: [10, 0]
        });
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([nonRefShapeEntry])
        ).toBe(false);
    });

    test('collaborator overlap blocks cross-representation and *Order keyed-pair edits while keeping same-representation disjoint IDs unblocked', () => {
        const makeEngineWithLocalAnchorEdit = (localPath, collabPath) => {
            const engine = new PatchSyncEngine('w-local');
            engine.initFromJson(makeMinimalFontJson());
            engine._appendChangeLogEntry(
                createLogEntry({
                    timestamp: 1,
                    windowId: 'w-local',
                    windowRoleLabel: 'Main',
                    transactionLabel: 'Edit',
                    transactionId: 1,
                    op: 'set',
                    path: localPath,
                    oldValue: 100,
                    newValue: 200
                })
            );
            engine._noteCollaboratorTouches([collabPath]);
            const item = {
                id: 'item-1',
                entries: [engine._changeLog[0]],
                transitionSeq: 0,
                entrySeqs: [0],
                replays: new Map()
            };
            const overlaps =
                engine._historyItemOverlapsLaterCollaboratorEdit(item);
            engine.destroy();
            return overlaps;
        };

        // Cross-representation and *Order MUST overlap
        expect(
            makeEngineWithLocalAnchorEdit(
                'glyphs.A:layers.L1:anchors.anc-1.x',
                'glyphs.A:layers.L1:anchorsById.anc-2.x'
            )
        ).toBe(true);
        expect(
            makeEngineWithLocalAnchorEdit(
                'glyphs.A:layers.L1:anchorsById.anc-1.x',
                'glyphs.A:layers.L1:anchorOrder'
            )
        ).toBe(true);
        expect(
            makeEngineWithLocalAnchorEdit(
                'glyphs.A:layers.L1:guides.g-1.pos',
                'glyphs.A:layers.L1:guidesById.g-2.pos'
            )
        ).toBe(true);
        expect(
            makeEngineWithLocalAnchorEdit(
                'features.features.f1.code',
                'features.featuresById.f2.code'
            )
        ).toBe(true);
        expect(
            makeEngineWithLocalAnchorEdit(
                'features.features.0.code',
                'features.features.f1.code'
            )
        ).toBe(true);
        expect(
            makeEngineWithLocalAnchorEdit(
                'features.featuresById.f1.code',
                'features.featureOrder'
            )
        ).toBe(true);

        // Same-representation disjoint IDs MUST NOT overlap
        expect(
            makeEngineWithLocalAnchorEdit(
                'glyphs.A:layers.L1:anchors.anc-1.x',
                'glyphs.A:layers.L1:anchors.anc-2.x'
            )
        ).toBe(false);
        expect(
            makeEngineWithLocalAnchorEdit(
                'glyphs.A:layers.L1:anchorsById.anc-1.x',
                'glyphs.A:layers.L1:anchorsById.anc-2.x'
            )
        ).toBe(false);
        expect(
            makeEngineWithLocalAnchorEdit(
                'glyphs.A:layers.L1:guidesById.g-1.pos',
                'glyphs.A:layers.L1:guidesById.g-2.pos'
            )
        ).toBe(false);
        expect(
            makeEngineWithLocalAnchorEdit(
                'features.features.f1.code',
                'features.features.f2.code'
            )
        ).toBe(false);
        expect(
            makeEngineWithLocalAnchorEdit(
                'features.featuresById.f1.code',
                'features.featuresById.f2.code'
            )
        ).toBe(false);
    });

    test('_applyFontSnapshot preserves cloud bookkeeping keys on fontMap', () => {
        const engine = new PatchSyncEngine('w1');
        const fontJson = makeMinimalFontJson();
        engine.initFromJson(fontJson);

        engine.fontMap.set('glyphRevisions', new Y.Map());
        engine.fontMap.set('glyphCatalog', new Y.Map());
        engine.fontMap.set('codepointIndex', new Y.Map());
        engine.fontMap.set(LAYOUT_MAP_KEY, new Y.Map());
        engine.fontMap.set('fontDeps', new Y.Map());

        engine._applyFontSnapshot({ ...fontJson, upm: 2000 });

        expect(engine.fontMap.get('upm')).toBe(2000);
        expect(engine.fontMap.has('glyphRevisions')).toBe(true);
        expect(engine.fontMap.has('glyphCatalog')).toBe(true);
        expect(engine.fontMap.has('codepointIndex')).toBe(true);
        expect(engine.fontMap.has(LAYOUT_MAP_KEY)).toBe(true);
        expect(engine.fontMap.has('fontDeps')).toBe(true);

        engine.destroy();
    });

    test('babelfont-model Proxy deleteProperty respects withSuppressedModelRecording', () => {
        const font = Font.fromData(makeMinimalFontJson());
        const recordRemove = jest.fn();
        const prevEngine = window.patchSyncEngine;
        window.patchSyncEngine = { recordRemove };
        try {
            withSuppressedModelRecording(() => {
                delete font.first_kern_groups.A;
            });
            expect(recordRemove).not.toHaveBeenCalled();
            expect(font.first_kern_groups.A).toBeUndefined();

            delete font.first_kern_groups.O;
            expect(recordRemove).toHaveBeenCalledTimes(1);
            expect(recordRemove).toHaveBeenCalledWith(
                ['first_kern_groups', 'O'],
                ['O', 'Oacute']
            );
        } finally {
            window.patchSyncEngine = prevEngine;
        }
    });

    test('getPathSegments preserves glyph-level paths containing colons', () => {
        const joined = joinPathWithGlyphSeparator([
            'glyphs',
            'A.sc',
            'format_specific',
            'vendor:key'
        ]);
        expect(joined).toBe('glyphs.A.sc:format_specific.vendor:key');
        expect(getPathSegments(joined)).toEqual([
            'glyphs',
            'A.sc',
            'format_specific',
            'vendor:key'
        ]);
    });

    test('computeDrawingRecompositionClosure skips preserveGlyphNames in scope=all persistence', () => {
        const makeDrawing = (id) => ({
            id,
            isAutomaticAlignedDrawing: () => true,
            getMatchingDrawingOnGlyph: (name) => ({
                id: `${name}-L1`,
                isAutomaticAlignedDrawing: () => true
            })
        });
        const fontModel = {
            findGlyph: (name) => ({
                name,
                findDrawingById: (id) => makeDrawing(id)
            }),
            collectComponentDependentGlyphs: () => new Set(['B', 'C']),
            collectMetricsKeyDependentGlyphs: () => new Set(['B', 'D']),
            rebuildAutomaticCompositesForGlyphs: () => new Set(),
            recomputeMetricsKeys: () => new Set()
        };

        const closure = computeDrawingRecompositionClosure({
            sourceTargets: [{ glyphName: 'A', layerId: 'A-L1' }],
            editKinds: new Set(['sidebearing']),
            scope: 'all',
            fontModel,
            activeDrawingId: 'A-L1',
            sourceGlyphName: 'A',
            preserveGlyphNames: new Set(['A', 'B'])
        });

        expect(closure.recomposeGlyphNames.has('B')).toBe(false);
        expect(closure.recomposeGlyphNames.has('C')).toBe(true);
        expect(closure.recomposeGlyphNames.has('D')).toBe(true);
    });

    test('kerning and metrics-key path helpers handle dotted station IDs', () => {
        const dottedStationPath = joinPathWithGlyphSeparator([
            'masters',
            'station.regular',
            'kerning',
            'A',
            'V'
        ]);
        expect(isStationKerningPath(dottedStationPath)).toBe(true);
        expect(isEditorOwnedFontPath(dottedStationPath)).toBe(true);
        expect(
            isSidebearingKeyMetadataPath(
                joinPathWithGlyphSeparator([
                    'glyphs',
                    'A',
                    'format_specific',
                    'metric_left'
                ])
            )
        ).toBe(true);
    });
});
