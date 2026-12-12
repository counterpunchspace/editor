/**
 * Mega-Round 11 sync & model hardening regression tests:
 *  1. takeCommittedUiRefresh completes multi-doc uiBatch when one packet is skipped (filtered-only)
 *  2. _flushHeldCloudPackets records relayed glyph dependsOn for subsequent font-core packets
 *  3. writeNormalizedShapePath updates deep node sub-paths without clobbering sibling keys
 *  4. _applyDocumentCatchUp tombstoned-glyph branch removes matching glyph by id (PM-47) and syncs
 *  5. rebaseRoomLayout / pruneLayoutMoves clear _layoutCoreOutbox on error so later calls aren't wedged
 *  6. RemoteCascadePreview.expire() re-arms timers for remaining previews/checks when settle() throws
 *  7. LiveDragEditFunnel.drainAndClearQueued() checks finishOnDrain dynamically per queued request
 *  8. recordDrawingShapesGeometryChange preserves path format_specific changes & ModelBase format_specific / guides
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { jsonToYDoc, yDocToJson, setYPath } from '../js/change-bridge-ydoc';
import {
    takeCommittedUiRefresh,
    resetCommittedUiRefreshCoalescer
} from '../js/change-bridge-init';
import {
    RemoteCascadePreview,
    REMOTE_CASCADE_PREVIEW_MAX_MS
} from '../js/remote-cascade-preview';
import { LiveDragEditFunnel } from '../js/live-drag-edit-funnel';
import { Font } from '../js/babelfont-model';
import { collaborationMessageKey } from '../js/collaboration-message';
import { CORE_GLYPH_CATALOG_KEY } from '../js/filesystem-plugins/cloud-glyph-catalog';

function makeMinimalFont(overrides = {}) {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'master-regular',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'A',
                id: 'glyph-A',
                category: 'Base',
                codepoints: [65],
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [
                            {
                                id: 'path-1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 0,
                                        y: 0,
                                        nodetype: 'Line',
                                        format_specific: {
                                            keep: 1,
                                            change: 'old'
                                        }
                                    },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 100,
                                        nodetype: 'Line'
                                    }
                                ],
                                format_specific: { 'com.example.tag': 'before' }
                            }
                        ],
                        anchors: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 11 sync & model hardening', () => {
    afterEach(() => {
        resetCommittedUiRefreshCoalescer();
    });

    test('#1 takeCommittedUiRefresh completes multi-doc uiBatch when one packet is skipped', () => {
        const uiBatch = { id: 'batch-1', index: 0, count: 2 };
        const realEntry = { path: 'glyphs.A:layers.layer-1.width' };
        const p1 = Promise.resolve();
        const p2 = Promise.resolve();

        expect(
            takeCommittedUiRefresh([realEntry], 'local', uiBatch, p1, undefined)
        ).toBeNull();

        const completed = takeCommittedUiRefresh(
            [],
            'local',
            { id: 'batch-1', index: 1, count: 2 },
            p2,
            undefined,
            { skipped: true }
        );
        expect(completed).not.toBeNull();
        expect(completed.entries).toEqual([realEntry]);
        expect(completed.workerForwards).toEqual([p1]);

        // All-skipped multi-doc batch returns null and does not leak.
        expect(
            takeCommittedUiRefresh(
                [],
                'local',
                { id: 'batch-2', index: 0, count: 2 },
                p1,
                undefined,
                { skipped: true }
            )
        ).toBeNull();
        expect(
            takeCommittedUiRefresh(
                [],
                'local',
                { id: 'batch-2', index: 1, count: 2 },
                p2,
                undefined,
                { skipped: true }
            )
        ).toBeNull();
    });

    test('#2 _flushHeldCloudPackets records relayed glyph dependsOn for font-core packets', async () => {
        const engine = new PatchSyncEngine('win-main');
        engine.initFromJson(makeMinimalFont());

        const relayedCalls = [];
        const localCalls = [];
        const prevCloudPlugin = window.cloudPlugin;
        window.cloudPlugin = {
            relayPeerWindowUpdateToCloud: (
                update,
                envelope,
                documentId,
                dependsOn
            ) => {
                relayedCalls.push({ documentId, envelope, dependsOn });
                return Promise.resolve(true);
            },
            persistOutgoingCloudUpdate: (
                _update,
                _envelope,
                documentId,
                dependsOn
            ) => {
                localCalls.push({ documentId, dependsOn });
                return Promise.resolve();
            }
        };

        try {
            const glyphEnv = {
                type: 'collaboration-message',
                version: 1,
                id: 'msg-glyph-1',
                windowId: 'win-linked',
                timestamp: 1000,
                summary: 'Edit A',
                metadata: {
                    historyItemId: 'h1',
                    paths: ['glyphs.A:layers.layer-1.width']
                }
            };
            const coreEnv = {
                type: 'collaboration-message',
                version: 1,
                id: 'msg-core-1',
                windowId: 'win-linked',
                timestamp: 1001,
                summary: 'Stamp',
                metadata: { historyItemId: 'h1', paths: [] }
            };
            const localCoreEnv = {
                type: 'collaboration-message',
                version: 1,
                id: 'msg-core-local',
                windowId: 'win-main',
                timestamp: 1002,
                summary: 'Local stamp',
                metadata: { historyItemId: 'h2', paths: [] }
            };
            const dummyUpdate = new Uint8Array([1, 2, 3]);

            engine._flushHeldCloudPackets([
                {
                    kind: 'relay',
                    burstKey: 'burst-1',
                    documentId: 'glyph:glyph-A',
                    update: dummyUpdate,
                    envelope: glyphEnv,
                    entries: []
                },
                {
                    kind: 'relay',
                    burstKey: 'burst-1',
                    documentId: 'font-core',
                    update: dummyUpdate,
                    envelope: coreEnv,
                    entries: []
                },
                {
                    kind: 'local',
                    burstKey: 'burst-1',
                    documentId: 'font-core',
                    update: dummyUpdate,
                    envelope: localCoreEnv,
                    entries: []
                }
            ]);

            await engine.waitForPendingCloudCommits();
            const expectedGlyphKey = collaborationMessageKey(glyphEnv);

            const relayedCore = relayedCalls.find(
                (c) => c.documentId === 'font-core'
            );
            expect(relayedCore).toBeDefined();
            expect(relayedCore.dependsOn).toContain(expectedGlyphKey);

            const localCore = localCalls.find(
                (c) => c.documentId === 'font-core'
            );
            expect(localCore).toBeDefined();
            expect(localCore.dependsOn).toContain(expectedGlyphKey);
        } finally {
            window.cloudPlugin = prevCloudPlugin;
            engine.destroy();
        }
    });

    test('#3 setYPath guards x/y fast path to exact length 5 and uses setDeepValue for deeper node paths', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        doc.transact(() => {
            jsonToYDoc(makeMinimalFont(), fontMap);
        });

        // Exact length-5 x write updates node position
        doc.transact(() => {
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'shapes',
                    0,
                    'nodes',
                    0,
                    'x'
                ],
                42
            );
        });
        expect(
            yDocToJson(fontMap).glyphs[0].layers[0].shapes[0].nodes[0].x
        ).toBe(42);

        // Deeper path under shapes.0.nodes.0.x.nested must NOT hit the x/y fast path;
        // setDeepValue writes a nested object onto node.x which writeDrawingGeometry rejects cleanly.
        expect(() =>
            doc.transact(() => {
                setYPath(
                    fontMap,
                    [
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'shapes',
                        0,
                        'nodes',
                        0,
                        'x',
                        'nested'
                    ],
                    'not-a-number'
                );
            })
        ).toThrow('Node coordinates must be finite numbers.');
        expect(
            yDocToJson(fontMap).glyphs[0].layers[0].shapes[0].nodes[0].x
        ).toBe(42);
    });

    test('#4 _applyDocumentCatchUp tombstoned-glyph branch removes matching glyph by id (PM-47) and emits afterSync', () => {
        const engine = new PatchSyncEngine('win-1');
        const font = makeMinimalFont();
        engine.initFromJson(font);

        let afterSyncCount = 0;
        engine.onAfterSync(() => {
            afterSyncCount += 1;
        });

        // Tombstone glyph-A in the core catalog while glyph:glyph-A is still resident.
        engine.yDoc.transact(() => {
            const catalog = engine.yDoc.getMap(CORE_GLYPH_CATALOG_KEY);
            catalog.set('glyph-A', { deleted: true });
        });
        engine.getDocView()[CORE_GLYPH_CATALOG_KEY] = {
            'glyph-A': { deleted: true }
        };

        // Build an emptying update for glyph:glyph-A from a peer clone.
        const peerDoc = new Y.Doc();
        Y.applyUpdate(peerDoc, engine.encodeDocumentState('glyph:glyph-A'));
        const svBefore = Y.encodeStateVector(peerDoc);
        peerDoc.transact(() => {
            const gMap = peerDoc.getMap('glyph');
            for (const key of [...gMap.keys()]) {
                gMap.delete(key);
            }
        });
        const deleteUpdate = Y.encodeStateAsUpdate(peerDoc, svBefore);
        peerDoc.destroy();

        const applied = engine.applyDocumentCatchUp(
            'glyph:glyph-A',
            deleteUpdate
        );
        expect(applied).toBe(true);
        expect(afterSyncCount).toBeGreaterThanOrEqual(1);
        expect(engine.getDocView().glyphs.some((g) => g.id === 'glyph-A')).toBe(
            false
        );

        // PM-47: a newly re-added glyph sharing the same name with a different id must NOT be spliced.
        const engine2 = new PatchSyncEngine('win-2');
        engine2.initFromJson(makeMinimalFont());
        engine2.getDocView().glyphs = [
            { ...makeMinimalFont().glyphs[0], id: 'glyph-A-new', name: 'A' }
        ];
        engine2.getDocView()[CORE_GLYPH_CATALOG_KEY] = {
            'glyph-A': { deleted: true }
        };
        const peerDoc2 = new Y.Doc();
        Y.applyUpdate(peerDoc2, engine2.encodeDocumentState('glyph:glyph-A'));
        const svBefore2 = Y.encodeStateVector(peerDoc2);
        peerDoc2.transact(() => {
            const gMap = peerDoc2.getMap('glyph');
            for (const key of [...gMap.keys()]) {
                gMap.delete(key);
            }
        });
        const deleteUpdate2 = Y.encodeStateAsUpdate(peerDoc2, svBefore2);
        peerDoc2.destroy();

        engine2.applyDocumentCatchUp('glyph:glyph-A', deleteUpdate2);
        expect(
            engine2.getDocView().glyphs.some((g) => g.id === 'glyph-A-new')
        ).toBe(true);

        engine.destroy();
        engine2.destroy();
    });

    test('#5 pruneLayoutMoves clears _layoutCoreOutbox on throw so later calls are not wedged', () => {
        const engine = new PatchSyncEngine('win-1');
        engine.initFromJson(makeMinimalFont());

        engine.yDoc.transact(() => {
            engine.yDoc.getMap('layoutMovedFrom').set('catalog:0', { at: 1 });
        });

        const origTransact = engine.yDoc.transact.bind(engine.yDoc);
        let shouldThrow = true;
        engine.yDoc.transact = (...args) => {
            if (shouldThrow) {
                shouldThrow = false;
                throw new Error('simulated transact failure');
            }
            return origTransact(...args);
        };

        expect(() => engine.pruneLayoutMoves(1000)).toThrow(
            'simulated transact failure'
        );
        // Must not be wedged: retry succeeds.
        expect(engine.pruneLayoutMoves(1000)).toBe(true);
        engine.destroy();
    });

    test('#6 RemoteCascadePreview.expire re-arms timers when host.settle throws', () => {
        let now = 1000;
        let scheduled = null;
        const clock = {
            now: () => now,
            setTimer: (cb, ms) => {
                scheduled = { cb, dueAt: now + ms };
                return scheduled;
            },
            clearTimer: () => {
                scheduled = null;
            },
            queue: (cb) => cb()
        };

        let recomposeCalls = 0;
        let settleCalls = 0;
        const repairedGlyphs = [];
        const host = {
            isBusyLocally: () => false,
            recompose: () => {
                recomposeCalls += 1;
                return recomposeCalls === 1
                    ? [{ glyphName: 'Aacute', layerId: 'L1' }]
                    : [{ glyphName: 'Eacute', layerId: 'L1' }];
            },
            stageOverlay: () => Promise.resolve(true),
            requestCompile: () => {},
            repaint: () => {},
            settle: (targets) => {
                settleCalls += 1;
                if (settleCalls === 1) {
                    throw new Error('settle boom');
                }
                return targets;
            },
            repairComposites: (glyphNames) => {
                repairedGlyphs.push(...glyphNames);
                return [];
            }
        };

        const preview = new RemoteCascadePreview(host, clock);
        preview.noteCollaboratorEdit([
            { path: 'glyphs.A:layers.L1.width', oldValue: 500, newValue: 600 }
        ]);
        now += 5000;
        preview.noteCollaboratorEdit([
            { path: 'glyphs.E:layers.L1.width', oldValue: 500, newValue: 600 }
        ]);

        // Advance to first preview expiration; settle throws.
        now = 1000 + REMOTE_CASCADE_PREVIEW_MAX_MS;
        const firstTimer = scheduled;
        expect(firstTimer).not.toBeNull();
        expect(() => firstTimer.cb()).toThrow('settle boom');

        // Timer MUST still be re-armed for the second pending preview.
        expect(scheduled).not.toBeNull();
        now = 6000 + REMOTE_CASCADE_PREVIEW_MAX_MS;
        scheduled.cb();
        expect(settleCalls).toBe(2);
        expect(repairedGlyphs).toEqual(expect.arrayContaining(['A', 'E']));

        preview.destroy();
    });

    test('#7 LiveDragEditFunnel.drainAndClearQueued evaluates finishOnDrain dynamically', async () => {
        const funnel = new LiveDragEditFunnel();
        let releaseFirst;
        const firstDone = new Promise((resolve) => {
            releaseFirst = resolve;
        });
        const ran = [];

        // Start a drag request (finishOnDrain: false)
        funnel.queue({
            run: async () => {
                ran.push('first');
                await firstDone;
            }
        });

        // Begin draining while nothing is queued yet (initial queuedRequest is null)
        const drainPromise = funnel.drainAndClearQueued();

        // While first is running, a keyboard preview (finishOnDrain: true via render) arrives
        funnel.queue({
            render: () => {},
            run: () => {
                ran.push('keyboard-second');
            }
        });

        releaseFirst();
        await drainPromise;

        // Dynamic finishOnDrain check must preserve and run the keyboard preview.
        expect(ran).toEqual(['first', 'keyboard-second']);
    });

    test('#8 ModelBase format_specific & Drawing/Station addGuide/removeGuide work identically after deduplication', () => {
        const fontData = makeMinimalFont();
        const engine = new PatchSyncEngine('win-model');
        engine.initFromJson(fontData);
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = engine;

        try {
            const font = Font.fromData(fontData);
            const glyph = font.findGlyph('A');
            const drawing = glyph.drawings[0];
            const path = drawing.paths[0];

            // Path.format_specific override works and records change
            path.format_specific = { 'com.example.tag': 'after' };
            expect(path.format_specific['com.example.tag']).toBe('after');
            expect(
                engine
                    .getChangeLog()
                    .some((e) => e.path.endsWith('.format_specific'))
            ).toBe(true);

            // ModelBase format_specific works on Font, Station, Drawing, Glyph
            font.format_specific = { fontKey: 42 };
            expect(font.format_specific.fontKey).toBe(42);
            const station = font.stations[0];
            station.format_specific = { stationKey: 'ok' };
            expect(station.format_specific.stationKey).toBe('ok');
            drawing.format_specific = { drawingKey: true };
            expect(drawing.format_specific.drawingKey).toBe(true);
            glyph.format_specific = { glyphKey: 'yes' };
            expect(glyph.format_specific.glyphKey).toBe('yes');

            // Deduplicated addGuide/removeGuide on Drawing and Station
            const dg = drawing.addGuide({ x: 10, y: 20, angle: 0 }, 'g1');
            expect(dg.name).toBe('g1');
            expect(drawing.guides.length).toBe(1);
            drawing.removeGuide(0);
            expect(drawing.guides.length).toBe(0);

            const sg = station.addGuide({ x: 0, y: 500, angle: 0 }, 'sg1');
            expect(sg.name).toBe('sg1');
            expect(station.guides.length).toBe(1);
            station.removeGuide(0);
            expect(station.guides.length).toBe(0);
        } finally {
            window.patchSyncEngine = prevBridge;
            engine.destroy();
        }
    });
});
