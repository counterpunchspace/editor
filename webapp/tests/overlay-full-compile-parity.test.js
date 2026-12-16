/**
 * Overlay-to-Full-Compile 100% Point-Identity Proof Suite.
 *
 * Enforces the critical architecture rule (AGENTS.md / APP.md):
 * Direct binary/TTF splicing (fast_ttf_patch, HVAR splicing, GPOS/kerning
 * overlays) is strictly a live-preview overlay for mouse drags and keyboard
 * bursts. After commit, the full subsetted font compiles via authoritative
 * fontc, and the final live overlay render must be 100% point-identical
 * (glyph names, cluster indices, ax/ay/dx/dy positions, and hbFont.glyphToPath
 * point structure) to the full catch-up compile.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Y = require('yjs');

const { open_font_file } = require('../wasm-dist/babelfont_fontc_web');
const { Font } = require('../js/babelfont-model');
const {
    jsonToYDoc,
    applyDrawingDelta,
    ensureCoreUpdateHasGlyphsMap
} = require('../js/change-bridge-ydoc');
const {
    computeDrawingRecompositionClosure
} = require('../js/recomposition-closure');
const { setKerningPairValueOnStation } = require('../js/kerning-utils');

jest.setTimeout(180000);

const RUNNER = path.join(__dirname, 'helpers/overlay-parity-runner.mjs');
const VARIATION_LOCATIONS = [
    { wght: 200 }, // default master (ExtraLight)
    { wght: 300 }, // interpolated
    { wght: 400 }, // non-default master (Regular)
    { wght: 600 }, // interpolated
    { wght: 800 } // extreme non-default master (ExtraBold)
];

let fustatBaseData;

beforeAll(() => {
    fustatBaseData = JSON.parse(
        open_font_file(
            'Fustat.glyphs',
            fs.readFileSync(
                path.join(__dirname, '../examples/Fustat.glyphs'),
                'utf8'
            )
        )
    );
});

function cloneBaseData() {
    return JSON.parse(JSON.stringify(fustatBaseData));
}

function findRegularMaster(fontModel) {
    return (
        fontModel.stations.find((s) => {
            const name =
                typeof s.name === 'string'
                    ? s.name
                    : s.name?.dflt || Object.values(s.name || {})[0] || '';
            return /regular/i.test(String(name));
        }) ||
        fontModel.stations[1] ||
        fontModel.stations[0]
    );
}

function findDrawingForMaster(fontModel, glyphName, masterId) {
    const glyph = fontModel.findGlyph(glyphName);
    if (!glyph) {
        throw new Error(`Glyph ${glyphName} not found`);
    }
    const drawing =
        glyph.drawings.find((d) => d.station?.master === masterId) ||
        glyph.drawings[0];
    if (!drawing) {
        throw new Error(`Drawing for ${glyphName}/${masterId} not found`);
    }
    return drawing;
}

function buildCommittedYDocState(fontData) {
    const doc = new Y.Doc();
    doc.transact(() => {
        jsonToYDoc(fontData, doc.getMap('font'));
    });
    return ensureCoreUpdateHasGlyphsMap(Y.encodeStateAsUpdate(doc));
}

function buildIncrementalLayerCommitUpdate(baseState, fontModel, targets) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, baseState);
    const beforeVector = Y.encodeStateVector(doc);
    doc.transact(() => {
        const fontMap = doc.getMap('font');
        for (const { glyphName, layerId } of targets) {
            const drawing = fontModel
                .findGlyph(glyphName)
                .findDrawingById(layerId);
            applyDrawingDelta(fontMap, glyphName, layerId, drawing.toJSON());
        }
    });
    return {
        update: Y.encodeStateAsUpdate(doc, beforeVector),
        metadata: {
            changedGlyphs: Array.from(new Set(targets.map((t) => t.glyphName))),
            layerTargets: targets
        }
    };
}

function runParityScenarios(scenarios) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-parity-'));
    try {
        const manifestScenarios = scenarios.map((scenario, idx) => {
            const stateFile = `s${idx}-base.bin`;
            fs.writeFileSync(path.join(dir, stateFile), scenario.baseState);
            const entry = {
                name: scenario.name,
                stateFile,
                subsetGlyphs: scenario.subsetGlyphs,
                selectedFeatures: scenario.selectedFeatures || [],
                baseOptions: scenario.baseOptions || {
                    skip_kerning: false,
                    skip_features: false,
                    skip_outlines: false,
                    produce_varc_table: false
                },
                overlayOptions: scenario.overlayOptions || {
                    skip_kerning: false,
                    skip_features: false,
                    skip_outlines: false,
                    produce_varc_table: false
                },
                fullOptions: scenario.fullOptions || {
                    skip_kerning: false,
                    skip_features: false,
                    skip_outlines: false,
                    produce_varc_table: false
                },
                overlay: scenario.overlay,
                shape: scenario.shape
            };
            if (scenario.commitYjsUpdates?.length) {
                entry.commitYjsUpdates = scenario.commitYjsUpdates.map(
                    (commitUpdate, uIdx) => {
                        const file = `s${idx}-commit-${uIdx}.bin`;
                        fs.writeFileSync(
                            path.join(dir, file),
                            commitUpdate.update
                        );
                        return {
                            file,
                            metadata: commitUpdate.metadata || {}
                        };
                    }
                );
            } else {
                const committedStateFile = `s${idx}-committed.bin`;
                fs.writeFileSync(
                    path.join(dir, committedStateFile),
                    scenario.committedState
                );
                entry.committedStateFile = committedStateFile;
            }
            return entry;
        });
        const manifestPath = path.join(dir, 'manifest.json');
        const outputPath = path.join(dir, 'output.json');
        fs.writeFileSync(
            manifestPath,
            JSON.stringify({ scenarios: manifestScenarios })
        );
        execFileSync(process.execPath, [RUNNER, manifestPath, outputPath], {
            stdio: 'pipe',
            maxBuffer: 32 * 1024 * 1024
        });
        return JSON.parse(fs.readFileSync(outputPath, 'utf8')).results;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

describe('Overlay-to-Full-Compile 100% Point-Identity', () => {
    let resultsByName = new Map();
    let debugMeta = {};

    beforeAll(() => {
        const baseState = buildCommittedYDocState(cloneBaseData());

        // --- 1. Outline edit (node move on `a` in "lanä" at wght:400) ---
        const outlineData = cloneBaseData();
        const outlineModel = Font.fromData(outlineData);
        const wght400Master = findRegularMaster(outlineModel);
        const outlineDrawingA = findDrawingForMaster(
            outlineModel,
            'a',
            wght400Master.id
        );
        const firstPath = outlineDrawingA.paths[0];
        expect(firstPath?.nodes?.length).toBeGreaterThan(0);
        firstPath.nodes[0].x += 45;
        firstPath.nodes[0].y += 25;
        const outlineClosure = computeDrawingRecompositionClosure({
            fontModel: outlineModel,
            sourceTargets: [{ glyphName: 'a', layerId: outlineDrawingA.id }],
            activeDrawingId: outlineDrawingA.id,
            editKinds: new Set(['outline']),
            scope: 'all'
        });
        const outlineLayerUpdates = outlineClosure.allTargets.map(
            ({ glyphName, layerId }) => ({
                glyphName,
                layerId,
                layerData: outlineModel
                    .findGlyph(glyphName)
                    .findDrawingById(layerId)
                    .toCompileJSON()
            })
        );
        const outlineScenario = {
            name: '1-outline-edit-wght400',
            baseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    baseState,
                    outlineModel,
                    outlineClosure.allTargets
                )
            ],
            subsetGlyphs: ['l', 'a', 'n', 'adieresis', 'dieresiscomb'],
            overlayOptions: {
                skip_kerning: true,
                skip_features: true,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: outlineLayerUpdates,
                metadata: {
                    changedGlyphs: Array.from(
                        outlineClosure.affectedGlyphNames
                    ),
                    layerTargets: outlineClosure.allTargets
                }
            },
            shape: {
                text: 'lanä',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 2. Sidebearing + metrics-key & automatic composite cascade ("lanä", l RSB +40 at wght:400, HVAR) ---
        const sbData = cloneBaseData();
        const sbModel = Font.fromData(sbData);
        const sbMaster = findRegularMaster(sbModel);
        const sbDrawingL = findDrawingForMaster(sbModel, 'l', sbMaster.id);
        sbDrawingL.width += 40;
        const sbClosure = computeDrawingRecompositionClosure({
            fontModel: sbModel,
            sourceTargets: [{ glyphName: 'l', layerId: sbDrawingL.id }],
            activeDrawingId: sbDrawingL.id,
            editKinds: new Set(['sidebearing']),
            scope: 'all'
        });
        const sbLayerUpdates = sbClosure.allTargets.map(
            ({ glyphName, layerId }) => ({
                glyphName,
                layerId,
                layerData: sbModel
                    .findGlyph(glyphName)
                    .findDrawingById(layerId)
                    .toCompileJSON()
            })
        );
        debugMeta.sbTargets = sbLayerUpdates.map((u) => [
            u.glyphName,
            u.layerId,
            u.layerData.width
        ]);
        const sidebearingScenario = {
            name: '2-sidebearing-cascade-lana-hvar-wght400',
            baseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    baseState,
                    sbModel,
                    sbClosure.allTargets
                )
            ],
            subsetGlyphs: ['l', 'a', 'n', 'adieresis', 'dieresiscomb'],
            overlayOptions: {
                skip_kerning: true,
                skip_features: true,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: sbLayerUpdates,
                metadata: {
                    changedGlyphs: Array.from(sbClosure.affectedGlyphNames),
                    layerTargets: sbClosure.allTargets
                }
            },
            shape: {
                text: 'lanä',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 3. Anchor edit + automatic composite cascade ("lanä", a.top -> ä at wght:400) ---
        const anchorBaseData = cloneBaseData();
        const anchorBaseModel = Font.fromData(anchorBaseData);
        const anchorBaseMaster = findRegularMaster(anchorBaseModel);
        const anchorBaseAdieresis = findDrawingForMaster(
            anchorBaseModel,
            'adieresis',
            anchorBaseMaster.id
        );
        for (const comp of anchorBaseAdieresis.components || []) {
            comp.automaticAlignment = true;
        }
        expect(anchorBaseAdieresis.isAutomaticAlignedDrawing()).toBe(true);
        anchorBaseAdieresis.rebuildAutomaticComposition?.();
        const anchorBaseJson = anchorBaseModel.toJSON();
        const anchorBaseState = buildCommittedYDocState(anchorBaseJson);

        const anchorModel = Font.fromData(
            JSON.parse(JSON.stringify(anchorBaseJson))
        );
        const anchorMaster = findRegularMaster(anchorModel);
        const anchorDrawingA = findDrawingForMaster(
            anchorModel,
            'a',
            anchorMaster.id
        );
        const topAnchor = anchorDrawingA.anchors.find(
            (anc) => anc.name === 'top'
        );
        expect(topAnchor).toBeTruthy();
        topAnchor.x += 35;
        topAnchor.y += 55;
        const anchorClosure = computeDrawingRecompositionClosure({
            fontModel: anchorModel,
            sourceTargets: [{ glyphName: 'a', layerId: anchorDrawingA.id }],
            activeDrawingId: anchorDrawingA.id,
            editKinds: new Set(['anchor']),
            scope: 'all'
        });
        const anchorLayerUpdates = anchorClosure.allTargets.map(
            ({ glyphName, layerId }) => ({
                glyphName,
                layerId,
                layerData: anchorModel
                    .findGlyph(glyphName)
                    .findDrawingById(layerId)
                    .toCompileJSON()
            })
        );
        const anchorScenario = {
            name: '3-anchor-cascade-adieresis-wght400',
            baseState: anchorBaseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    anchorBaseState,
                    anchorModel,
                    anchorClosure.allTargets
                )
            ],
            subsetGlyphs: ['l', 'a', 'n', 'adieresis', 'dieresiscomb'],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: anchorLayerUpdates,
                metadata: {
                    changedGlyphs: Array.from(anchorClosure.affectedGlyphNames),
                    layerTargets: anchorClosure.allTargets
                }
            },
            shape: {
                text: 'lanä',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 4. LTR kerning + group members ("TATAVAVA" at wght:400) ---
        const ltrKernData = cloneBaseData();
        const ltrKernModel = Font.fromData(ltrKernData);
        const ltrMaster = findRegularMaster(ltrKernModel);
        const glyphT = ltrKernModel.findGlyph('T');
        const glyphA = ltrKernModel.findGlyph('A');
        const ltrFirstKey = glyphT.rightKerningGroup
            ? `@${glyphT.rightKerningGroup}`
            : 'T';
        const ltrSecondKey = glyphA.leftKerningGroup
            ? `@${glyphA.leftKerningGroup}`
            : 'A';
        setKerningPairValueOnStation(
            ltrMaster,
            ltrFirstKey,
            ltrSecondKey,
            -120,
            false
        );
        const ltrKerningScenario = {
            name: '4-ltr-group-kerning-TATAVAVA-wght400',
            baseState,
            committedState: buildCommittedYDocState(ltrKernModel.toJSON()),
            subsetGlyphs: ['T', 'A', 'V'],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                kerningUpdates: [
                    {
                        masterId: ltrMaster.id,
                        isRtl: false,
                        firstKey: ltrFirstKey,
                        secondKey: ltrSecondKey,
                        value: -120
                    }
                ]
            },
            shape: {
                text: 'TATAVAVA',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 5. RTL kerning + Arabic group members ("داراوارا" at wght:400) ---
        const rtlKernData = cloneBaseData();
        const rtlKernModel = Font.fromData(rtlKernData);
        const rtlMaster = findRegularMaster(rtlKernModel);
        const glyphDal = rtlKernModel.findGlyph('dal-ar');
        const glyphAlef = rtlKernModel.findGlyph('alef-ar');
        const rtlFirstKey = glyphDal?.leftKerningGroup
            ? `@${glyphDal.leftKerningGroup}`
            : 'dal-ar';
        const rtlSecondKey = glyphAlef?.rightKerningGroup
            ? `@${glyphAlef.rightKerningGroup}`
            : 'alef-ar';
        setKerningPairValueOnStation(
            rtlMaster,
            rtlFirstKey,
            rtlSecondKey,
            -95,
            true
        );
        const rtlKerningScenario = {
            name: '5-rtl-group-kerning-arabic-wght400',
            baseState,
            committedState: buildCommittedYDocState(rtlKernModel.toJSON()),
            subsetGlyphs: ['dal-ar', 'alef-ar', 'reh-ar', 'waw-ar'],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                kerningUpdates: [
                    {
                        masterId: rtlMaster.id,
                        isRtl: true,
                        firstKey: rtlFirstKey,
                        secondKey: rtlSecondKey,
                        value: -95
                    }
                ]
            },
            shape: {
                text: 'داراوارا',
                direction: 'rtl',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 6. Outline leftmost-node move on `l` -> LSB contour-shift cascade (`l` -> `n`) in "lanä" at wght:400 ---
        const lsbModel = Font.fromData(
            JSON.parse(JSON.stringify(anchorBaseJson))
        );
        const lsbMaster = findRegularMaster(lsbModel);
        const lsbDrawingL = findDrawingForMaster(lsbModel, 'l', lsbMaster.id);
        let lsbMinX = Infinity;
        for (const p of lsbDrawingL.paths || []) {
            for (const node of p.nodes || []) {
                if (node.x < lsbMinX) lsbMinX = node.x;
            }
        }
        expect(Number.isFinite(lsbMinX)).toBe(true);
        for (const p of lsbDrawingL.paths || []) {
            for (const node of p.nodes || []) {
                if (Math.abs(node.x - lsbMinX) <= 0.5) {
                    node.data.x -= 30;
                }
            }
        }
        const lanaSubset = ['l', 'a', 'n', 'adieresis', 'dieresiscomb'];
        const lsbLiveClosure = computeDrawingRecompositionClosure({
            fontModel: lsbModel,
            sourceTargets: [{ glyphName: 'l', layerId: lsbDrawingL.id }],
            activeDrawingId: lsbDrawingL.id,
            editKinds: new Set(['outline']),
            scope: 'visible',
            visibleGlyphNames: new Set(lanaSubset)
        });
        const lsbCommitClosure = computeDrawingRecompositionClosure({
            fontModel: lsbModel,
            sourceTargets: [{ glyphName: 'l', layerId: lsbDrawingL.id }],
            activeDrawingId: lsbDrawingL.id,
            editKinds: new Set(['outline']),
            scope: 'all'
        });
        expect(Array.from(lsbLiveClosure.affectedGlyphNames)).toEqual(
            expect.arrayContaining(['l', 'n'])
        );
        expect(Array.from(lsbCommitClosure.affectedGlyphNames)).toEqual(
            expect.arrayContaining(['l', 'n'])
        );
        const lsbLayerUpdates = lsbLiveClosure.allTargets.map(
            ({ glyphName, layerId }) => ({
                glyphName,
                layerId,
                layerData: lsbModel
                    .findGlyph(glyphName)
                    .findDrawingById(layerId)
                    .toCompileJSON()
            })
        );
        const lsbOutlineScenario = {
            name: '6-outline-leftmost-node-lsb-cascade-lana-wght400',
            baseState: anchorBaseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    anchorBaseState,
                    lsbModel,
                    lsbCommitClosure.allTargets
                )
            ],
            subsetGlyphs: lanaSubset,
            overlayOptions: {
                skip_kerning: true,
                skip_features: true,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: lsbLayerUpdates,
                metadata: {
                    changedGlyphs: Array.from(
                        lsbLiveClosure.affectedGlyphNames
                    ),
                    layerTargets: lsbLiveClosure.allTargets
                }
            },
            shape: {
                text: 'lanä',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 7. Outline rightmost-node move on `l` -> RSB transitive cascade (`l` -> `n` -> `a` -> `adieresis`) after live-drag convergence ---
        const rsbModel = Font.fromData(
            JSON.parse(JSON.stringify(anchorBaseJson))
        );
        const rsbMaster = findRegularMaster(rsbModel);
        const rsbDrawingL = findDrawingForMaster(rsbModel, 'l', rsbMaster.id);
        let rsbMaxX = -Infinity;
        for (const p of rsbDrawingL.paths || []) {
            for (const node of p.nodes || []) {
                if (node.x > rsbMaxX) rsbMaxX = node.x;
            }
        }
        expect(Number.isFinite(rsbMaxX)).toBe(true);
        for (const p of rsbDrawingL.paths || []) {
            for (const node of p.nodes || []) {
                if (Math.abs(node.x - rsbMaxX) <= 0.5) {
                    node.data.x += 35;
                }
            }
        }
        const rsbLiveClosure = computeDrawingRecompositionClosure({
            fontModel: rsbModel,
            sourceTargets: [{ glyphName: 'l', layerId: rsbDrawingL.id }],
            activeDrawingId: rsbDrawingL.id,
            editKinds: new Set(['outline']),
            scope: 'visible',
            visibleGlyphNames: new Set(lanaSubset)
        });
        const rsbCommitClosure = computeDrawingRecompositionClosure({
            fontModel: rsbModel,
            sourceTargets: [{ glyphName: 'l', layerId: rsbDrawingL.id }],
            activeDrawingId: rsbDrawingL.id,
            editKinds: new Set(['outline']),
            scope: 'all'
        });
        expect(Array.from(rsbLiveClosure.affectedGlyphNames)).toEqual(
            expect.arrayContaining(['l', 'n', 'a', 'adieresis'])
        );
        expect(Array.from(rsbCommitClosure.affectedGlyphNames)).toEqual(
            expect.arrayContaining(['l', 'n', 'a', 'adieresis'])
        );
        const rsbLayerUpdates = rsbLiveClosure.allTargets.map(
            ({ glyphName, layerId }) => ({
                glyphName,
                layerId,
                layerData: rsbModel
                    .findGlyph(glyphName)
                    .findDrawingById(layerId)
                    .toCompileJSON()
            })
        );
        const rsbOutlineScenario = {
            name: '7-outline-rightmost-node-rsb-cascade-lana-wght400',
            baseState: anchorBaseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    anchorBaseState,
                    rsbModel,
                    rsbCommitClosure.allTargets
                )
            ],
            subsetGlyphs: lanaSubset,
            overlayOptions: {
                skip_kerning: true,
                skip_features: true,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: rsbLayerUpdates,
                metadata: {
                    changedGlyphs: Array.from(
                        rsbLiveClosure.affectedGlyphNames
                    ),
                    layerTargets: rsbLiveClosure.allTargets
                }
            },
            shape: {
                text: 'lanä',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 8. RTL kerning with Arabic combining marks & composites ("دَارَاوَارَا" at wght:400, CM-1) ---
        const rtlMarkKernScenario = {
            name: '8-rtl-kerning-with-marks-and-composites-wght400',
            baseState,
            committedState: buildCommittedYDocState(rtlKernModel.toJSON()),
            subsetGlyphs: [
                'dal-ar',
                'alef-ar',
                'reh-ar',
                'waw-ar',
                'fatha-ar',
                'damma-ar'
            ],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                kerningUpdates: [
                    {
                        masterId: rtlMaster.id,
                        isRtl: true,
                        firstKey: rtlFirstKey,
                        secondKey: rtlSecondKey,
                        value: -95
                    }
                ]
            },
            shape: {
                text: 'دَارَاوَارَا',
                direction: 'rtl',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 9. Live overlay on a glyph with fip001-boolean subtraction paths ---
        const boolBaseData = cloneBaseData();
        const boolBaseModel = Font.fromData(boolBaseData);
        const boolGlyphA = boolBaseModel.findGlyph('a');
        for (const drawing of boolGlyphA.drawings) {
            if (drawing.is_background) continue;
            const w = Math.max(400, Math.round(drawing.width || 500));
            const outer = {
                nodes: [
                    { x: 40, y: 0, nodetype: 'Line' },
                    { x: w - 40, y: 0, nodetype: 'Line' },
                    { x: w - 40, y: 500, nodetype: 'Line' },
                    { x: 40, y: 500, nodetype: 'Line' }
                ],
                closed: true,
                format_specific: {}
            };
            const cutter = {
                nodes: [
                    { x: 120, y: 120, nodetype: 'Line' },
                    { x: 240, y: 120, nodetype: 'Line' },
                    { x: 240, y: 260, nodetype: 'Line' },
                    { x: 120, y: 260, nodetype: 'Line' }
                ],
                closed: true,
                format_specific: {}
            };
            drawing.data.shapes = [outer, cutter];
            const pathObj = drawing.paths[drawing.paths.length - 1];
            pathObj.boolean.isSubtraction = true;
        }
        const boolBaseJson = boolBaseModel.toJSON();
        const boolBaseState = buildCommittedYDocState(boolBaseJson);
        const boolEditModel = Font.fromData(
            JSON.parse(JSON.stringify(boolBaseJson))
        );
        const boolMaster = findRegularMaster(boolEditModel);
        const boolDrawingA = findDrawingForMaster(
            boolEditModel,
            'a',
            boolMaster.id
        );
        const boolCutter = boolDrawingA.paths[boolDrawingA.paths.length - 1];
        expect(boolCutter.boolean.isSubtraction).toBe(true);
        for (const node of boolCutter.nodes) {
            node.data.x += 40;
            node.data.y += 30;
        }
        const boolTargets = [{ glyphName: 'a', layerId: boolDrawingA.id }];
        const boolScenario = {
            name: '9-fip001-boolean-subtraction-drag-wght400',
            baseState: boolBaseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    boolBaseState,
                    boolEditModel,
                    boolTargets
                )
            ],
            subsetGlyphs: ['l', 'a', 'n'],
            overlayOptions: {
                skip_kerning: true,
                skip_features: true,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: [
                    {
                        glyphName: 'a',
                        layerId: boolDrawingA.id,
                        layerData: boolDrawingA.toCompileJSON()
                    }
                ],
                metadata: {
                    changedGlyphs: ['a'],
                    layerTargets: boolTargets
                }
            },
            shape: {
                text: 'lan',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 10. Live overlay on a variation (bracket) drawing ---
        const varBaseData = cloneBaseData();
        const varRawGlyphA = varBaseData.glyphs.find((g) => g.name === 'a');
        const varDefaultRawLayers = (varRawGlyphA.layers || []).filter(
            (l) => !l.is_background && l.master?.type === 'DefaultForMaster'
        );
        expect(varDefaultRawLayers.length).toBeGreaterThan(1);
        const wghtDesignVals = (varBaseData.masters || [])
            .map((m) => m.location?.wght)
            .filter((v) => typeof v === 'number');
        const bracketMin = Math.round(
            (Math.min(...wghtDesignVals) + Math.max(...wghtDesignVals)) / 2
        );
        const maxWghtMaster = (varBaseData.masters || []).reduce((best, m) =>
            (m.location?.wght ?? -Infinity) > (best.location?.wght ?? -Infinity)
                ? m
                : best
        );
        for (const src of varDefaultRawLayers) {
            const varLayer = JSON.parse(JSON.stringify(src));
            varLayer.id = `bracket-500-${src.master.master}`;
            varLayer.master = {
                type: 'AssociatedWithMaster',
                master: src.master.master
            };
            varLayer.format_specific = {
                ...(varLayer.format_specific || {}),
                'com.schriftgestalt.Glyphs.attr': {
                    axisRules: [{ min: bracketMin }]
                }
            };
            varRawGlyphA.layers.push(varLayer);
        }
        const varTargetStationId = maxWghtMaster.id;
        const varBaseModel = Font.fromData(varBaseData);
        const varBaseJson = varBaseModel.toJSON();
        const varBaseState = buildCommittedYDocState(varBaseJson);
        const varEditModel = Font.fromData(
            JSON.parse(JSON.stringify(varBaseJson))
        );
        const varDrawingA = varEditModel
            .findGlyph('a')
            .findDrawingById(`bracket-500-${varTargetStationId}`);
        expect(varDrawingA).toBeDefined();
        varDrawingA.paths[0].nodes[0].data.x += 55;
        varDrawingA.paths[0].nodes[0].data.y -= 35;
        const varTargets = [{ glyphName: 'a', layerId: varDrawingA.id }];
        const varBracketScenario = {
            name: '10-variation-bracket-layer-drag-wght800',
            baseState: varBaseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    varBaseState,
                    varEditModel,
                    varTargets
                )
            ],
            subsetGlyphs: ['l', 'a', 'n'],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: [
                    {
                        glyphName: 'a',
                        layerId: varDrawingA.id,
                        layerData: varDrawingA.toCompileJSON()
                    }
                ],
                metadata: {
                    changedGlyphs: ['a'],
                    layerTargets: varTargets
                }
            },
            shape: {
                text: 'lan',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 11. Component transform drag inside a composite whose base defines GPOS anchors ---
        const compBaseData = cloneBaseData();
        const compBaseModel = Font.fromData(compBaseData);
        const compMaster = findRegularMaster(compBaseModel);
        const compDrawing = findDrawingForMaster(
            compBaseModel,
            'adieresis',
            compMaster.id
        );
        // Disable automatic alignment so component transforms are explicit.
        for (const comp of compDrawing.components || []) {
            if (comp.data.format_specific) {
                comp.data.format_specific[
                    'com.schriftgestalt.Glyphs.alignment'
                ] = -1;
            }
        }
        const compBaseJson = compBaseModel.toJSON();
        const compBaseState = buildCommittedYDocState(compBaseJson);
        const compEditModel = Font.fromData(
            JSON.parse(JSON.stringify(compBaseJson))
        );
        const compEditDrawing = findDrawingForMaster(
            compEditModel,
            'adieresis',
            compMaster.id
        );
        expect(compEditDrawing.components.length).toBeGreaterThan(0);
        const compToMove = compEditDrawing.components[0];
        if (Array.isArray(compToMove.data.transform)) {
            compToMove.data.transform[4] += 40;
            compToMove.data.transform[5] += 20;
        } else if (compToMove.data.transform?.translation) {
            compToMove.data.transform.translation[0] += 40;
            compToMove.data.transform.translation[1] += 20;
        } else {
            compToMove.data.transform = {
                translation: [40, 20],
                scale: [1, 1],
                rotation: 0,
                skew: [0, 0]
            };
        }
        const compTargets = [
            { glyphName: 'adieresis', layerId: compEditDrawing.id }
        ];
        const compTransformScenario = {
            name: '11-composite-component-transform-drag-gpos-anchors-wght400',
            baseState: compBaseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    compBaseState,
                    compEditModel,
                    compTargets
                )
            ],
            subsetGlyphs: ['a', 'adieresis', 'dieresiscomb', 'acutecomb'],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: [
                    {
                        glyphName: 'adieresis',
                        layerId: compEditDrawing.id,
                        layerData: compEditDrawing.toCompileJSON()
                    }
                ],
                metadata: {
                    changedGlyphs: ['adieresis'],
                    layerTargets: compTargets
                }
            },
            shape: {
                text: 'ä\u0301',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 12. Deleting the last kerning pair (`value: null`) via live kerning overlay ---
        const delKernBaseData = cloneBaseData();
        for (const master of delKernBaseData.masters || []) {
            master.kerning = {};
            master.kerning_rtl = {};
        }
        delKernBaseData.first_kern_groups = {};
        delKernBaseData.second_kern_groups = {};
        if (delKernBaseData.format_specific) {
            delete delKernBaseData.format_specific[
                'com.schriftgestalt.Glyphs.kerningRTL'
            ];
        }
        const delKernBaseModel = Font.fromData(delKernBaseData);
        const delKernMaster = findRegularMaster(delKernBaseModel);
        setKerningPairValueOnStation(delKernMaster, 'T', 'A', -85, false);
        const delKernBaseJson = delKernBaseModel.toJSON();
        const delKernBaseState = buildCommittedYDocState(delKernBaseJson);
        const delKernCommittedModel = Font.fromData(
            JSON.parse(JSON.stringify(delKernBaseJson))
        );
        const delKernCommittedMaster = findRegularMaster(delKernCommittedModel);
        setKerningPairValueOnStation(
            delKernCommittedMaster,
            'T',
            'A',
            null,
            false
        );
        const delKernScenario = {
            name: '12-delete-last-kerning-pair-gpos-splice-wght400',
            baseState: delKernBaseState,
            committedState: buildCommittedYDocState(
                delKernCommittedModel.toJSON()
            ),
            subsetGlyphs: ['T', 'A'],
            overlayOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                kerningUpdates: [
                    {
                        masterId: delKernMaster.id,
                        isRtl: false,
                        firstKey: 'T',
                        secondKey: 'A',
                        value: null
                    }
                ]
            },
            shape: {
                text: 'TATA',
                direction: 'ltr',
                variationsList: VARIATION_LOCATIONS
            }
        };

        // --- 13. Cold LAST_COMPILED_TTF_CACHE fallback with OUTLINE_LIVE_OVERRIDES (CM-1) ---
        const coldModel = Font.fromData(cloneBaseData());
        const coldMaster = findRegularMaster(coldModel);
        const coldDrawingAlef = findDrawingForMaster(
            coldModel,
            'alef-ar',
            coldMaster.id
        );
        const coldFirstPath = coldDrawingAlef.paths?.[0];
        expect(coldFirstPath && coldFirstPath.nodes.length > 0).toBe(true);
        coldFirstPath.nodes[0].data.x += 25;
        coldFirstPath.nodes[0].data.y += 15;
        const coldTargets = [
            { glyphName: 'alef-ar', layerId: coldDrawingAlef.id }
        ];
        const coldOutlineLiveScenario = {
            name: '13-cold-ttf-cache-outline-live-overrides-arabic-wght400',
            baseState,
            commitYjsUpdates: [
                buildIncrementalLayerCommitUpdate(
                    baseState,
                    coldModel,
                    coldTargets
                )
            ],
            subsetGlyphs: ['dal-ar', 'alef-ar', 'reh-ar', 'waw-ar'],
            // `skip_outlines: true` skips storing LAST_COMPILED_TTF_CACHE so the
            // live preview runs on a cold TTF cache under OUTLINE_LIVE_OVERRIDES.
            baseOptions: {
                skip_kerning: false,
                skip_features: false,
                skip_outlines: true,
                produce_varc_table: false
            },
            overlayOptions: {
                skip_kerning: true,
                skip_features: true,
                skip_outlines: false,
                produce_varc_table: false
            },
            overlay: {
                layerUpdates: [
                    {
                        glyphName: 'alef-ar',
                        layerId: coldDrawingAlef.id,
                        layerData: coldDrawingAlef.toCompileJSON()
                    }
                ],
                metadata: {
                    changedGlyphs: ['alef-ar'],
                    layerTargets: coldTargets
                }
            },
            shape: {
                text: 'داراوارا',
                direction: 'rtl',
                variationsList: VARIATION_LOCATIONS
            }
        };

        const results = runParityScenarios([
            outlineScenario,
            sidebearingScenario,
            anchorScenario,
            ltrKerningScenario,
            rtlKerningScenario,
            lsbOutlineScenario,
            rsbOutlineScenario,
            rtlMarkKernScenario,
            boolScenario,
            varBracketScenario,
            compTransformScenario,
            delKernScenario,
            coldOutlineLiveScenario
        ]);
        resultsByName = new Map(results.map((r) => [r.name, r]));
    });

    test.each([
        ['1-outline-edit-wght400', 400],
        ['2-sidebearing-cascade-lana-hvar-wght400', 400],
        ['3-anchor-cascade-adieresis-wght400', 400],
        ['4-ltr-group-kerning-TATAVAVA-wght400', 400],
        ['5-rtl-group-kerning-arabic-wght400', 400],
        ['6-outline-leftmost-node-lsb-cascade-lana-wght400', 400],
        ['7-outline-rightmost-node-rsb-cascade-lana-wght400', 400],
        ['8-rtl-kerning-with-marks-and-composites-wght400', 400],
        ['9-fip001-boolean-subtraction-drag-wght400', 400],
        ['10-variation-bracket-layer-drag-wght800', 800],
        ['11-composite-component-transform-drag-gpos-anchors-wght400', 400],
        ['12-delete-last-kerning-pair-gpos-splice-wght400', 400],
        ['13-cold-ttf-cache-outline-live-overrides-arabic-wght400', 400]
    ])(
        '%s matches authoritative full fontc catch-up compile 100% point-for-point across wght 200/300/400/600/800',
        (name, checkWght) => {
            const result = resultsByName.get(name);
            expect(result).toBeDefined();
            expect(result.overlayByLocation).toHaveLength(
                VARIATION_LOCATIONS.length
            );
            // Prove the edit actually changed the shaped output at the edited station (no vacuous pass).
            const baseAtEdited = result.baselineByLocation.find(
                (entry) => entry.variations.wght === checkWght
            );
            const overlayAtEdited = result.overlayByLocation.find(
                (entry) => entry.variations.wght === checkWght
            );
            expect(overlayAtEdited.glyphs.length).toBeGreaterThan(0);
            expect(overlayAtEdited.glyphs).not.toEqual(baseAtEdited.glyphs);
            // Prove 100% point-identity between live overlay and full fontc
            // catch-up compile at EVERY variation location (default master,
            // interpolated, non-default master, extreme master).
            expect(result.overlayByLocation).toEqual(result.fullByLocation);
        }
    );
});
