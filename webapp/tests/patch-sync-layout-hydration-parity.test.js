import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    openRustDoc,
    closeRustDoc,
    createRustDocRootView,
    hydrateCloudGlyphsBatchInRust
} from '../js/rust-doc-store';
import {
    FONT_FEATURES_DOCUMENT_ID,
    mergeLayoutDocumentsIntoFontJson
} from '../js/filesystem-plugins/cloud-room-layout';

function makeLayout2FontJson(glyphCount = 10) {
    const glyphs = Array.from({ length: glyphCount }, (_, index) => ({
        name: `g${index}`,
        id: `id-g${index}`,
        category: 'Base',
        codepoints: [0x0041 + index],
        layers: [
            {
                id: `layer-${index}`,
                width: 500 + index,
                master: {
                    type: 'DefaultForMaster',
                    master: 'M1'
                },
                shapes: [],
                anchors: [],
                guides: []
            }
        ]
    }));

    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                kerning: { 'g0:g1': -42 },
                kerning_rtl: {}
            }
        ],
        instances: [],
        features: {
            classes: { fuzz: { code: 'g0 g1' } },
            prefixes: {
                languagesystems: {
                    code: 'languagesystem DFLT dflt;\n# fuzz 334117'
                }
            },
            features: [
                [
                    'ss01',
                    {
                        code: 'sub g0 by g1;\n# fuzz mark 731519',
                        automatic: false
                    }
                ]
            ]
        },
        glyphs,
        glyphOrder: glyphs.map((g) => g.name),
        glyphCatalog: Object.fromEntries(
            glyphs.map((g) => [
                g.id,
                { name: g.name, codepoints: g.codepoints }
            ])
        )
    };
}

function createLayout2SourceShards(glyphCount = 10) {
    const source = new PatchSyncEngine('src-layout2');
    try {
        source.initFromJson(makeLayout2FontJson(glyphCount));
        source.adoptRoomLayout({
            version: 2,
            catalogBuckets: 1,
            kerningBuckets: 1
        });
        return source.encodeDocumentSet();
    } finally {
        source.destroy();
    }
}

describe('Room Layout 2 sharded document hydration parity (features, catalog:*, kerning:*)', () => {
    test('prehydrated applyDocumentSetState self-heals drifted features, catalog, and kerning into RustDoc', () => {
        const shards = createLayout2SourceShards(10);
        const target = new PatchSyncEngine('dst-prehydrated');
        // Build a prehydrated RustDoc that is missing features, glyphCatalog, and station kerning
        // (simulating a prehydrated open where layout rooms drifted from RustDoc).
        const staleCore = makeLayout2FontJson(0);
        staleCore.features = { classes: {}, prefixes: {}, features: [] };
        staleCore.masters[0].kerning = {};
        delete staleCore.glyphCatalog;
        const docHandle = openRustDoc(staleCore);
        try {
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

            const afterSyncCalls = [];
            target.onAfterSync((opts) => afterSyncCalls.push(opts ?? {}));
            target.setFontJson(createRustDocRootView(docHandle));
            target.applyDocumentSetState(shards, {
                prehydratedGlyphs: {
                    docHandle,
                    resultsByGlyphId
                }
            });

            const docView = target.getDocView();
            expect(docView.features.features).toEqual([
                [
                    'ss01',
                    {
                        code: 'sub g0 by g1;\n# fuzz mark 731519',
                        automatic: false
                    }
                ]
            ]);
            expect(docView.features.prefixes.languagesystems.code).toBe(
                'languagesystem DFLT dflt;\n# fuzz 334117'
            );
            expect(docView.features.classes.fuzz.code).toBe('g0 g1');
            expect(docView.masters[0].kerning['g0:g1']).toBe(-42);
            expect(Object.keys(docView.glyphCatalog).length).toBe(10);
            expect(docView.codepointIndex['65']).toEqual(['id-g0']);
            // Because drifted layout keys were rehydrated, skipFontModelRebuild must NOT be set.
            expect(afterSyncCalls.length).toBe(1);
            expect(afterSyncCalls[0].skipFontModelRebuild).not.toBe(true);
        } finally {
            target.destroy();
            closeRustDoc(docHandle);
        }
    });

    test('no-op applyDocumentCatchUp self-heals features, catalog:0, and kerning:0 when Y.Doc is populated but RustDoc drifted', () => {
        const shards = createLayout2SourceShards(10);
        const featuresShard = shards.find(
            (s) => s.documentId === FONT_FEATURES_DOCUMENT_ID
        );
        const catalogShard = shards.find((s) => s.documentId === 'catalog:0');
        const kerningShard = shards.find((s) => s.documentId === 'kerning:0');
        expect(featuresShard).toBeDefined();
        expect(catalogShard).toBeDefined();
        expect(kerningShard).toBeDefined();

        const target = new PatchSyncEngine('dst-catchup');
        const docHandle = openRustDoc(makeLayout2FontJson(0));
        try {
            target.setFontJson(createRustDocRootView(docHandle));
            target.applyDocumentSetState(shards);

            const docView = target.getDocView();
            // Simulate in-memory RustDoc drift while Y.Docs remain intact and state-loaded.
            docView.features = { classes: {}, prefixes: {}, features: [] };
            delete docView.glyphCatalog;
            docView.masters[0].kerning = {};

            // Replay exact same bytes (Yjs no-op: didChange === false, wasStateLoadedBefore === true).
            target.applyDocumentCatchUp(
                FONT_FEATURES_DOCUMENT_ID,
                featuresShard.bytes
            );
            expect(docView.features.features).toHaveLength(1);
            expect(docView.features.features[0][0]).toBe('ss01');
            expect(docView.features.classes.fuzz.code).toBe('g0 g1');

            target.applyDocumentCatchUp('catalog:0', catalogShard.bytes);
            expect(Object.keys(docView.glyphCatalog).length).toBe(10);
            expect(docView.codepointIndex['65']).toEqual(['id-g0']);

            target.applyDocumentCatchUp('kerning:0', kerningShard.bytes);
            expect(docView.masters[0].kerning['g0:g1']).toBe(-42);

            // Second no-op catch-up once modeled must skip redundant onAfterSync rebuilds.
            let afterSyncCount = 0;
            target.onAfterSync(() => {
                afterSyncCount += 1;
            });
            target.applyDocumentCatchUp(
                FONT_FEATURES_DOCUMENT_ID,
                featuresShard.bytes
            );
            target.applyDocumentCatchUp('catalog:0', catalogShard.bytes);
            target.applyDocumentCatchUp('kerning:0', kerningShard.bytes);
            expect(afterSyncCount).toBe(0);
        } finally {
            target.destroy();
            closeRustDoc(docHandle);
        }
    });

    test('captureYDocFontJson includes Room Layout 2 features, catalog, codepoints, and station kerning', () => {
        const shards = createLayout2SourceShards(10);

        const target = new PatchSyncEngine('dst-capture-l2');
        const docHandle = openRustDoc(makeLayout2FontJson(0));
        try {
            target.setFontJson(createRustDocRootView(docHandle));
            target.applyDocumentSetState(shards);

            const captured = target.captureYDocFontJson();
            expect(captured.features).toBeDefined();
            expect(captured.features.features).toHaveLength(1);
            expect(captured.features.features[0][0]).toBe('ss01');
            expect(captured.features.classes.fuzz.code).toBe('g0 g1');
            expect(Object.keys(captured.glyphCatalog).length).toBe(10);
            expect(captured.codepointIndex['65']).toEqual(['id-g0']);
            expect(captured.masters[0].kerning['g0:g1']).toBe(-42);
            expect(captured.glyphOrder).toHaveLength(10);
            expect(captured.glyphOrder[0]).toBe('g0');
        } finally {
            target.destroy();
            closeRustDoc(docHandle);
        }
    });

    test('mergeLayoutDocumentsIntoFontJson initializes empty features when features layout doc has no features key', () => {
        const emptyFeaturesDoc = new Y.Doc({ gc: true });
        try {
            const fontJson = { upm: 1000, masters: [], glyphs: [] };
            const merged = mergeLayoutDocumentsIntoFontJson(
                fontJson,
                new Map([[FONT_FEATURES_DOCUMENT_ID, emptyFeaturesDoc]])
            );
            expect(merged.features).toEqual({
                classes: {},
                prefixes: {},
                features: []
            });
        } finally {
            emptyFeaturesDoc.destroy();
        }
    });
});
