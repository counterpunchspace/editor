import { PatchSyncEngine } from '../js/patch-sync-engine';
import { listOverviewGlyphRecords } from '../js/filesystem-plugins/cloud-glyph-catalog';
import { WindowSync } from '../js/window-sync';
import fontManagerSingleton from '../js/font-manager';
import { GlyphOverviewView } from '../js/glyph-overview-view';
import {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId
} from '../js/filesystem-plugins/cloud-document-set';

function makeGlyph(name, id, index) {
    return {
        name,
        id,
        category: 'Base',
        codepoints: [0xe000 + index],
        layers: [
            {
                id: `layer-${id}`,
                width: 500 + index,
                master: {
                    type: 'DefaultForMaster',
                    master: 'master-regular'
                },
                shapes: [
                    {
                        id: `path-${id}`,
                        closed: true,
                        nodes: [
                            { x: 10, y: 20, nodetype: 'line' },
                            { x: 110, y: 20, nodetype: 'line' },
                            { x: 110, y: 700, nodetype: 'line' }
                        ]
                    }
                ],
                anchors: [],
                guides: []
            }
        ]
    };
}

function makeCatalogFontJson(
    orderedNames,
    residentCount = orderedNames.length
) {
    // Assign intentionally reversed/scrambled IDs so Object.values(glyphCatalog)
    // does NOT match `orderedNames` if `glyphOrder` is lost.
    const glyphCatalog = {};
    const glyphs = [];
    for (let i = orderedNames.length - 1; i >= 0; i -= 1) {
        const name = orderedNames[i];
        const id = `gid-${String(orderedNames.length - i).padStart(4, '0')}-${name}`;
        glyphCatalog[id] = {
            glyphId: id,
            name,
            codepoints: [0xe000 + i],
            latestGlyphRevision: '',
            exported: true,
            generation: 0
        };
    }
    for (let i = 0; i < residentCount; i += 1) {
        const name = orderedNames[i];
        const id = `gid-${String(orderedNames.length - i).padStart(4, '0')}-${name}`;
        glyphs.push(makeGlyph(name, id, i));
    }
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'master-regular', name: { dflt: 'Regular' } }],
        instances: [],
        glyphs,
        glyphOrder: [...orderedNames],
        glyphCatalog
    };
}

describe('Linked-window snapshot hydration and glyph order', () => {
    test('batched applySnapshotBytes + materializeSnapshotFont preserves all >64 glyphs and exact glyphOrder', () => {
        const orderedNames = [
            '.notdef',
            'zeta',
            'alpha',
            'mu',
            ...Array.from(
                { length: 86 },
                (_, i) => `glyph_${String(i).padStart(3, '0')}`
            )
        ];
        expect(orderedNames.length).toBe(90);

        const main = new PatchSyncEngine('win-main');
        const linked = new PatchSyncEngine('win-linked');
        try {
            const mainFontJson = makeCatalogFontJson(orderedNames);
            main.initFromJson(mainFontJson);

            const coreBytes = main.encodeDocumentState(FONT_CORE_DOCUMENT_ID);
            const depsBytes = main.encodeDocumentState(FONT_DEPS_DOCUMENT_ID);
            const liveGlyphDocIds = main.listLiveGlyphDocumentIds();
            expect(liveGlyphDocIds.length).toBe(90);

            // Linked window starts with empty font JSON, just like change-bridge-init.
            linked.setFontJson({});
            linked.applySnapshotBytes([
                { documentId: FONT_CORE_DOCUMENT_ID, bytes: coreBytes },
                { documentId: FONT_DEPS_DOCUMENT_ID, bytes: depsBytes }
            ]);

            // Deliver glyph shards in batches of 32 (exceeds MAX_LIVE_GLYPH_DOCS = 64).
            for (let i = 0; i < liveGlyphDocIds.length; i += 32) {
                const batch = liveGlyphDocIds.slice(i, i + 32).map((docId) => ({
                    documentId: docId,
                    bytes: main.encodeDocumentState(docId)
                }));
                linked.applySnapshotBytes(batch);
            }

            const materialized = linked.materializeSnapshotFont();
            expect(Array.isArray(materialized.glyphs)).toBe(true);
            expect(materialized.glyphs.length).toBe(90);
            expect(materialized.glyphs.map((g) => g.name)).toEqual(
                orderedNames
            );
            expect(materialized.glyphOrder).toEqual(orderedNames);

            // Overview records must preserve the exact font glyph order and mark all 90 hydrated.
            const overview = listOverviewGlyphRecords({
                fontJson: materialized,
                hydratedGlyphs: materialized.glyphs
            });
            expect(overview.map((r) => r.name)).toEqual(orderedNames);
            expect(overview.every((r) => r.hydrated)).toBe(true);

            // Early glyphs (evicted to dormant during batched receipt) stay indexed by name.
            expect(linked.glyphDocumentIdForName('.notdef')).toBeTruthy();
            expect(linked.glyphDocumentIdForName('zeta')).toBeTruthy();
        } finally {
            main.destroy();
            linked.destroy();
        }
    });

    test('sparse snapshot materialization preserves full catalog glyphOrder on linked window', () => {
        const orderedNames = [
            '.notdef',
            'Z',
            'A',
            'M',
            'B',
            'Q',
            'C',
            'X',
            'D',
            'Y'
        ];
        const main = new PatchSyncEngine('win-main-sparse');
        const linked = new PatchSyncEngine('win-linked-sparse');
        try {
            const mainFontJson = makeCatalogFontJson(orderedNames, 3);
            main.initFromJson(mainFontJson);
            const residentIds = mainFontJson.glyphs.map((g) => g.id);
            main.beginSparseWorkingSet(residentIds);

            linked.setFontJson({});
            linked.applySnapshotBytes([
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    bytes: main.encodeDocumentState(FONT_CORE_DOCUMENT_ID)
                },
                {
                    documentId: FONT_DEPS_DOCUMENT_ID,
                    bytes: main.encodeDocumentState(FONT_DEPS_DOCUMENT_ID)
                },
                ...main.listLiveGlyphDocumentIds().map((docId) => ({
                    documentId: docId,
                    bytes: main.encodeDocumentState(docId)
                }))
            ]);
            linked.setSparseResidency(true, residentIds);

            const materialized = linked.materializeSnapshotFont();
            expect(materialized.glyphOrder).toEqual(orderedNames);

            const overview = listOverviewGlyphRecords({
                fontJson: materialized,
                hydratedGlyphs: materialized.glyphs
            });
            expect(overview.map((r) => r.name)).toEqual(orderedNames);
            expect(
                overview.filter((r) => r.hydrated).map((r) => r.name)
            ).toEqual(['.notdef', 'Z', 'A']);
        } finally {
            main.destroy();
            linked.destroy();
        }
    });
});

describe('Linked-window local sparse hydration delegation', () => {
    const prevWindowRole = window.windowRole;
    const prevWindowSync = window.windowSync;
    const prevPatchSyncEngine = window.patchSyncEngine;
    const prevCloudPlugin = window.cloudPlugin;
    const prevFontManager = window.fontManager;

    afterEach(() => {
        window.windowRole = prevWindowRole;
        window.windowSync = prevWindowSync;
        window.patchSyncEngine = prevPatchSyncEngine;
        window.cloudPlugin = prevCloudPlugin;
        window.fontManager = prevFontManager;
    });

    test('FontManager delegates sparse hydration to windowSync on linked local sparse windows', async () => {
        const requestHydration = jest.fn().mockResolvedValue(['B', 'C']);
        window.windowRole = {
            sessionId: 'sess-1',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        window.windowSync = { requestHydration };
        window.cloudPlugin = { activeAssetId: null };
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            listLiveCatalogGlyphNames: () => ['.notdef', 'A', 'B', 'C']
        };

        const fm = Object.create(Object.getPrototypeOf(fontManagerSingleton));
        fm.localSparseHydrator = null;
        fm._sparseHydrationSetVersion = 0;
        Object.defineProperty(fm, 'currentFont', {
            configurable: true,
            value: {
                isCloudBacked: () => false,
                fontModel: {
                    glyphs: [{ name: '.notdef' }, { name: 'A' }],
                    findGlyph: (name) =>
                        name === '.notdef' || name === 'A'
                            ? { name }
                            : undefined
                }
            }
        });
        fm.getGlyphResidency = () => ({ resident: 2, total: 4 });

        expect(fm.isLocalSparseFont()).toBe(false);
        expect(fm.isLinkedLocalSparseFont()).toBe(true);
        expect(fm.usesLocalSparseHydration()).toBe(true);

        const hydrated = await fm.ensureSparseHydration({
            glyphNames: ['B'],
            purpose: 'compile'
        });
        expect(hydrated).toEqual(['B', 'C']);
        expect(requestHydration).toHaveBeenCalledWith({
            glyphNames: ['B'],
            purpose: 'compile'
        });

        requestHydration.mockClear();
        await fm.ensureLocalGlyphsHydrated(['C']);
        expect(requestHydration).toHaveBeenCalledWith({
            glyphNames: ['C'],
            purpose: 'ui'
        });

        requestHydration.mockClear();
        await fm.hydrateAllLocalGlyphs();
        expect(requestHydration).toHaveBeenCalledWith({
            glyphNames: ['B', 'C'],
            purpose: 'ui'
        });
    });

    test('main local sparse WindowSync skips redundant font-core and already-broadcast glyphs', async () => {
        const main = new PatchSyncEngine('win-main-serve');
        try {
            const fontJson = makeCatalogFontJson(['.notdef', 'A', 'B', 'C'], 2);
            main.initFromJson(fontJson);
            main.beginSparseWorkingSet(fontJson.glyphs.map((g) => g.id));

            window.windowRole = {
                sessionId: 'sess-local',
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            window.cloudPlugin = {};
            window.fontManager = {
                isLocalSparseFont: () => true,
                // Simulate LocalSparseHydrator hydrating 'B' (and broadcasting it)
                // while 'A' was already resident on main.
                ensureSparseHydration: jest.fn().mockResolvedValue(['B'])
            };

            const sync = new WindowSync(main, 'test-local-serve');
            const sent = [];
            sync._send = (msg) => {
                sent.push(msg);
                return true;
            };
            const relayedBatches = [];
            sync.broadcastDocumentCatchUpBatch = (batch) => {
                relayedBatches.push(batch.map((item) => item.documentId));
            };

            sync._serveHydrationRequest({
                type: 'hydration-request',
                requestId: 'req-1',
                glyphNames: ['A', 'B'],
                purpose: 'compile',
                windowId: 'linked-1',
                sessionId: 'sess-local'
            });
            await sync._hydrationServeChain;

            // Must NOT send font-core catch-up or re-relay 'B' (already broadcast).
            // Must relay already-resident 'A'.
            const aDocId = main.glyphDocumentIdForName('A');
            expect(relayedBatches).toEqual([[aDocId]]);
            expect(
                sent.some(
                    (m) =>
                        m.type === 'yjs-update' &&
                        m.updates?.some(
                            (u) => u.documentId === FONT_CORE_DOCUMENT_ID
                        )
                )
            ).toBe(false);
            expect(sent.find((m) => m.type === 'hydration-result')).toEqual({
                type: 'hydration-result',
                requestId: 'req-1',
                glyphNames: ['B']
            });
            sync.destroy();
        } finally {
            main.destroy();
        }
    });

    test('GlyphOverviewView auto-hydrates visible unhydrated tiles on linked local sparse windows and never marks them hidden-support', async () => {
        jest.useFakeTimers();
        try {
            const ensureSparseHydration = jest
                .fn()
                .mockResolvedValue(['B', 'C']);
            window.fontManager = {
                isLocalSparseFont: () => false,
                isLinkedLocalSparseFont: () => true,
                usesLocalSparseHydration: () => true,
                ensureSparseHydration
            };
            window.patchSyncEngine = {
                hasSparseWorkingSet: () => true,
                isSparseWorkingGlyphName: () => false
            };

            const view = Object.create(GlyphOverviewView.prototype);
            view.linkedOverviewHydrationPending = new Set();
            view.linkedOverviewHydrationInFlight = new Set();
            view.linkedOverviewHydrationFailedAt = new Map();
            view.linkedOverviewHydrationTimer = null;
            view.overviewFontIdentityKey = () => 'font-1|disk|/test.glyphs';
            view.isGlyphHydrated = (name) => name === 'A';
            view.reconcileTileHydration = jest.fn();

            expect(view.isSparseHiddenSupportGlyph('A')).toBe(false);
            expect(view.shouldAutoHydrateOverviewTiles()).toBe(true);

            view.enqueueLinkedOverviewHydration('B');
            view.enqueueLinkedOverviewHydration('C');
            view.enqueueLinkedOverviewHydration('B'); // deduplicated

            jest.advanceTimersByTime(20);
            await Promise.resolve();
            await Promise.resolve();

            expect(ensureSparseHydration).toHaveBeenCalledTimes(1);
            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['B', 'C'],
                purpose: 'compile'
            });
            expect(view.reconcileTileHydration).toHaveBeenCalled();
            view.resetLinkedOverviewHydration();
        } finally {
            jest.useRealTimers();
        }
    });

    test('runWithBatchedRemoteAfterSync rebuilds Font model once per catch-up batch instead of once per glyph', () => {
        const orderedNames = Array.from(
            { length: 20 },
            (_, i) => `g_${String(i).padStart(2, '0')}`
        );
        const main = new PatchSyncEngine('win-main-batch');
        const linked = new PatchSyncEngine('win-linked-batch');
        try {
            const fontJson = makeCatalogFontJson(orderedNames);
            main.initFromJson(fontJson);
            linked.setFontJson({});
            linked.applySnapshotBytes([
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    bytes: main.encodeDocumentState(FONT_CORE_DOCUMENT_ID)
                },
                {
                    documentId: FONT_DEPS_DOCUMENT_ID,
                    bytes: main.encodeDocumentState(FONT_DEPS_DOCUMENT_ID)
                }
            ]);
            linked.materializeSnapshotFont();

            let afterSyncCount = 0;
            linked.onAfterSync(() => {
                afterSyncCount += 1;
            });

            const glyphDocIds = main.listLiveGlyphDocumentIds();
            expect(glyphDocIds.length).toBe(20);

            linked.runWithBatchedRemoteAfterSync(() => {
                for (const docId of glyphDocIds) {
                    linked.applyDocumentCatchUp(
                        docId,
                        main.encodeDocumentState(docId)
                    );
                }
            });

            // Must rebuild ONCE for the whole 20-glyph batch, not 20 times!
            expect(afterSyncCount).toBe(1);
            expect(linked.getDocView().glyphs.length).toBe(20);
        } finally {
            main.destroy();
            linked.destroy();
        }
    });

    test('local sparse write-blocker check hydrates synchronously via hydrateLocalGlyphsSyncForWrite and never blames a server', () => {
        const orderedNames = ['.notdef', 'e', 'eogonek'];
        const engine = new PatchSyncEngine('win-local-write');
        try {
            const fontJson = makeCatalogFontJson(orderedNames, 2);
            engine.initFromJson(fontJson);
            const eId = engine
                .glyphDocumentIdForName('e')
                .slice('glyph:'.length);
            const eogonekEntry = Object.values(fontJson.glyphCatalog).find(
                (entry) => entry.name === 'eogonek'
            );
            engine.seedFontDepsFromIndex({
                edges: {
                    [eogonekEntry.glyphId]: { [eId]: 'component' }
                },
                sourceRevision: {}
            });
            engine.beginSparseWorkingSet(fontJson.glyphs.map((g) => g.id));

            // 1. When synchronous hydration cannot hydrate (e.g. linked local window),
            // error says "are still loading", never "are still on the server".
            const ensureLocalGlyphsHydrated = jest
                .fn()
                .mockResolvedValue(undefined);
            window.fontManager = {
                currentFont: { isCloudBacked: () => false },
                isLocalSparseFont: () => false,
                usesLocalSparseHydration: () => true,
                ensureLocalGlyphsHydrated
            };
            expect(() => {
                engine.recordChange(
                    ['glyphs', 'e', 'layers', `layer-${eId}`],
                    'width',
                    501,
                    550
                );
            }).toThrow(/are still loading/);
            expect(ensureLocalGlyphsHydrated).toHaveBeenCalledWith([
                'e',
                'eogonek'
            ]);

            // 2. On main local sparse window, hydrateLocalGlyphsSyncForWrite hydrates
            // the blocker synchronously so the write succeeds immediately!
            window.fontManager = {
                currentFont: { isCloudBacked: () => false },
                isLocalSparseFont: () => true,
                usesLocalSparseHydration: () => true,
                hydrateLocalGlyphsSyncForWrite: (names) => {
                    if (names.includes('eogonek')) {
                        engine.hydrateLocalGlyphsFromWorker([
                            {
                                glyphId: eogonekEntry.glyphId,
                                glyphName: 'eogonek',
                                glyphJson: makeGlyph(
                                    'eogonek',
                                    eogonekEntry.glyphId,
                                    2
                                )
                            }
                        ]);
                        return ['eogonek'];
                    }
                    return [];
                }
            };
            expect(() => {
                engine.recordChange(
                    ['glyphs', 'e', 'layers', `layer-${eId}`],
                    'width',
                    501,
                    550
                );
            }).not.toThrow();
        } finally {
            engine.destroy();
        }
    });

    test('materializeSnapshotFont does not redundantly call _patchGlyphFromYDoc per glyph during catalog sync', () => {
        const orderedNames = Array.from({ length: 80 }, (_, i) =>
            i === 0 ? '.notdef' : `g${i}`
        );
        const main = new PatchSyncEngine('win-main-perf');
        const linked = new PatchSyncEngine('win-linked-perf');
        try {
            const fontJson = makeCatalogFontJson(orderedNames);
            main.initFromJson(fontJson);
            const shards = main.encodeDocumentSet();
            linked.setFontJson({});
            for (let i = 0; i < shards.length; i += 32) {
                linked.applySnapshotBytes(shards.slice(i, i + 32));
            }
            const patchSpy = jest.spyOn(linked, '_patchGlyphFromYDoc');
            const materialized = linked.materializeSnapshotFont();
            expect(patchSpy).not.toHaveBeenCalled();
            expect(materialized.glyphs.map((g) => g.name)).toEqual(
                orderedNames
            );
        } finally {
            main.destroy();
            linked.destroy();
        }
    });

    test('non-bootstrap webpack entries do not transitively import change-bridge-init, patch-sync-engine, or babelfont-model', () => {
        const fs = require('fs');
        const path = require('path');
        const jsRoot = path.resolve(__dirname, '../js');
        const forbidden = new Set([
            'change-bridge-init.ts',
            'patch-sync-engine.ts',
            'babelfont-model.ts',
            'rust-kernel.ts'
        ]);
        const resolveImport = (fromFile, spec) => {
            if (!spec.startsWith('.')) return null;
            const dir = path.dirname(fromFile);
            for (const ext of ['.ts', '.js', '/index.ts', '/index.js', '']) {
                const candidate = path.resolve(dir, spec + ext);
                if (
                    fs.existsSync(candidate) &&
                    fs.statSync(candidate).isFile()
                ) {
                    return candidate;
                }
            }
            return null;
        };
        const extractValueImports = (src) => {
            const specs = [];
            let buf = '';
            let inStmt = false;
            for (const line of src.split('\n')) {
                const trimmed = line.trim();
                if (!inStmt && /^(import|export)\b/.test(trimmed)) {
                    buf = trimmed;
                    inStmt = true;
                } else if (inStmt) {
                    buf += ' ' + trimmed;
                }
                if (inStmt && (buf.includes(';') || /['"]\s*$/.test(buf))) {
                    inStmt = false;
                    if (!/^(import|export)\s+type\b/.test(buf)) {
                        const match = buf.match(
                            /(?:from\s+|import\s+)['"]([^'"]+)['"]/
                        );
                        if (match) specs.push(match[1]);
                    }
                    buf = '';
                }
            }
            return specs;
        };
        for (const entry of [
            'glyph-overview.ts',
            'find-glyph-dialog.ts',
            'overview-view.ts',
            'translations.ts'
        ]) {
            const start = path.join(jsRoot, entry);
            const queue = [[start]];
            const seen = new Set([start]);
            const violations = [];
            while (queue.length > 0) {
                const chain = queue.shift();
                const current = chain[chain.length - 1];
                const rel = path.relative(jsRoot, current).replace(/\\/g, '/');
                if (forbidden.has(rel)) {
                    violations.push(
                        chain
                            .map((f) =>
                                path.relative(jsRoot, f).replace(/\\/g, '/')
                            )
                            .join(' -> ')
                    );
                    continue;
                }
                const src = fs.readFileSync(current, 'utf8');
                for (const spec of extractValueImports(src)) {
                    const next = resolveImport(current, spec);
                    if (next && !seen.has(next)) {
                        seen.add(next);
                        queue.push([...chain, next]);
                    }
                }
            }
            expect(violations).toEqual([]);
        }
    });
});
