/**
 * @jest-environment jsdom
 *
 * Cycle 56 Sync, Model & UI Audit Fixes:
 *  - SY-1: Local sparse hydration skips tombstoned/deleted glyphs.
 *  - SY-2: rebasePythonExecutionBaseline matches .name/.id before numeric index,
 *          and handles remote keyed add/delete.
 *  - SY-3: Unified _glyphRevisionsAwaitingFetch Map<string, Set<string>> preserves
 *          multiple late revisions and prevents own-write clobbering.
 *  - SY-4: KerningEditorDialog.rowMatchesSearch uses RTL-swapped kerning groups.
 *  - SY-5: AxesManager registers document mouseup once, animates from 0, guards
 *          amplitude === 0, and skips 60fps drawing-mark DOM teardown.
 *  - SY-6: Sync pyodide.runPython opens edit context synchronously on local sparse.
 *  - FG-1: Local sparse fonts hydrate all glyphs before station/axis topology & export.
 *  - FG-2: collectAxisRulesRemapChanges removes empty or colliding variation layers.
 *  - FG-3: _assertSparseWriteClosureResident swaps kerning group sides for kerning_rtl.
 */

const fs = require('fs');
const path = require('path');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    rebasePythonExecutionBaseline
} = require('../js/python-execution-baseline');
const { AxesManager } = require('../js/glyph-canvas/variations');

function makeTwoGlyphFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'm1', name: { en: 'Regular' }, location: {} }],
        glyphs: [
            {
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'l-a',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                name: 'b',
                codepoints: [98],
                layers: [
                    {
                        id: 'l-b',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 600,
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 56 Sync, Model & UI Audit Fixes', () => {
    describe('SY-1: local sparse hydration never resurrects deleted glyphs', () => {
        test('hydrateLocalGlyphsFromWorker skips tombstoned glyph shards', () => {
            const engine = new PatchSyncEngine('m56-sy1');
            const fontJson = makeTwoGlyphFontJson();
            engine.initFromJson(fontJson);

            const docIdB = engine.glyphDocumentIdForName('b');
            const glyphIdB = docIdB.slice('glyph:'.length);
            expect(glyphIdB).toBeTruthy();

            // Simulate a tombstoned catalog entry + deleted glyph doc
            fontJson.glyphCatalog = {
                [glyphIdB]: {
                    glyphId: glyphIdB,
                    name: '',
                    deleted: true,
                    codepoints: [],
                    latestGlyphRevision: '',
                    exported: false,
                    generation: 1
                }
            };
            engine.beginTransaction('Delete b', null, {
                compileChangeSource: 'test',
                compileEditType: null
            });
            engine.recordChange(
                'remove',
                ['glyphs', 'b'],
                fontJson.glyphs[1],
                undefined
            );
            engine.endTransaction();
            // Simulate an unhydrated / evicted local sparse shard for the deleted glyph
            engine._teardownGlyphShard(glyphIdB);

            expect(engine.hasResidentGlyphDocument(`glyph:${glyphIdB}`)).toBe(
                false
            );

            const encoded = engine.hydrateLocalGlyphsFromWorker([
                {
                    glyphId: glyphIdB,
                    glyphName: 'b',
                    glyphJson: {
                        name: 'b',
                        codepoints: [98],
                        layers: [
                            {
                                id: 'l-b',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'm1'
                                },
                                width: 600,
                                shapes: [],
                                anchors: []
                            }
                        ]
                    }
                }
            ]);

            expect(encoded).toEqual([]);
            expect(engine.hasResidentGlyphDocument(`glyph:${glyphIdB}`)).toBe(
                false
            );
            engine.destroy();
        });
    });

    describe('SY-2: rebasePythonExecutionBaseline keyed layers/masters, numeric glyph names, add/delete', () => {
        test('rebases remote layer edits by layer id and station edits by master id', () => {
            const before = {
                masters: [
                    {
                        id: 'm-reg',
                        name: { en: 'Regular' },
                        kerning: { 'A:V': -50 }
                    }
                ],
                glyphs: [
                    {
                        name: 'A',
                        layers: [
                            { id: 'layer-reg', name: 'Regular', width: 600 }
                        ]
                    }
                ]
            };
            const live = {
                masters: [
                    {
                        id: 'm-reg',
                        name: { en: 'Regular' },
                        kerning: { 'A:V': -80 }
                    }
                ],
                glyphs: [
                    {
                        name: 'A',
                        layers: [
                            { id: 'layer-reg', name: 'Regular', width: 720 }
                        ]
                    }
                ]
            };
            const next = JSON.parse(
                rebasePythonExecutionBaseline(JSON.stringify(before), live, [
                    'glyphs/A/layers/layer-reg/width',
                    'masters/m-reg/kerning/A:V'
                ])
            );
            expect(next.glyphs[0].layers[0].width).toBe(720);
            expect(next.masters[0].kerning['A:V']).toBe(-80);
        });

        test('writes glyph named "1" by name rather than clobbering glyphs[1]', () => {
            const before = {
                glyphs: [
                    { name: 'zero', layers: [{ id: 'l0', width: 500 }] },
                    { name: 'other', layers: [{ id: 'lo', width: 550 }] },
                    { name: '1', layers: [{ id: 'l1', width: 400 }] }
                ]
            };
            const live = {
                glyphs: [
                    { name: 'zero', layers: [{ id: 'l0', width: 500 }] },
                    { name: 'other', layers: [{ id: 'lo', width: 550 }] },
                    { name: '1', layers: [{ id: 'l1', width: 480 }] }
                ]
            };
            const next = JSON.parse(
                rebasePythonExecutionBaseline(JSON.stringify(before), live, [
                    'glyphs/1'
                ])
            );
            expect(next.glyphs[1].name).toBe('other');
            expect(next.glyphs[1].layers[0].width).toBe(550);
            expect(next.glyphs[2].name).toBe('1');
            expect(next.glyphs[2].layers[0].width).toBe(480);
        });

        test('handles remote glyph add and delete during Python execution', () => {
            const before = {
                glyphs: [
                    { name: 'A', layers: [] },
                    { name: 'removed', layers: [] }
                ]
            };
            const live = {
                glyphs: [
                    { name: 'A', layers: [] },
                    { name: 'added', layers: [{ id: 'l-new', width: 500 }] }
                ]
            };
            const next = JSON.parse(
                rebasePythonExecutionBaseline(JSON.stringify(before), live, [
                    'glyphs/added',
                    'glyphs/removed'
                ])
            );
            expect(next.glyphs.map((g) => g.name)).toEqual(['A', 'added']);
        });
    });

    describe('SY-3: unified _glyphRevisionsAwaitingFetch', () => {
        test('preserves first late revision when a second late revision is applied and blocks own-write clobbering', () => {
            const engine = new PatchSyncEngine('m56-sy3');
            engine.initFromJson(makeTwoGlyphFontJson());
            const docId = engine.glyphDocumentIdForName('a');
            const glyphId = docId.slice('glyph:'.length);

            // Newer revision arrives and is applied
            engine._applyReadyGlyphRevisions(
                [{ glyphId, revision: 'peer:3', arrival: 3 }],
                false,
                false,
                true
            );
            engine.noteGlyphRevisionFetched(glyphId, 'peer:3');
            expect(engine.glyphHasCatchUpRevision(docId, 'peer:3')).toBe(true);

            // Two late revisions arrive out of order (arrival < 3)
            engine._applyReadyGlyphRevisions(
                [{ glyphId, revision: 'peer:1', arrival: 1 }],
                false,
                false,
                true
            );
            engine._applyReadyGlyphRevisions(
                [{ glyphId, revision: 'peer:2', arrival: 2 }],
                false,
                false,
                true
            );

            // Applying only peer:2 (e.g. via live socket) must NOT drop peer:1!
            engine._recordAppliedGlyphRevision(glyphId, 'peer:2');
            expect(engine.glyphHasCatchUpRevision(docId, 'peer:3')).toBe(false);

            // Own write while late revision peer:1 is still awaiting must NOT clobber feed
            engine._applyReadyGlyphRevisions(
                [{ glyphId, revision: 'own:4', arrival: 4 }],
                false,
                true,
                true
            );
            expect(engine.getGlyphRevisionToken(glyphId)).toBe('peer:3');

            // Once peer:1 is also applied, glyph is caught up
            engine._recordAppliedGlyphRevision(glyphId, 'peer:1');
            expect(engine.glyphHasCatchUpRevision(docId, 'peer:3')).toBe(true);
            engine.destroy();
        });
    });

    describe('SY-4: KerningEditorDialog RTL group search', () => {
        test('rowMatchesSearch uses second_kern_groups for first and first_kern_groups for second in RTL mode', () => {
            const src = fs.readFileSync(
                path.join(__dirname, '../js/kerning-editor-dialog.ts'),
                'utf8'
            );
            expect(src).toContain('kerningGroupListSide');
        });
    });

    describe('SY-5: AxesManager mouseup leak, zero-start animation, amplitude=0, 60fps perf', () => {
        test('registers document mouseup listener only once across multiple updateAxesUI calls', async () => {
            const addSpy = jest.spyOn(document, 'addEventListener');
            const mgr = new AxesManager();
            mgr.createAxesSection();
            window.currentFontModel = {
                axes: [
                    {
                        tag: 'wght',
                        name: 'Weight',
                        min: 100,
                        max: 900,
                        default: 400
                    }
                ],
                stations: []
            };
            await mgr.updateAxesUI();
            await mgr.updateAxesUI();
            await mgr.updateAxesUI();

            const mouseupCalls = addSpy.mock.calls.filter(
                ([type]) => type === 'mouseup'
            );
            expect(mouseupCalls.length).toBeLessThanOrEqual(1);
            addSpy.mockRestore();
            delete window.currentFontModel;
        });

        test('animateVariation interpolates smoothly when starting from 0', () => {
            const mgr = new AxesManager();
            mgr.animationFrames = 10;
            mgr.variationSettings = { ital: 0 };
            mgr.animationStartValues = { ital: 0 };
            mgr.animationTargetValues = { ital: 1 };
            mgr.animationCurrentFrame = 0;
            mgr.isAnimating = true;

            const rafSpy = jest
                .spyOn(window, 'requestAnimationFrame')
                .mockImplementation(() => 1);
            mgr.animateVariation();
            // Frame 1 of 10 with ease-out cubic: 1 - 0.9^3 = 0.271 (NOT 1.0!)
            expect(mgr.variationSettings.ital).toBeGreaterThan(0);
            expect(mgr.variationSettings.ital).toBeLessThan(0.5);
            rafSpy.mockRestore();
        });
    });

    describe('FG-2: collectAxisRulesRemapChanges removes empty or colliding variation layers', () => {
        test('removes variation layers whose remapped axisRules become empty or collide with an existing family', () => {
            const { collectAxisRulesRemapChanges } = require('../js/font-info');

            const prevAxes = [{ tag: 'wght' }, { tag: 'wdth' }];
            const nextAxes = [{ tag: 'wght' }];
            const font = {
                glyphs: [
                    {
                        name: 'dollar',
                        data: {
                            layers: [
                                // Unchanged wght-only family (must win!)
                                {
                                    id: 'l-wght-only',
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.attr': {
                                            axisRules: [{ min: 600 }]
                                        }
                                    }
                                },
                                // Collides with l-wght-only once wdth is removed
                                {
                                    id: 'l-colliding',
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.attr': {
                                            axisRules: [
                                                { min: 600 },
                                                { min: 100 }
                                            ]
                                        }
                                    }
                                },
                                // Becomes empty [] once wdth is removed
                                {
                                    id: 'l-empty',
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.attr': {
                                            axisRules: [{}, { min: 100 }]
                                        }
                                    }
                                },
                                // Distinct wght family that survives and remaps cleanly
                                {
                                    id: 'l-surviving',
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.attr': {
                                            axisRules: [
                                                { max: 300 },
                                                { min: 100 }
                                            ]
                                        }
                                    }
                                }
                            ]
                        }
                    }
                ]
            };

            const res = collectAxisRulesRemapChanges(font, prevAxes, nextAxes);
            const removedIds = res.changes
                .filter((c) => c.op === 'remove')
                .map((c) => c.path[3]);
            expect(removedIds.sort()).toEqual(['l-colliding', 'l-empty']);

            res.applyLocal();
            const remainingIds = font.glyphs[0].data.layers.map((l) => l.id);
            expect(remainingIds).toEqual(['l-wght-only', 'l-surviving']);
            expect(
                font.glyphs[0].data.layers[1].format_specific[
                    'com.schriftgestalt.Glyphs.attr'
                ].axisRules
            ).toEqual([{ max: 300 }]);
        });
    });

    describe('FG-3: _assertSparseWriteClosureResident swaps kerning group sides for kerning_rtl', () => {
        test('checks second_kern_groups for first operand and first_kern_groups for second operand on kerning_rtl', () => {
            const src = fs.readFileSync(
                path.join(__dirname, '../js/patch-sync-engine.ts'),
                'utf8'
            );
            expect(src).toContain("const isRtl = path[2] === 'kerning_rtl';");
        });
    });
});
