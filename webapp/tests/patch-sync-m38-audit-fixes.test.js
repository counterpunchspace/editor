jest.mock('tippy.js', () =>
    jest.fn((_element, props) => {
        const popper = global.document.createElement('div');
        return {
            props,
            popper,
            state: { isVisible: false },
            setContent: jest.fn(),
            setProps: jest.fn(),
            show: jest.fn(),
            hide: jest.fn(),
            destroy: jest.fn()
        };
    })
);

const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');
require('../js/font-info');

const FontInfoManagerProto = Object.getPrototypeOf(window.fontInfoManager);

function makeFontJson() {
    return {
        upm: 1000,
        note: 'initial note',
        custom_ot_values: { os2_vendor_id: 'ABCD' },
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: { Ascender: 800 },
                kerning: { 'A:V': -50 },
                kerning_rtl: { 'alef:beh': -20 },
                guides: [
                    {
                        id: 'G1',
                        name: 'cap',
                        pos: { x: 0, y: 700, angle: 0 }
                    }
                ],
                format_specific: {
                    'com.counterpunch.test': { nested: [1, 2] }
                }
            },
            {
                id: 'M2',
                name: { dflt: 'Bold' },
                location: { wght: 700 },
                metrics: { Ascender: 810 },
                kerning: {},
                kerning_rtl: {},
                guides: []
            }
        ],
        instances: [
            {
                id: 'I1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                linked_style: 'Bold'
            }
        ],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                codepoints: [0x0041],
                exported: true,
                layers: [
                    {
                        id: 'L1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                name: 'B',
                category: 'Base',
                codepoints: [0x0042, 0x0043],
                exported: true,
                layers: [
                    {
                        id: 'L2',
                        width: 620,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 38 sync / model / font-info audit fixes', () => {
    afterEach(() => {
        delete window.currentFontModel;
        delete window.patchSyncEngine;
        document.body.innerHTML = '';
    });

    test('#1754.1: clearing font.note, instance.linked_style, and font.custom_ot_values updates local Babelfont model', () => {
        const font = new Font(makeFontJson());
        window.currentFontModel = font;
        const manager = Object.create(FontInfoManagerProto);

        manager.applyLocalRootFontFieldValue('note', undefined);
        expect(font.note).toBeUndefined();

        manager.applyLocalInstanceFieldValue(0, 'linked_style', undefined);
        expect(font.instances[0].linked_style).toBeUndefined();

        manager.applyLocalCustomOTValue('os2_vendor_id', undefined);
        expect(font.custom_ot_values).toBeUndefined();
    });

    test('#1754.2: cloneStationRecord deep-clones kerning_rtl, guides (including guide.pos), and format_specific', () => {
        const fontJson = makeFontJson();
        const font = new Font(fontJson);
        window.currentFontModel = font;

        let capturedOld = null;
        let capturedNew = null;
        let recordingSuppressed = false;
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            runWithoutRecording: (fn) => {
                recordingSuppressed = true;
                try {
                    return fn();
                } finally {
                    recordingSuppressed = false;
                }
            },
            recordChange: (_path, _prop, oldVal, newVal) => {
                if (recordingSuppressed) return;
                capturedOld = oldVal;
                capturedNew = newVal;
            },
            applySyntheticChangeSet: (_label, ops) => {
                capturedOld = ops[0].oldValue;
                capturedNew = ops[0].newValue;
            }
        };

        const manager = Object.create(FontInfoManagerProto);
        manager.selectedStationIndex = 0;
        manager.selectedStationIndices = new Set([0]);
        manager.forceRefreshVisibleStationsContent = jest.fn();

        manager.reorderStationsList(0, 2);

        expect(Array.isArray(capturedOld)).toBe(true);
        expect(Array.isArray(capturedNew)).toBe(true);

        const oldM1 = capturedOld.find((s) => s.id === 'M1');
        const newM1 = capturedNew.find((s) => s.id === 'M1');
        expect(oldM1).toBeDefined();
        expect(newM1).toBeDefined();

        // Mutating nested fields on the live station must not alias either snapshot.
        const liveM1 = font.stations.find((s) => s.id === 'M1');
        liveM1.data.kerning_rtl['alef:beh'] = -999;
        liveM1.data.guides[0].pos.y = 9999;
        liveM1.data.guides.push({
            id: 'G2',
            name: 'extra',
            pos: { x: 1, y: 2, angle: 0 }
        });
        liveM1.data.format_specific['com.counterpunch.test'].nested.push(3);

        expect(oldM1.kerning_rtl['alef:beh']).toBe(-20);
        expect(newM1.kerning_rtl['alef:beh']).toBe(-20);
        expect(oldM1.guides).toHaveLength(1);
        expect(oldM1.guides[0].pos.y).toBe(700);
        expect(newM1.guides).toHaveLength(1);
        expect(newM1.guides[0].pos.y).toBe(700);
        expect(oldM1.format_specific['com.counterpunch.test'].nested).toEqual([
            1, 2
        ]);
        expect(newM1.format_specific['com.counterpunch.test'].nested).toEqual([
            1, 2
        ]);
    });

    test('#1755.2: openCompileFilterPicker closes via bindModalEscape and Features Escape respects defaultPrevented', () => {
        const font = new Font(makeFontJson());
        window.currentFontModel = font;

        const manager = Object.create(FontInfoManagerProto);
        manager.compileFilterPicker = null;

        manager.openCompileFilterPicker();
        expect(document.querySelector('.info-popup-overlay')).not.toBeNull();
        expect(manager.compileFilterPicker).not.toBeNull();

        // Dispatch Escape on document body (outside overlay focus) — bindModalEscape handles it.
        const escapeEvent = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true
        });
        document.body.dispatchEvent(escapeEvent);
        expect(escapeEvent.defaultPrevented).toBe(true);
        expect(document.querySelector('.info-popup-overlay')).toBeNull();
        expect(manager.compileFilterPicker).toBeNull();

        // Features search Escape handler must ignore already-prevented Escape events.
        const input = document.createElement('input');
        input.id = 'fontinfo-search-input';
        input.value = 'liga';
        document.body.appendChild(input);

        manager.currentTab = 'features';
        manager.searchTerms = ['liga'];
        manager.isViewActive = () => true;
        manager.applyFeaturesSearch = jest.fn();
        manager.initFeaturesSearch();

        const preventedEscape = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true
        });
        preventedEscape.preventDefault();
        document.dispatchEvent(preventedEscape);
        expect(manager.searchTerms).toEqual(['liga']);
        expect(input.value).toBe('liga');
    });

    test('#1755.3: Font.findGlyphByCodepoint caches hits and stays accurate across mutations, duplicates, and adds/removes', () => {
        const font = new Font(makeFontJson());

        // Warm cache + verify hits & misses
        expect(font.findGlyphByCodepoint(0x0041)?.name).toBe('A');
        expect(font.findGlyphByCodepoint(0x0042)?.name).toBe('B');
        expect(font.findGlyphByCodepoint(0x0043)?.name).toBe('B');
        expect(font.findGlyphByCodepoint(0x005a)).toBeUndefined();

        // Mutate codepoints via Glyph setter
        font.findGlyph('B').codepoints = [0x0044];
        expect(font.findGlyphByCodepoint(0x0042)).toBeUndefined();
        expect(font.findGlyphByCodepoint(0x0044)?.name).toBe('B');

        // Duplicate codepoints: first glyph in array order must win
        const dup = font.addGlyph('A.dup', 'Base');
        dup.codepoints = [0x0041];
        expect(font.findGlyphByCodepoint(0x0041)?.name).toBe('A');

        // Remove first glyph → second glyph with same codepoint now wins
        font.removeGlyph('A');
        expect(font.findGlyphByCodepoint(0x0041)?.name).toBe('A.dup');

        // Direct raw mutation fallback still stays accurate
        font.getRustDocView().glyphs[0].codepoints = [0x0045];
        expect(font.findGlyphByCodepoint(0x0044)).toBeUndefined();
        expect(font.findGlyphByCodepoint(0x0045)?.name).toBe('B');
    });

    test('#1755.6a: PatchSyncEngine.encodeDocumentSet supports copyBytes: false while defaulting to isolated copies', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());

        const copied1 = engine.encodeDocumentSet();
        const copied2 = engine.encodeDocumentSet();
        const shared1 = engine.encodeDocumentSet({ copyBytes: false });
        const shared2 = engine.encodeDocumentSet({ copyBytes: false });

        expect(shared1.length).toBe(copied1.length);
        for (let i = 0; i < shared1.length; i += 1) {
            expect(shared1[i].documentId).toBe(copied1[i].documentId);
            expect(Array.from(shared1[i].bytes)).toEqual(
                Array.from(copied1[i].bytes)
            );
            // Default copyBytes: true produces distinct buffers; copyBytes: false shares cached views.
            expect(copied1[i].bytes).not.toBe(copied2[i].bytes);
            expect(shared1[i].bytes).toBe(shared2[i].bytes);
        }
    });

    test('#1831: listSparseWriteBlockers resolves evicted source glyphs from live catalog and reports evicted dependents', () => {
        const fontJson = makeFontJson();
        fontJson.glyphs.push(
            {
                name: 'dieresiscomb',
                category: 'Mark',
                codepoints: [0x0308],
                exported: true,
                layers: [
                    {
                        id: 'L_dieresis',
                        width: 0,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                name: 'idieresis',
                category: 'Base',
                codepoints: [0x00ef],
                exported: true,
                layers: [
                    {
                        id: 'L_idieresis',
                        width: 300,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'comp-1',
                                reference: 'dieresiscomb',
                                transform: { translation: [0, 0] }
                            }
                        ],
                        anchors: []
                    }
                ]
            }
        );

        const {
            applyCloudOwnedData
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const {
            buildFontDepsIndex,
            writeFontDepsYMap
        } = require('../js/filesystem-plugins/cloud-font-deps');

        applyCloudOwnedData(fontJson);
        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);
        writeFontDepsYMap(
            engine.depsDoc.getMap('deps'),
            buildFontDepsIndex(engine.getFontJsonSnapshot())
        );

        const keepId = engine
            .glyphDocumentIdForName('A')
            .replace(/^glyph:/, '');
        const markDocId = engine.glyphDocumentIdForName('dieresiscomb');
        const compDocId = engine.glyphDocumentIdForName('idieresis');

        engine.beginSparseWorkingSet([keepId]);
        engine.unloadCleanGlyphDocuments([keepId]);

        expect(engine.hasResidentGlyphDocument(markDocId)).toBe(false);
        expect(engine.hasResidentGlyphDocument(compDocId)).toBe(false);

        const blockers = engine.listSparseWriteBlockers(['dieresiscomb']);
        expect(blockers).toEqual(['idieresis']);
    });
});
