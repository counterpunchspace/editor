import { Font } from '../js/babelfont-model';
import {
    applyFontDiffToLiveFont,
    detectFontDiffConflicts
} from '../js/font-diff/font-diff-apply';
import {
    computeFontDiff,
    formatFontDiffBriefSummary,
    resolveDrawingShapesOnDemand
} from '../js/font-diff/font-diff-model';
import { renderGlyphDiffSvg } from '../js/ui/font-diff-panel/glyph-outline-svg';
import { StagedFontWorkspace } from '../js/font-diff/staged-font-workspace';
import {
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    openRustDoc,
    runRustConvertToCounterpunch
} from '../js/rust-doc-store';

function makeFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: { 'a,b': -20 }
            }
        ],
        instances: [],
        names: { family_name: { dflt: 'DiffTest' } },
        features: {
            features: [['liga', { code: 'sub f i by fi;' }]],
            classes: {},
            prefixes: {}
        },
        glyphs: [
            {
                name: 'a',
                production_name: null,
                category: 'Base',
                codepoints: [97],
                exported: true,
                layers: [
                    {
                        id: 'L1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                name: 'b',
                production_name: null,
                category: 'Base',
                codepoints: [98],
                exported: true,
                layers: [
                    {
                        id: 'L2',
                        width: 520,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('FontDiff & StagedFontWorkspace', () => {
    test('accumulates edits across prompts, categorizes glyph/kerning/feature/info diffs, and applies atomically', () => {
        const liveHandle = openRustDoc(makeFontData());
        const liveFont = new Font(liveHandle);
        const ws = new StagedFontWorkspace('chat-1');

        try {
            const { workFont } = ws.ensureActive(liveHandle, 'font://test');

            // Turn 1: edit glyph 'a' width
            const turn1Snap = ws.beginTurnSnapshot();
            workFont.findGlyph('a').drawings[0].width = 610;
            const t1 = ws.finishTurnSnapshot(turn1Snap);
            expect(t1.turnDiff.isEmpty).toBe(false);
            expect(t1.turnDiff.summary.glyphsModified).toBe(1);
            expect(t1.cumulativeDiff.glyphs[0].name).toBe('a');
            expect(t1.cumulativeDiff.glyphs[0].drawings[0].beforeWidth).toBe(
                500
            );
            expect(t1.cumulativeDiff.glyphs[0].drawings[0].afterWidth).toBe(
                610
            );

            // Turn 2: edit glyph 'b' width and font UPM
            const turn2Snap = ws.beginTurnSnapshot();
            workFont.findGlyph('b').drawings[0].width = 580;
            workFont.upm = 2000;
            const t2 = ws.finishTurnSnapshot(turn2Snap);
            expect(t2.turnDiff.summary.glyphsModified).toBe(1);
            expect(t2.cumulativeDiff.summary.glyphsModified).toBe(2);
            expect(t2.cumulativeDiff.summary.fontInfoChanged).toBe(1);
            expect(formatFontDiffBriefSummary(t2.cumulativeDiff)).toContain(
                '2 glyphs'
            );

            // Live font is still completely untouched.
            expect(liveFont.findGlyph('a').drawings[0].width).toBe(500);
            expect(liveFont.findGlyph('b').drawings[0].width).toBe(520);
            expect(liveFont.upm).toBe(1000);

            // Apply to live font via bridge
            const appliedBatches = [];
            const bridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(() => ({ changeLogEntries: [] })),
                applySyntheticChangeSet: jest.fn((label, ops) => {
                    appliedBatches.push({ label, ops });
                })
            };
            const res = ws.applyToLive({
                label: 'Assistant staged edits',
                liveHandle,
                bridge
            });
            expect(res.applied).toBe(true);
            expect(res.conflicts).toEqual([]);
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Assistant staged edits',
                null,
                expect.objectContaining({
                    compileChangeSource: 'assistant',
                    historySummary: 'Assistant staged edits'
                })
            );
            expect(bridge.applySyntheticChangeSet).toHaveBeenCalledWith(
                'Assistant staged edits',
                expect.any(Array),
                expect.objectContaining({
                    ignoreRecordingSuppression: true,
                    compileChangeSource: 'assistant',
                    compileEditType: null
                })
            );
            expect(bridge.endTransaction).toHaveBeenCalled();
            expect(appliedBatches).toHaveLength(1);
            expect(liveFont.findGlyph('a').drawings[0].width).toBe(610);
            expect(liveFont.findGlyph('b').drawings[0].width).toBe(580);
            expect(liveFont.upm).toBe(2000);
            expect(ws.getState().kind).toBe('idle');
        } finally {
            ws.discard();
            liveFont.close();
        }
    });

    test('hibernates on chat switch (releasing handles) and rebases cleanly or reports 3-way conflicts on wake', () => {
        const liveHandle = openRustDoc(makeFontData());
        const liveFont = new Font(liveHandle);
        const ws = new StagedFontWorkspace('chat-2');

        try {
            const { workFont } = ws.ensureActive(liveHandle, 'font://test');
            const snap = ws.beginTurnSnapshot();
            workFont.findGlyph('a').drawings[0].width = 650;
            ws.finishTurnSnapshot(snap);

            // Hibernate (switch chat away)
            ws.hibernate();
            expect(ws.getState().kind).toBe('hibernated');
            expect(ws.getActiveWorkHandle()).toBeNull();
            expect(ws.hasStagedChanges()).toBe(true);

            // User edits unrelated glyph 'b' on live canvas while away -> clean rebase!
            liveFont.findGlyph('b').drawings[0].width = 540;
            const wakeClean = ws.ensureActive(liveHandle, 'font://test');
            expect(wakeClean.rebased).toBe(true);
            expect(wakeClean.conflicts).toHaveLength(0);
            expect(wakeClean.workFont.findGlyph('a').drawings[0].width).toBe(
                650
            );
            expect(wakeClean.workFont.findGlyph('b').drawings[0].width).toBe(
                540
            );

            // Now user edits the SAME glyph 'a' width on live canvas -> 3-way conflict!
            liveFont.findGlyph('a').drawings[0].width = 480;
            const bridge = {
                applySyntheticChangeSet: jest.fn()
            };
            const blocked = ws.applyToLive({
                label: 'Conflict test',
                liveHandle,
                bridge
            });
            expect(blocked.applied).toBe(false);
            expect(blocked.conflicts.length).toBeGreaterThan(0);
            expect(blocked.conflicts[0].itemId).toBe('glyph:a');
            expect(bridge.applySyntheticChangeSet).not.toHaveBeenCalled();

            // Explicit overwrite succeeds.
            const forced = ws.applyToLive({
                label: 'Overwrite test',
                liveHandle,
                bridge,
                allowOverwriteConflicts: true
            });
            expect(forced.applied).toBe(true);
            expect(bridge.applySyntheticChangeSet).toHaveBeenCalledTimes(1);
            expect(ws.getState().kind).toBe('idle');
        } finally {
            ws.discard();
            liveFont.close();
        }
    });

    test('computeFontDiff detects empty diff when handles are identical', () => {
        const h1 = openRustDoc(makeFontData());
        const h2 = openRustDoc(makeFontData());
        try {
            const diff = computeFontDiff(h1, h2);
            expect(diff.isEmpty).toBe(true);
            expect(formatFontDiffBriefSummary(diff)).toBe('No font changes');
        } finally {
            closeRustDoc(h1);
            closeRustDoc(h2);
        }
    });

    test('applyFontDiffToLiveFont stamps editSource, returns historyItemId, and rolls back liveHandle on bridge error', () => {
        const liveHandle = openRustDoc(makeFontData());
        const ws = new StagedFontWorkspace('rollback-test');
        try {
            const { workFont } = ws.ensureActive(liveHandle, 'sample-font');
            const snap = ws.beginTurnSnapshot();
            workFont.findGlyph('a').drawings[0].width = 777;
            const { cumulativeDiff } = ws.finishTurnSnapshot(snap);

            // 1. Throwing bridge rolls back liveHandle cleanly
            let aborted = false;
            expect(() =>
                applyFontDiffToLiveFont(cumulativeDiff, {
                    label: 'Failing apply',
                    liveHandle,
                    bridge: {
                        beginTransaction: () => {},
                        applySyntheticChangeSet: () => {
                            throw new Error('Read-only cloud font');
                        },
                        endTransaction: () => null,
                        abortTransaction: () => {
                            aborted = true;
                        }
                    }
                })
            ).toThrow('Read-only cloud font');
            expect(aborted).toBe(true);
            expect(
                createRustDocRootView(liveHandle).glyphs[0].layers[0].width
            ).toBe(500);

            // 2. Successful apply stamps editSource and returns historyItemId
            let capturedOps = null;
            const res = applyFontDiffToLiveFont(cumulativeDiff, {
                label: 'Assistant edit',
                liveHandle,
                bridge: {
                    beginTransaction: () => {},
                    applySyntheticChangeSet: (_label, ops) => {
                        capturedOps = ops;
                    },
                    endTransaction: () => ({
                        changeLogEntries: [{ historyItemId: 'history-item-42' }]
                    })
                }
            });
            expect(res.applied).toBe(true);
            expect(res.historyItemId).toBe('history-item-42');
            expect(capturedOps.length).toBeGreaterThan(0);
            expect(
                capturedOps.every((op) => op.editSource === 'assistant')
            ).toBe(true);
            expect(
                createRustDocRootView(liveHandle).glyphs[0].layers[0].width
            ).toBe(777);
        } finally {
            ws.discard();
            closeRustDoc(liveHandle);
        }
    });

    test('PM-3: detectFontDiffConflicts resolves kerning pair and OpenType feature itemIds matching font-diff-model', () => {
        const baseData = makeFontData();
        baseData.masters[0].kerning = { 'a:b': -20 };
        baseData.masters[0].kerning_rtl = { 'alef:beh': -15 };
        baseData.features = {
            features: [['liga', { code: 'sub f i by f_i;' }]],
            classes: [],
            prefixes: []
        };

        const cloneJson = (v) => JSON.parse(JSON.stringify(v));
        const beforeHandle = openRustDoc(cloneJson(baseData));
        const afterData = cloneJson(baseData);
        afterData.masters[0].kerning['a:b'] = -40;
        afterData.masters[0].kerning_rtl['alef:beh'] = -35;
        afterData.features.features[0][1].code = 'sub f i by fi;';
        const afterHandle = openRustDoc(afterData);

        const liveData = cloneJson(baseData);
        liveData.masters[0].kerning['a:b'] = -30;
        liveData.masters[0].kerning_rtl['alef:beh'] = -25;
        liveData.features.features[0][1].code = 'sub f l by fl;';
        const liveHandle = openRustDoc(liveData);

        try {
            const diff = computeFontDiff(beforeHandle, afterHandle);
            const conflicts = detectFontDiffConflicts(diff, liveHandle);
            const conflictIds = conflicts.map((c) => c.itemId);

            // Kerning conflicts match font-diff-model's kern:${stationId}:${direction}:${key}
            const expectedKernIds = diff.kerning
                .filter((k) => k.entryType === 'pair')
                .map((k) => k.id);
            expect(expectedKernIds).toContain('kern:M1:ltr:a:b');
            expect(expectedKernIds).toContain('kern:M1:rtl:alef:beh');
            for (const kid of expectedKernIds) {
                expect(conflictIds).toContain(kid);
            }

            // Feature conflicts match font-diff-model's feat:${section}:${tag}:${index}
            expect(diff.features.length).toBeGreaterThan(0);
            for (const feat of diff.features) {
                expect(conflictIds).toContain(feat.id);
            }
            expect(
                conflictIds.some((id) => /^feat:features:liga:\d+$/.test(id))
            ).toBe(true);

            // Direct kerning pair path operation also resolves to kern:${stationId}:${direction}:${key}
            const directDiff = {
                ...diff,
                kerning: [],
                features: [],
                operations: [
                    {
                        op: 'set',
                        path: ['masters', 0, 'kerning', 'a:b'],
                        oldValue: -20,
                        newValue: -40
                    },
                    {
                        op: 'set',
                        path: ['masters', 0, 'kerning_rtl', 'alef:beh'],
                        oldValue: -15,
                        newValue: -35
                    }
                ]
            };
            const directConflicts = detectFontDiffConflicts(
                directDiff,
                liveHandle
            );
            expect(directConflicts.map((c) => c.itemId)).toEqual([
                'kern:M1:ltr:a:b',
                'kern:M1:rtl:alef:beh'
            ]);
        } finally {
            closeRustDoc(beforeHandle);
            closeRustDoc(afterHandle);
            closeRustDoc(liveHandle);
        }
    });

    test('Convert to Counterpunch diff deduplicates pure renames and renders blue auto components in After view', () => {
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    metrics: { Ascender: 800, Descender: -200 }
                }
            ],
            instances: [],
            names: { family_name: { dflt: 'ConvertDiffTest' } },
            features: { features: [], classes: {}, prefixes: {} },
            glyphs: [
                {
                    name: 'uni0041',
                    category: 'Base',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 600,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        {
                                            x: 0,
                                            y: 0,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 500,
                                            y: 0,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 250,
                                            y: 700,
                                            nodetype: 'Line',
                                            smooth: false
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'uni00C1',
                    category: 'Base',
                    codepoints: [193],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 600,
                            shapes: [
                                {
                                    reference: 'uni0041',
                                    transform: {
                                        translation: [0, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0],
                                        order: 'Glyphs'
                                    }
                                }
                            ]
                        }
                    ]
                }
            ]
        };
        const beforeHandle = openRustDoc(fontData);
        const afterHandle = copyRustDoc(beforeHandle);
        try {
            const res = runRustConvertToCounterpunch(
                afterHandle,
                {
                    renameGlyphs: true,
                    automaticComponents: true,
                    automaticKerningGroups: false,
                    automaticFeatures: false
                },
                { codepointNames: { 65: 'A', 193: 'Aacute' } }
            );
            expect(res.renamed).toEqual([
                ['uni0041', 'A'],
                ['uni00C1', 'Aacute']
            ]);
            expect(res.convertedGlyphNames).toEqual(['Aacute']);

            const diff = computeFontDiff(beforeHandle, afterHandle, {
                renamedGlyphs: res.renamed,
                deferShapes: true
            });
            expect(diff.renames.map((r) => `${r.from}->${r.to}`)).toEqual([
                'uni0041->A',
                'uni00C1->Aacute'
            ]);
            // Purely renamed glyph 'A' must not appear in diff.glyphs
            expect(diff.glyphs.map((g) => g.name)).toEqual(['Aacute']);
            const aacute = diff.glyphs[0];
            expect(aacute.beforeName).toBe('uni00C1');
            expect(aacute.drawings).toHaveLength(1);
            expect(aacute.drawings[0].metadataChanges).toEqual([
                {
                    label: 'component “A” alignment',
                    beforeValue: 'unset (manual)',
                    afterValue: 'automatic (1)'
                }
            ]);

            resolveDrawingShapesOnDemand(
                beforeHandle,
                afterHandle,
                aacute,
                aacute.drawings[0]
            );
            expect(aacute.drawings[0].beforeShapes.length).toBeGreaterThan(0);
            expect(aacute.drawings[0].afterShapes.length).toBeGreaterThan(0);
            expect(aacute.drawings[0].beforeShapes[0].__diffFillKind).toBe(
                'manual'
            );
            expect(aacute.drawings[0].afterShapes[0].__diffFillKind).toBe(
                'auto'
            );

            const afterSvg = renderGlyphDiffSvg({
                beforeShapes: aacute.drawings[0].beforeShapes,
                afterShapes: aacute.drawings[0].afterShapes,
                beforeWidth: aacute.drawings[0].beforeWidth,
                afterWidth: aacute.drawings[0].afterWidth,
                mode: 'after'
            });
            expect(afterSvg).toContain('font-diff-kind-auto');
        } finally {
            closeRustDoc(beforeHandle);
            closeRustDoc(afterHandle);
        }
    });
});
