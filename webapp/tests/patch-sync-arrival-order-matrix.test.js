import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    openRustDoc,
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    hydrateCloudGlyphsBatchInRust
} from '../js/rust-doc-store';
import { FONT_CORE_DOCUMENT_ID } from '../js/filesystem-plugins/cloud-document-set';
import { FONT_FEATURES_DOCUMENT_ID } from '../js/filesystem-plugins/cloud-room-layout';
import { diffFontDataToPatchPairs } from '../js/font-data-diff';
import { fontCompilation } from '../js/font-compilation';
import '../js/change-bridge-init';

function makeGlyph(name, id, codepoints = [], width = 500) {
    return {
        name,
        id,
        category: 'Base',
        codepoints,
        exported: true,
        layers: [
            {
                id: 'M1',
                name: 'Regular',
                master: { type: 'DefaultForMaster', master: 'M1' },
                width,
                shapes: [],
                anchors: [],
                guides: []
            }
        ]
    };
}

function makeFontJson(glyphs, options = {}) {
    return {
        upm: options.upm ?? 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                kerning: options.kerning ?? { 'g0:g1': -42 },
                kerning_rtl: options.kerning_rtl ?? {}
            }
        ],
        instances: [],
        features: options.features ?? {
            classes: { base: { code: 'g0 g1' } },
            prefixes: {
                languagesystems: { code: 'languagesystem DFLT dflt;' }
            },
            features: [['ss01', { code: 'sub g0 by g1;', automatic: false }]]
        },
        glyphs,
        glyphOrder: glyphs.map((g) => g.name),
        glyphCatalog: Object.fromEntries(
            glyphs.map((g) => [
                g.id,
                { name: g.name, codepoints: g.codepoints ?? [] }
            ])
        )
    };
}

function makeLayout2Engine(name, fontJson) {
    const engine = new PatchSyncEngine(name);
    const docHandle = openRustDoc(JSON.parse(JSON.stringify(fontJson)));
    engine.setFontJson(createRustDocRootView(docHandle));
    engine.initFromJson(createRustDocRootView(docHandle));
    engine.adoptRoomLayout({
        version: 2,
        catalogBuckets: 1,
        kerningBuckets: 1
    });
    return {
        engine,
        docHandle,
        cleanup: () => {
            engine.destroy();
            closeRustDoc(docHandle);
        }
    };
}

function makeEmptyReceiver(name) {
    const engine = new PatchSyncEngine(name);
    const docHandle = openRustDoc({
        upm: 1000,
        axes: [],
        masters: [],
        instances: [],
        glyphs: []
    });
    engine.setFontJson(createRustDocRootView(docHandle));
    const events = [];
    engine.setCatchUpReconciliationCallback((event) => events.push(event));
    return {
        engine,
        docHandle,
        events,
        cleanup: () => {
            engine.destroy();
            closeRustDoc(docHandle);
        }
    };
}

function commitSourceOps(engine, ops) {
    engine.beginTransaction('matrix-edit', null, {
        compileChangeSource: ops[0]?.compileChangeSource ?? 'matrix-edit',
        compileEditType: null
    });
    engine._queueOrCommitOperations(ops);
    engine.endTransaction();
}

function shardById(shards, documentId) {
    const found = shards.find((s) => s.documentId === documentId);
    if (!found) throw new Error(`Missing shard ${documentId}`);
    return found;
}

describe('PatchSyncEngine arrival-order permutation matrix (Layout 2 & Catch-Up Reconciliation)', () => {
    describe('1. font-core vs glyph:* Add (both orders)', () => {
        test.each(['core-first', 'glyph-first'])(
            'converges identically when %s',
            (order) => {
                const initialFont = makeFontJson([
                    makeGlyph('g0', 'id-g0', [0x41], 500)
                ]);
                const src = makeLayout2Engine(`src-add-${order}`, initialFont);
                const dst = makeEmptyReceiver(`dst-add-${order}`);
                try {
                    dst.engine.applyDocumentSetState(
                        src.engine.encodeDocumentSet()
                    );
                    dst.events.length = 0;

                    // Source adds g1.
                    const newGlyph = makeGlyph('g1', 'id-g1', [0x42], 620);
                    commitSourceOps(src.engine, [
                        {
                            op: 'add',
                            path: ['glyphs', 'g1'],
                            oldValue: undefined,
                            newValue: newGlyph,
                            compileChangeSource: 'add-glyph'
                        },
                        {
                            op: 'set',
                            path: ['glyphOrder'],
                            oldValue: ['g0'],
                            newValue: ['g0', 'g1'],
                            compileChangeSource: 'add-glyph'
                        },
                        {
                            op: 'set',
                            path: ['glyphCatalog', 'id-g1'],
                            oldValue: undefined,
                            newValue: { name: 'g1', codepoints: [0x42] },
                            compileChangeSource: 'cloud-catalog'
                        }
                    ]);

                    const coreBytes = src.engine.encodeDocumentState(
                        FONT_CORE_DOCUMENT_ID
                    );
                    const glyphBytes =
                        src.engine.encodeDocumentState('glyph:id-g1');
                    const catalogBytes =
                        src.engine.encodeDocumentState('catalog:0');

                    if (order === 'core-first') {
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'catalog:0',
                            catalogBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'glyph:id-g1',
                            glyphBytes
                        );
                    } else {
                        dst.engine.applyDocumentCatchUp(
                            'glyph:id-g1',
                            glyphBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'catalog:0',
                            catalogBytes
                        );
                    }

                    const docView = dst.engine.getDocView();
                    expect(docView.glyphOrder).toEqual(['g0', 'g1']);
                    expect(docView.glyphs.map((g) => g.name)).toEqual([
                        'g0',
                        'g1'
                    ]);
                    expect(docView.glyphs[1].layers[0].width).toBe(620);

                    const captured = dst.engine.captureYDocFontJson();
                    expect(captured.glyphOrder).toEqual(['g0', 'g1']);
                    expect(captured.glyphs.map((g) => g.name)).toEqual([
                        'g0',
                        'g1'
                    ]);

                    const glyphEvent = dst.events.find(
                        (e) => e.documentId === 'glyph:id-g1'
                    );
                    expect(glyphEvent).toBeDefined();
                    expect(glyphEvent.kind).toBe('glyph');
                    expect(glyphEvent.firstTimeHydration).toBe(true);
                    expect(glyphEvent.topology.glyphAdded).toContain('g1');
                    expect(glyphEvent.affectedGlyphNames).toContain('g1');
                } finally {
                    src.cleanup();
                    dst.cleanup();
                }
            }
        );
    });

    describe('2. font-core vs glyph:* Delete (both orders + late stale pre-delete catch-up)', () => {
        test.each(['core-first', 'glyph-first'])(
            'converges identically on delete when %s and rejects late stale pre-delete catch-up',
            (order) => {
                const initialFont = makeFontJson([
                    makeGlyph('g0', 'id-g0', [0x41], 500),
                    makeGlyph('g1', 'id-g1', [0x42], 600)
                ]);
                const src = makeLayout2Engine(`src-del-${order}`, initialFont);
                const dst = makeEmptyReceiver(`dst-del-${order}`);
                try {
                    const preDeleteGlyphBytes =
                        src.engine.encodeDocumentState('glyph:id-g1');
                    dst.engine.applyDocumentSetState(
                        src.engine.encodeDocumentSet()
                    );
                    dst.events.length = 0;

                    // Source deletes g1 and tombstones it in catalog.
                    commitSourceOps(src.engine, [
                        {
                            op: 'remove',
                            path: ['glyphs', 'g1'],
                            oldValue: makeGlyph('g1', 'id-g1', [0x42], 600),
                            newValue: undefined,
                            compileChangeSource: 'delete-glyph'
                        },
                        {
                            op: 'set',
                            path: ['glyphOrder'],
                            oldValue: ['g0', 'g1'],
                            newValue: ['g0'],
                            compileChangeSource: 'delete-glyph'
                        },
                        {
                            op: 'set',
                            path: ['glyphCatalog', 'id-g1'],
                            oldValue: { name: 'g1', codepoints: [0x42] },
                            newValue: {
                                name: 'g1',
                                codepoints: [],
                                deleted: true
                            },
                            compileChangeSource: 'cloud-catalog'
                        }
                    ]);

                    const coreBytes = src.engine.encodeDocumentState(
                        FONT_CORE_DOCUMENT_ID
                    );
                    const glyphBytes =
                        src.engine.encodeDocumentState('glyph:id-g1');
                    const catalogBytes =
                        src.engine.encodeDocumentState('catalog:0');

                    if (order === 'core-first') {
                        dst.engine.applyDocumentCatchUp(
                            'catalog:0',
                            catalogBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'glyph:id-g1',
                            glyphBytes
                        );
                    } else {
                        dst.engine.applyDocumentCatchUp(
                            'glyph:id-g1',
                            glyphBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'catalog:0',
                            catalogBytes
                        );
                    }

                    const docView = dst.engine.getDocView();
                    expect(docView.glyphOrder).toEqual(['g0']);
                    expect(docView.glyphs.map((g) => g.name)).toEqual(['g0']);
                    expect(
                        dst.events.some((e) =>
                            e.topology.glyphRemoved.includes('g1')
                        )
                    ).toBe(true);

                    // Late stale pre-delete catch-up must NOT resurrect g1.
                    dst.engine.applyDocumentCatchUp(
                        'glyph:id-g1',
                        preDeleteGlyphBytes
                    );
                    expect(docView.glyphOrder).toEqual(['g0']);
                    expect(docView.glyphs.map((g) => g.name)).toEqual(['g0']);
                    expect(
                        dst.engine
                            .captureYDocFontJson()
                            .glyphs.map((g) => g.name)
                    ).toEqual(['g0']);
                } finally {
                    src.cleanup();
                    dst.cleanup();
                }
            }
        );
    });

    describe('3. font-core vs glyph:* Rename (both orders)', () => {
        test.each(['core-first', 'glyph-first'])(
            'converges identically on rename when %s',
            (order) => {
                const initialFont = makeFontJson([
                    makeGlyph('g0', 'id-g0', [0x41], 500),
                    makeGlyph('g1', 'id-g1', [0x42], 600)
                ]);
                const src = makeLayout2Engine(`src-ren-${order}`, initialFont);
                const dst = makeEmptyReceiver(`dst-ren-${order}`);
                try {
                    dst.engine.applyDocumentSetState(
                        src.engine.encodeDocumentSet()
                    );
                    dst.events.length = 0;

                    commitSourceOps(src.engine, [
                        {
                            op: 'set',
                            path: ['glyphs', 'g0', 'name'],
                            oldValue: 'g0',
                            newValue: 'g0.alt',
                            glyphRenames: [
                                { oldName: 'g0', newName: 'g0.alt' }
                            ],
                            compileChangeSource: 'rename-glyph'
                        },
                        {
                            op: 'set',
                            path: ['glyphOrder'],
                            oldValue: ['g0', 'g1'],
                            newValue: ['g0.alt', 'g1'],
                            glyphRenames: [
                                { oldName: 'g0', newName: 'g0.alt' }
                            ],
                            compileChangeSource: 'rename-glyph'
                        },
                        {
                            op: 'set',
                            path: ['glyphCatalog', 'id-g0'],
                            oldValue: { name: 'g0', codepoints: [0x41] },
                            newValue: { name: 'g0.alt', codepoints: [0x41] },
                            compileChangeSource: 'cloud-catalog'
                        }
                    ]);

                    const coreBytes = src.engine.encodeDocumentState(
                        FONT_CORE_DOCUMENT_ID
                    );
                    const glyphBytes =
                        src.engine.encodeDocumentState('glyph:id-g0');
                    const catalogBytes =
                        src.engine.encodeDocumentState('catalog:0');

                    if (order === 'core-first') {
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'catalog:0',
                            catalogBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'glyph:id-g0',
                            glyphBytes
                        );
                    } else {
                        dst.engine.applyDocumentCatchUp(
                            'glyph:id-g0',
                            glyphBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            'catalog:0',
                            catalogBytes
                        );
                    }

                    const docView = dst.engine.getDocView();
                    expect(docView.glyphOrder).toEqual(['g0.alt', 'g1']);
                    expect(docView.glyphs.map((g) => g.name)).toEqual([
                        'g0.alt',
                        'g1'
                    ]);
                    const captured = dst.engine.captureYDocFontJson();
                    expect(captured.glyphOrder).toEqual(['g0.alt', 'g1']);
                    expect(captured.glyphs.map((g) => g.name)).toEqual([
                        'g0.alt',
                        'g1'
                    ]);
                } finally {
                    src.cleanup();
                    dst.cleanup();
                }
            }
        );
    });

    describe('4. Layout 2 features vs font-core (both orders + prehydrated stale drift)', () => {
        test.each(['core-first', 'features-first'])(
            'converges identically when %s',
            (order) => {
                const fontJson = makeFontJson([
                    makeGlyph('g0', 'id-g0', [0x41], 500),
                    makeGlyph('g1', 'id-g1', [0x42], 510)
                ]);
                const src = makeLayout2Engine(`src-fea-${order}`, fontJson);
                const dst = makeEmptyReceiver(`dst-fea-${order}`);
                try {
                    const shards = src.engine.encodeDocumentSet();
                    const coreBytes = shardById(
                        shards,
                        FONT_CORE_DOCUMENT_ID
                    ).bytes;
                    const feaBytes = shardById(
                        shards,
                        FONT_FEATURES_DOCUMENT_ID
                    ).bytes;

                    if (order === 'core-first') {
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            FONT_FEATURES_DOCUMENT_ID,
                            feaBytes
                        );
                    } else {
                        dst.engine.applyDocumentCatchUp(
                            FONT_FEATURES_DOCUMENT_ID,
                            feaBytes
                        );
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                    }

                    const docView = dst.engine.getDocView();
                    expect(docView.features.features).toEqual([
                        ['ss01', { code: 'sub g0 by g1;', automatic: false }]
                    ]);
                    expect(docView.features.classes.base.code).toBe('g0 g1');
                    expect(dst.engine.captureYDocFontJson().features).toEqual(
                        fontJson.features
                    );
                    const feaEvent = dst.events.find(
                        (e) => e.documentId === FONT_FEATURES_DOCUMENT_ID
                    );
                    expect(feaEvent).toBeDefined();
                    expect(feaEvent.kind).toBe('layout');
                    expect(feaEvent.topology.layoutKeysChanged).toContain(
                        'features'
                    );
                } finally {
                    src.cleanup();
                    dst.cleanup();
                }
            }
        );

        test('prehydrated non-empty stale features drift is detected and self-healed by canonical projection', () => {
            const glyphs = Array.from({ length: 10 }, (_, i) =>
                makeGlyph(`g${i}`, `id-g${i}`, [0x41 + i], 500 + i)
            );
            const fontJson = makeFontJson(glyphs);
            const src = makeLayout2Engine('src-fea-drift', fontJson);
            const staleCore = makeFontJson([], {
                features: {
                    classes: { base: { code: 'STALE' } },
                    prefixes: {
                        languagesystems: { code: 'languagesystem DFLT dflt;' }
                    },
                    features: [
                        ['ss01', { code: 'sub g0 by g9;', automatic: false }]
                    ]
                }
            });
            const docHandle = openRustDoc(staleCore);
            const dst = new PatchSyncEngine('dst-fea-drift');
            try {
                const shards = src.engine.encodeDocumentSet();
                const glyphShards = shards.filter((s) =>
                    s.documentId.startsWith('glyph:')
                );
                const batchResults = hydrateCloudGlyphsBatchInRust(
                    docHandle,
                    glyphShards.map((s) => ({
                        glyphId: s.documentId.slice('glyph:'.length),
                        bytes: s.bytes
                    }))
                );
                const resultsByGlyphId = new Map(
                    batchResults.map((entry) => [entry.glyphId, entry])
                );

                dst.setFontJson(createRustDocRootView(docHandle));
                dst.applyDocumentSetState(shards, {
                    prehydratedGlyphs: { docHandle, resultsByGlyphId }
                });

                const docView = dst.getDocView();
                expect(docView.features.features).toEqual([
                    ['ss01', { code: 'sub g0 by g1;', automatic: false }]
                ]);
                expect(docView.features.classes.base.code).toBe('g0 g1');

                // Mutate to non-empty stale value and replay no-op catch-up.
                docView.features = {
                    classes: { base: { code: 'STALE2' } },
                    prefixes: {
                        languagesystems: { code: 'languagesystem DFLT dflt;' }
                    },
                    features: [
                        ['ss01', { code: 'sub g0 by g8;', automatic: false }]
                    ]
                };
                dst.applyDocumentCatchUp(
                    FONT_FEATURES_DOCUMENT_ID,
                    shardById(shards, FONT_FEATURES_DOCUMENT_ID).bytes
                );
                expect(docView.features.features[0][1].code).toBe(
                    'sub g0 by g1;'
                );
                expect(docView.features.classes.base.code).toBe('g0 g1');
            } finally {
                src.cleanup();
                dst.destroy();
                closeRustDoc(docHandle);
            }
        });
    });

    describe('5. Layout 2 catalog:* vs font-core (both orders + tombstone before glyphOrder)', () => {
        test.each(['core-first', 'catalog-first'])(
            'converges identically when %s',
            (order) => {
                const fontJson = makeFontJson([
                    makeGlyph('g0', 'id-g0', [0x41], 500),
                    makeGlyph('g1', 'id-g1', [0x42], 510)
                ]);
                const src = makeLayout2Engine(`src-cat-${order}`, fontJson);
                const dst = makeEmptyReceiver(`dst-cat-${order}`);
                try {
                    const shards = src.engine.encodeDocumentSet();
                    const coreBytes = shardById(
                        shards,
                        FONT_CORE_DOCUMENT_ID
                    ).bytes;
                    const catBytes = shardById(shards, 'catalog:0').bytes;

                    if (order === 'core-first') {
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp('catalog:0', catBytes);
                    } else {
                        dst.engine.applyDocumentCatchUp('catalog:0', catBytes);
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                    }

                    const docView = dst.engine.getDocView();
                    expect(Object.keys(docView.glyphCatalog).sort()).toEqual([
                        'id-g0',
                        'id-g1'
                    ]);
                    expect(docView.codepointIndex['65']).toEqual(['id-g0']);
                    expect(docView.codepointIndex['66']).toEqual(['id-g1']);
                    expect(docView.glyphOrder).toEqual(['g0', 'g1']);
                } finally {
                    src.cleanup();
                    dst.cleanup();
                }
            }
        );

        test('catalog tombstone arriving before font-core glyphOrder keeps catalog, codepoints, and glyphs consistent', () => {
            const fontJson = makeFontJson([
                makeGlyph('g0', 'id-g0', [0x41], 500),
                makeGlyph('g1', 'id-g1', [0x42], 510)
            ]);
            const src = makeLayout2Engine('src-cat-tomb', fontJson);
            const dst = makeEmptyReceiver('dst-cat-tomb');
            try {
                dst.engine.applyDocumentSetState(
                    src.engine.encodeDocumentSet()
                );
                dst.events.length = 0;

                // Source tombstones g1 and removes it from glyphOrder.
                commitSourceOps(src.engine, [
                    {
                        op: 'remove',
                        path: ['glyphs', 'g1'],
                        oldValue: makeGlyph('g1', 'id-g1', [0x42], 510),
                        newValue: undefined,
                        compileChangeSource: 'delete-glyph'
                    },
                    {
                        op: 'set',
                        path: ['glyphOrder'],
                        oldValue: ['g0', 'g1'],
                        newValue: ['g0'],
                        compileChangeSource: 'delete-glyph'
                    },
                    {
                        op: 'set',
                        path: ['glyphCatalog', 'id-g1'],
                        oldValue: { name: 'g1', codepoints: [0x42] },
                        newValue: {
                            name: 'g1',
                            codepoints: [],
                            deleted: true
                        },
                        compileChangeSource: 'cloud-catalog'
                    }
                ]);

                // Deliver catalog tombstone BEFORE font-core glyphOrder.
                dst.engine.applyDocumentCatchUp(
                    'catalog:0',
                    src.engine.encodeDocumentState('catalog:0')
                );
                const docView = dst.engine.getDocView();
                expect(docView.glyphCatalog['id-g1'].deleted).toBe(true);
                expect(docView.codepointIndex['66']).toBeUndefined();

                // Then deliver font-core and glyph deletion.
                dst.engine.applyDocumentCatchUp(
                    FONT_CORE_DOCUMENT_ID,
                    src.engine.encodeDocumentState(FONT_CORE_DOCUMENT_ID)
                );
                dst.engine.applyDocumentCatchUp(
                    'glyph:id-g1',
                    src.engine.encodeDocumentState('glyph:id-g1')
                );
                expect(docView.glyphOrder).toEqual(['g0']);
                expect(docView.glyphs.map((g) => g.name)).toEqual(['g0']);
            } finally {
                src.cleanup();
                dst.cleanup();
            }
        });
    });

    describe('6. Layout 2 kerning:* vs font-core (both orders + post-hydration pair edit)', () => {
        test.each(['core-first', 'kerning-first'])(
            'converges identically when %s and reflects post-hydration pair edits',
            (order) => {
                const fontJson = makeFontJson([
                    makeGlyph('g0', 'id-g0', [0x41], 500),
                    makeGlyph('g1', 'id-g1', [0x42], 510)
                ]);
                const src = makeLayout2Engine(`src-kern-${order}`, fontJson);
                const dst = makeEmptyReceiver(`dst-kern-${order}`);
                try {
                    const shards = src.engine.encodeDocumentSet();
                    const coreBytes = shardById(
                        shards,
                        FONT_CORE_DOCUMENT_ID
                    ).bytes;
                    const kernBytes = shardById(shards, 'kerning:0').bytes;

                    if (order === 'core-first') {
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                        dst.engine.applyDocumentCatchUp('kerning:0', kernBytes);
                    } else {
                        dst.engine.applyDocumentCatchUp('kerning:0', kernBytes);
                        dst.engine.applyDocumentCatchUp(
                            FONT_CORE_DOCUMENT_ID,
                            coreBytes
                        );
                    }

                    const docView = dst.engine.getDocView();
                    expect(docView.masters[0].kerning['g0:g1']).toBe(-42);

                    // Post-hydration pair edit on source (LTR update + RTL add).
                    dst.events.length = 0;
                    commitSourceOps(src.engine, [
                        {
                            op: 'set',
                            path: ['masters', 0, 'kerning', 'g0:g1'],
                            oldValue: -42,
                            newValue: -85,
                            compileChangeSource: 'kerning'
                        },
                        {
                            op: 'set',
                            path: ['masters', 0, 'kerning_rtl', 'g1:g0'],
                            oldValue: undefined,
                            newValue: -15,
                            compileChangeSource: 'kerning'
                        }
                    ]);
                    dst.engine.applyDocumentCatchUp(
                        'kerning:0',
                        src.engine.encodeDocumentState('kerning:0')
                    );

                    expect(docView.masters[0].kerning['g0:g1']).toBe(-85);
                    expect(docView.masters[0].kerning_rtl['g1:g0']).toBe(-15);
                    expect(
                        dst.engine.captureYDocFontJson().masters[0].kerning[
                            'g0:g1'
                        ]
                    ).toBe(-85);
                    const kernEvent = dst.events.find(
                        (e) => e.documentId === 'kerning:0'
                    );
                    expect(kernEvent).toBeDefined();
                    expect(kernEvent.kind).toBe('layout');
                    expect(kernEvent.topology.layoutKeysChanged).toContain(
                        'masters'
                    );
                } finally {
                    src.cleanup();
                    dst.cleanup();
                }
            }
        );
    });

    describe('7. Mid-Python remote catch-up (glyph:*, features, kerning:*, font-core) + writable commit & read-only revert for BOTH baselines', () => {
        test('rebases BOTH beforeFontDataJson and beforeRustDocHandle on all 4 catch-up kinds', () => {
            const initialFont = makeFontJson([
                makeGlyph('g0', 'id-g0', [0x41], 500),
                makeGlyph('g1', 'id-g1', [0x42], 501)
            ]);
            const src = makeLayout2Engine('src-py', initialFont);
            const dst = makeEmptyReceiver('dst-py');
            const originalPyCtx = window.pythonExecutionHistoryContext;
            let beforeRustDocHandle = null;

            try {
                dst.engine.applyDocumentSetState(
                    src.engine.encodeDocumentSet()
                );
                const liveDocView = dst.engine.getDocView();

                // Snapshot BOTH baselines simultaneously before Python runs.
                const beforeFontDataJson = JSON.stringify(liveDocView);
                beforeRustDocHandle = copyRustDoc(dst.docHandle);
                window.pythonExecutionHistoryContext = {
                    bridge: dst.engine,
                    beforeFontDataJson,
                    beforeRustDocHandle
                };

                // 1) Remote glyph:* catch-up (g0 width 500 -> 640)
                commitSourceOps(src.engine, [
                    {
                        op: 'set',
                        path: ['glyphs', 'g0', 'layers', 'M1', 'width'],
                        oldValue: 500,
                        newValue: 640,
                        compileChangeSource: 'width'
                    }
                ]);
                dst.engine.applyDocumentCatchUp(
                    'glyph:id-g0',
                    src.engine.encodeDocumentState('glyph:id-g0')
                );

                // 2) Remote features catch-up
                commitSourceOps(src.engine, [
                    {
                        op: 'set',
                        path: ['features'],
                        oldValue: initialFont.features,
                        newValue: {
                            classes: { base: { code: 'g0 g1' } },
                            prefixes: {
                                languagesystems: {
                                    code: 'languagesystem DFLT dflt;'
                                }
                            },
                            features: [
                                [
                                    'ss01',
                                    {
                                        code: 'sub g0 by g1;\n# remote py',
                                        automatic: false
                                    }
                                ]
                            ]
                        },
                        compileChangeSource: 'feature-code'
                    }
                ]);
                dst.engine.applyDocumentCatchUp(
                    FONT_FEATURES_DOCUMENT_ID,
                    src.engine.encodeDocumentState(FONT_FEATURES_DOCUMENT_ID)
                );

                // 3) Remote kerning:* catch-up (-42 -> -99)
                commitSourceOps(src.engine, [
                    {
                        op: 'set',
                        path: ['masters', 0, 'kerning', 'g0:g1'],
                        oldValue: -42,
                        newValue: -99,
                        compileChangeSource: 'kerning'
                    }
                ]);
                dst.engine.applyDocumentCatchUp(
                    'kerning:0',
                    src.engine.encodeDocumentState('kerning:0')
                );

                // 4) Remote font-core catch-up (upm 1000 -> 2048)
                commitSourceOps(src.engine, [
                    {
                        op: 'set',
                        path: ['upm'],
                        oldValue: 1000,
                        newValue: 2048,
                        compileChangeSource: 'font-info'
                    }
                ]);
                dst.engine.applyDocumentCatchUp(
                    FONT_CORE_DOCUMENT_ID,
                    src.engine.encodeDocumentState(FONT_CORE_DOCUMENT_ID)
                );

                // Verify BOTH baselines were rebased with all 4 remote updates!
                const rebasedJson = JSON.parse(
                    window.pythonExecutionHistoryContext.beforeFontDataJson
                );
                const rebasedRustRoot = createRustDocRootView(
                    window.pythonExecutionHistoryContext.beforeRustDocHandle
                );
                for (const baseline of [rebasedJson, rebasedRustRoot]) {
                    const g0 = baseline.glyphs.find((g) => g.name === 'g0');
                    expect(g0.layers[0].width).toBe(640);
                    expect(baseline.features.features[0][1].code).toBe(
                        'sub g0 by g1;\n# remote py'
                    );
                    expect(baseline.masters[0].kerning['g0:g1']).toBe(-99);
                    expect(baseline.upm).toBe(2048);
                }

                // Simulate Python script mutating ONLY g1 width (501 -> 777).
                liveDocView.glyphs[1].layers[0].width = 777;

                // Writable commit diff: ONLY Python's g1 edit appears in diff against BOTH baselines!
                const jsonDiff = diffFontDataToPatchPairs(
                    rebasedJson,
                    liveDocView
                );
                const rustDiff = diffFontDataToPatchPairs(
                    rebasedRustRoot,
                    liveDocView
                );
                for (const diff of [jsonDiff, rustDiff]) {
                    expect(diff.length).toBe(1);
                    expect(diff[0].forward.path).toEqual([
                        'glyphs',
                        'g1',
                        'layers',
                        'M1',
                        'width'
                    ]);
                    expect(diff[0].forward.value).toBe(777);
                }

                // Read-only revert: restoring from rebased baseline discards g1=777
                // while preserving all 4 remote catch-ups!
                const revertedFromJson = JSON.parse(
                    window.pythonExecutionHistoryContext.beforeFontDataJson
                );
                const revertedFromRust = JSON.parse(
                    JSON.stringify(rebasedRustRoot)
                );
                for (const reverted of [revertedFromJson, revertedFromRust]) {
                    expect(
                        reverted.glyphs.find((g) => g.name === 'g1').layers[0]
                            .width
                    ).toBe(501);
                    expect(
                        reverted.glyphs.find((g) => g.name === 'g0').layers[0]
                            .width
                    ).toBe(640);
                    expect(reverted.features.features[0][1].code).toBe(
                        'sub g0 by g1;\n# remote py'
                    );
                    expect(reverted.masters[0].kerning['g0:g1']).toBe(-99);
                    expect(reverted.upm).toBe(2048);
                }
            } finally {
                if (
                    window.pythonExecutionHistoryContext?.beforeRustDocHandle !=
                    null
                ) {
                    closeRustDoc(
                        window.pythonExecutionHistoryContext.beforeRustDocHandle
                    );
                } else if (beforeRustDocHandle != null) {
                    closeRustDoc(beforeRustDocHandle);
                }
                window.pythonExecutionHistoryContext = originalPyCtx;
                src.cleanup();
                dst.cleanup();
            }
        });
    });

    describe('8. Unified change-bridge-init post-catch-up reconciliation coalescing', () => {
        test('coalesces rapid catch-up events and triggers topology bump + editing compile on removal, order change, features/masters layout change', async () => {
            let capturedCallback = null;
            const setCatchUpSpy = jest
                .spyOn(
                    PatchSyncEngine.prototype,
                    'setCatchUpReconciliationCallback'
                )
                .mockImplementation((cb) => {
                    capturedCallback = cb;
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
            window.fontManager = {
                currentFont: {
                    documentState: { changeVersion: 1 },
                    get compileRequestVersion() {
                        return compileRequestVersion;
                    },
                    fontModel: {
                        collectComponentDependentGlyphs: jest.fn(
                            () => new Set()
                        )
                    },
                    requestRecompileWithoutDataChange
                },
                editingFont: { compiled: true },
                sparseHydrationState: { kind: 'idle' },
                getLiveVisibleGlyphNames: jest.fn(() => ['g0']),
                bumpSparseTopologyVersion,
                clearPendingFusedPreviewOverlay: jest.fn(),
                clearEditingCompileContext: jest.fn()
            };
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
                            babelfontData: makeFontJson([
                                makeGlyph('g0', 'id-g0', [0x41], 500),
                                makeGlyph('g1', 'id-g1', [0x42], 510)
                            ]),
                            path: 'coalesce-reconcile-test.babelfont'
                        }
                    })
                );
                expect(typeof capturedCallback).toBe('function');

                // Coalesced burst: features + kerning + glyphRemoved in one tick -> 1 compile!
                capturedCallback({
                    documentId: FONT_FEATURES_DOCUMENT_ID,
                    kind: 'layout',
                    update: new Uint8Array(0),
                    firstTimeHydration: true,
                    topology: {
                        glyphAdded: [],
                        glyphRemoved: [],
                        glyphOrderChanged: false,
                        layoutKeysChanged: ['features']
                    },
                    affectedGlyphNames: [],
                    pythonRebasePaths: ['features'],
                    committedEntries: [],
                    fromCollaborator: false
                });
                capturedCallback({
                    documentId: 'kerning:0',
                    kind: 'layout',
                    update: new Uint8Array(0),
                    firstTimeHydration: true,
                    topology: {
                        glyphAdded: [],
                        glyphRemoved: [],
                        glyphOrderChanged: false,
                        layoutKeysChanged: ['masters']
                    },
                    affectedGlyphNames: [],
                    pythonRebasePaths: ['masters'],
                    committedEntries: [],
                    fromCollaborator: false
                });
                capturedCallback({
                    documentId: 'glyph:id-g1',
                    kind: 'glyph',
                    update: new Uint8Array(0),
                    firstTimeHydration: false,
                    topology: {
                        glyphAdded: [],
                        glyphRemoved: ['g1'],
                        glyphOrderChanged: false,
                        layoutKeysChanged: []
                    },
                    affectedGlyphNames: ['g1'],
                    pythonRebasePaths: ['glyphs.g1'],
                    committedEntries: [],
                    fromCollaborator: false
                });

                await new Promise((r) => setTimeout(r, 25));
                expect(scheduleReplaceSpy).toHaveBeenCalledTimes(3);
                expect(bumpSparseTopologyVersion).toHaveBeenCalledTimes(1);
                expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(
                    1
                );

                // Separate glyphOrderChanged event -> triggers second compile.
                capturedCallback({
                    documentId: FONT_CORE_DOCUMENT_ID,
                    kind: 'core',
                    update: new Uint8Array(0),
                    firstTimeHydration: false,
                    topology: {
                        glyphAdded: [],
                        glyphRemoved: [],
                        glyphOrderChanged: true,
                        layoutKeysChanged: []
                    },
                    affectedGlyphNames: [],
                    pythonRebasePaths: ['glyphOrder'],
                    committedEntries: [],
                    fromCollaborator: false
                });
                await new Promise((r) => setTimeout(r, 25));
                expect(bumpSparseTopologyVersion).toHaveBeenCalledTimes(2);
                expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(
                    2
                );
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

    describe('9. CT-18: Font addGlyph / deleteGlyphs / removeGlyph keep materialized glyphOrder in sync', () => {
        test('addGlyph, deleteGlyphs, and removeGlyph update materialized glyphOrder on the model', async () => {
            const { Font } = await import('../js/babelfont-model.ts');
            const font = new Font({
                upm: 1000,
                masters: [
                    { id: 'M1', name: { dflt: 'Regular' }, location: {} }
                ],
                glyphOrder: ['a', 'b'],
                glyphs: [
                    {
                        name: 'a',
                        category: 'Base',
                        exported: true,
                        codepoints: [0x61],
                        layers: [
                            {
                                id: 'M1',
                                master: { DefaultForMaster: 'M1' },
                                width: 500,
                                shapes: []
                            }
                        ]
                    },
                    {
                        name: 'b',
                        category: 'Base',
                        exported: true,
                        codepoints: [0x62],
                        layers: [
                            {
                                id: 'M1',
                                master: { DefaultForMaster: 'M1' },
                                width: 500,
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            font.addGlyph('c', 'Base');
            expect(JSON.parse(font.toJSONString()).glyphOrder).toEqual([
                'a',
                'b',
                'c'
            ]);

            font.deleteGlyphs(['b']);
            expect(JSON.parse(font.toJSONString()).glyphOrder).toEqual([
                'a',
                'c'
            ]);

            expect(font.removeGlyph('c')).toBe(true);
            expect(JSON.parse(font.toJSONString()).glyphOrder).toEqual(['a']);
        });

        test('_orderedGlyphNamesFromYDoc does not resurrect a deleted glyph whose live shard is empty before catalog tombstone lands', () => {
            const initialFont = makeFontJson([
                makeGlyph('g0', 'id-g0', [0x41], 500),
                makeGlyph('g1', 'id-g1', [0x42], 600)
            ]);
            const { engine, cleanup } = makeLayout2Engine(
                'ct18-deleted-shard-order',
                initialFont
            );
            try {
                // Delete g1's shard and remove g1 from font-core glyphOrder,
                // while leaving glyphCatalog['id-g1'] non-tombstoned (simulating
                // the window before the async catalog:* tombstone lands).
                commitSourceOps(engine, [
                    {
                        op: 'remove',
                        path: ['glyphs', 'g1'],
                        oldValue: initialFont.glyphs[1],
                        compileChangeSource: 'delete-glyph'
                    },
                    {
                        op: 'set',
                        path: ['glyphOrder'],
                        oldValue: ['g0', 'g1'],
                        newValue: ['g0'],
                        compileChangeSource: 'delete-glyph'
                    }
                ]);
                const projected = engine._projectLogicalTopLevelFromYDoc({
                    keys: [],
                    includeGlyphOrder: true
                });
                expect(projected.orderedGlyphNames).toEqual(['g0']);
                expect(
                    engine._docView().glyphCatalog?.['id-g1']?.deleted
                ).not.toBe(true);
            } finally {
                cleanup();
            }
        });
    });
});
