import {
    addsComponentReferences,
    changesComponentReferences,
    collectCascadeTriggerSourceTargets,
    collectChangedGlyphNamesFromEntries,
    collectNonGlyphChangeHints,
    collectWorkerDrawingTargetsFromChangeLogEntries,
    committedEntriesTouchAxes,
    committedPacketLocksKerningPair,
    entriesTouchMasterLocationOrTopology,
    entriesTouchMasters,
    entriesTouchOnlyGlyphs,
    entryChangesGlyphListIdentity,
    flattenCommittedSemanticEntries,
    hasLocalLiveAdvancePreview,
    hasSidebearingVisualAnchor,
    inspectComponentReferenceChange,
    isDirectSidebearingUndoRedo,
    isEditorTabsFormatSpecificPath,
    isOverviewOutlineUnaffectedEntry,
    isUndoRedoCommittedPacket,
    packetMixesKerningAndGlyphEdits,
    shouldApplyCommittedLiveAdvanceRefresh,
    shouldInvalidateLayoutClosureForCommittedEntries,
    syncedEntriesTouchGlyphTopology
} from '../js/committed-change-policy';
import * as changeBridgeInit from '../js/change-bridge-init';

describe('committed-change-policy (PM-301 & PM-296 part 1)', () => {
    test('change-bridge-init re-exports all 7 pure policy functions identically', () => {
        expect(
            changeBridgeInit.collectWorkerDrawingTargetsFromChangeLogEntries
        ).toBe(collectWorkerDrawingTargetsFromChangeLogEntries);
        expect(
            changeBridgeInit.shouldInvalidateLayoutClosureForCommittedEntries
        ).toBe(shouldInvalidateLayoutClosureForCommittedEntries);
        expect(changeBridgeInit.isOverviewOutlineUnaffectedEntry).toBe(
            isOverviewOutlineUnaffectedEntry
        );
        expect(changeBridgeInit.syncedEntriesTouchGlyphTopology).toBe(
            syncedEntriesTouchGlyphTopology
        );
        expect(changeBridgeInit.changesComponentReferences).toBe(
            changesComponentReferences
        );
        expect(changeBridgeInit.addsComponentReferences).toBe(
            addsComponentReferences
        );
        expect(changeBridgeInit.committedEntriesTouchAxes).toBe(
            committedEntriesTouchAxes
        );
    });

    test('inspectComponentReferenceChange backs both changesComponentReferences and addsComponentReferences', () => {
        // 4-segment drawing snapshot: adding a component (with compact JSON sentinel)
        const addDrawing = {
            path: 'glyphs.adieresis:layers.M1',
            oldValue: {
                __cpCompactJson: JSON.stringify({
                    shapes: [{ reference: 'a' }]
                })
            },
            newValue: {
                __cpCompactJson: JSON.stringify({
                    shapes: [
                        { reference: 'a' },
                        { Component: { reference: 'dieresiscomb' } }
                    ]
                })
            }
        };
        expect(inspectComponentReferenceChange(addDrawing)).toEqual({
            changed: true,
            added: true
        });
        expect(changesComponentReferences(addDrawing)).toBe(true);
        expect(addsComponentReferences(addDrawing)).toBe(true);

        // 4-segment drawing snapshot: pure component removal (decompose)
        const removeDrawing = {
            path: 'glyphs.adieresis:layers.M1',
            oldValue: {
                shapes: [{ reference: 'a' }, { reference: 'dieresiscomb' }]
            },
            newValue: {
                shapes: [{ reference: 'a' }]
            }
        };
        expect(inspectComponentReferenceChange(removeDrawing)).toEqual({
            changed: true,
            added: false
        });
        expect(changesComponentReferences(removeDrawing)).toBe(true);
        expect(addsComponentReferences(removeDrawing)).toBe(false);

        // 5-segment shapes replacement: pure transform edit keeps same refs
        const sameRefs = {
            path: 'glyphs.adieresis:layers.M1.shapes',
            oldValue: [{ reference: 'a', transform: [1, 0, 0, 1, 0, 0] }],
            newValue: [{ reference: 'a', transform: [1, 0, 0, 1, 10, 0] }]
        };
        expect(inspectComponentReferenceChange(sameRefs)).toEqual({
            changed: false,
            added: false
        });

        // 6-segment single shape slot replacement: ref replaced
        const slotReplace = {
            path: 'glyphs.adieresis:layers.M1.shapes.0',
            oldValue: { reference: 'a' },
            newValue: { reference: 'b' }
        };
        expect(inspectComponentReferenceChange(slotReplace)).toEqual({
            changed: true,
            added: true
        });

        // Leaf reference path
        const leafRef = {
            path: 'glyphs.adieresis:layers.M1.shapes.0.Component.reference',
            oldValue: 'a',
            newValue: 'b'
        };
        expect(inspectComponentReferenceChange(leafRef)).toEqual({
            changed: true,
            added: true
        });
    });

    test('entryChangesGlyphListIdentity handles glyph adds, removes, renames, and optional glyphOrder', () => {
        expect(
            entryChangesGlyphListIdentity({ path: 'glyphs', op: 'modify' })
        ).toBe(true);
        expect(
            entryChangesGlyphListIdentity({ path: 'glyphs.a', op: 'add' })
        ).toBe(true);
        expect(
            entryChangesGlyphListIdentity({ path: 'glyphs.a', op: 'remove' })
        ).toBe(true);
        expect(
            entryChangesGlyphListIdentity({ path: 'glyphs.a', op: 'modify' })
        ).toBe(false);
        expect(
            entryChangesGlyphListIdentity({
                path: 'glyphs.a.name',
                op: 'modify'
            })
        ).toBe(true);
        expect(
            entryChangesGlyphListIdentity({
                path: 'glyphs.a:layers.M1.width',
                op: 'modify'
            })
        ).toBe(false);
        expect(
            entryChangesGlyphListIdentity({ path: 'glyphOrder', op: 'modify' })
        ).toBe(false);
        expect(
            entryChangesGlyphListIdentity(
                { path: 'glyphOrder', op: 'modify' },
                { includeGlyphOrder: true }
            )
        ).toBe(true);
    });

    test('PM-296 part 1: isOverviewOutlineUnaffectedEntry returns false for Automatic Inktraps format_specific paths', () => {
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'format_specific.com.counterpunch.inktraps'
            })
        ).toBe(false);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'format_specific.com.counterpunch.inktraps.enabled'
            })
        ).toBe(false);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'format_specific.com.schriftgestalt.Glyphs.userData'
            })
        ).toBe(false);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'format_specific.com.schriftgestalt.Glyphs.userData.inktraps'
            })
        ).toBe(false);
        // Unrelated format_specific & kerning stay unaffected
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'format_specific.com.counterpunch.tabs'
            })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'masters.M1.kerning.a.b'
            })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'masters.M1.guides.0'
            })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'glyphs.a:layers.M1.width'
            })
        ).toBe(false);
    });

    test('PM-7: isOverviewOutlineUnaffectedEntry returns true for glyph metadata-only paths', () => {
        expect(
            isOverviewOutlineUnaffectedEntry({ path: 'glyphs.a.codepoints' })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({
                path: 'glyphs.a.production_name'
            })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({ path: 'glyphs.a.note' })
        ).toBe(true);
        expect(
            isOverviewOutlineUnaffectedEntry({ path: 'glyphs.a:layers.M1' })
        ).toBe(false);
    });

    test('isDirectSidebearingUndoRedo delegates to hasSidebearingVisualAnchor', () => {
        expect(
            isDirectSidebearingUndoRedo({
                transactionLabel: 'Set LSB',
                entries: []
            })
        ).toBe(true);
        const sidebearingEntry = {
            path: 'glyphs.a:layers.M1.width',
            compileChangeSource: 'keyboard-sidebearing'
        };
        expect(hasSidebearingVisualAnchor([sidebearingEntry])).toBe(true);
        expect(
            isDirectSidebearingUndoRedo({
                transactionLabel: 'Other',
                entries: [sidebearingEntry]
            })
        ).toBe(true);
        expect(
            isDirectSidebearingUndoRedo({
                transactionLabel: 'Move node',
                entries: [{ path: 'glyphs.a:layers.M1.shapes' }]
            })
        ).toBe(false);
    });

    test('layout closure, non-glyph hints, topology, and helper predicates behave consistently', () => {
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([
                {
                    path: 'glyphs.adieresis:layers.M1',
                    oldValue: { shapes: [{ reference: 'a' }] },
                    newValue: {
                        shapes: [
                            { reference: 'a' },
                            { reference: 'dieresiscomb' }
                        ]
                    }
                }
            ])
        ).toBe(true);
        expect(
            shouldInvalidateLayoutClosureForCommittedEntries([
                {
                    path: 'glyphs.adieresis:layers.M1',
                    oldValue: {
                        shapes: [
                            { reference: 'a' },
                            { reference: 'dieresiscomb' }
                        ]
                    },
                    newValue: { shapes: [{ reference: 'a' }] }
                }
            ])
        ).toBe(false);
        expect(
            collectWorkerDrawingTargetsFromChangeLogEntries([
                { path: 'glyphs.a:layers.M1.width' },
                { path: 'glyphs.b:layers.M1.width' },
                { path: 'glyphs.b.codepoints' }
            ])
        ).toEqual([{ glyphName: 'a', layerId: 'M1' }]);
        expect(
            collectNonGlyphChangeHints([
                {
                    path: 'format_specific.com.counterpunch.tabs',
                    compileChangeSource: 'editor-tabs'
                },
                { path: 'features.features' },
                { path: 'masters.M1.kerning.a.b' }
            ])
        ).toEqual(['cache-neutral', 'feature-code', 'kerning-value']);
        expect(
            isEditorTabsFormatSpecificPath(
                'format_specific.com.counterpunch.tabs'
            )
        ).toBe(true);
        expect(committedEntriesTouchAxes([{ path: 'axes.0.max' }])).toBe(true);
        expect(entriesTouchMasters([{ path: 'masters.M1.location' }])).toBe(
            true
        );
        expect(
            entriesTouchMasterLocationOrTopology([{ path: 'masters.M1.name' }])
        ).toBe(false);
        expect(
            entriesTouchOnlyGlyphs([{ path: 'glyphs.a:layers.M1.width' }])
        ).toBe(true);
        expect(
            syncedEntriesTouchGlyphTopology([
                { path: 'glyphs.a:layers.M1.width' }
            ])
        ).toBe(false);
        expect(
            syncedEntriesTouchGlyphTopology([
                { path: 'glyphs.a:layers.M1.shapes' }
            ])
        ).toBe(true);
        expect(
            isUndoRedoCommittedPacket([
                { historyAction: 'undo', path: 'glyphs.a' }
            ])
        ).toBe(true);
        expect(
            hasLocalLiveAdvancePreview([
                {
                    editSource: 'mouse-drag-outline',
                    transactionLabel: 'Drag point'
                }
            ])
        ).toBe(true);
        expect(shouldApplyCommittedLiveAdvanceRefresh('outline')).toBe(true);
        expect(shouldApplyCommittedLiveAdvanceRefresh(null)).toBe(false);
        expect(
            committedPacketLocksKerningPair([
                { compileEditType: 'kerning-value', path: 'masters.M1.kerning' }
            ])
        ).toBe(true);
        expect(
            packetMixesKerningAndGlyphEdits([
                { path: 'masters.M1.kerning.a.b' },
                { path: 'glyphs.a:layers.M1.width' }
            ])
        ).toBe(true);
        expect(
            Array.from(
                collectChangedGlyphNamesFromEntries([
                    {
                        path: 'glyphs.a:layers.M1.width',
                        workerReplayTargets: [
                            { glyphName: 'adieresis', layerId: 'M1' }
                        ]
                    }
                ])
            ).sort()
        ).toEqual(['a', 'adieresis']);
        expect(
            flattenCommittedSemanticEntries([
                {
                    path: 'glyphs.a',
                    semanticChangeLogEntries: [
                        { path: 'glyphs.b:layers.M1.width' }
                    ]
                }
            ])
        ).toEqual([{ path: 'glyphs.b:layers.M1.width' }]);
        expect(
            collectCascadeTriggerSourceTargets([
                { path: ['glyphs', 'a', 'layers', 'M1', 'width'] }
            ])
        ).toEqual([{ glyphName: 'a', layerId: 'M1' }]);
    });
});
