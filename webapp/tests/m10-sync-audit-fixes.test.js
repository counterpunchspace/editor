/**
 * Targeted regression tests for Mega-Round 10 Y.Doc sync & font model fixes (#854).
 */
import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { applyIndexedMapArray } from '../js/change-bridge-ydoc';
import { RemoteCascadePreview } from '../js/remote-cascade-preview';
import { recomposeStaleComposites } from '../js/change-bridge-init';
import { LiveDragEditFunnel } from '../js/live-drag-edit-funnel';
import { Font } from '../js/babelfont-model';

function makeMinimalFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                id: 'g-A',
                name: 'A',
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                id: 'g-B',
                name: 'B',
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 10 sync & font model fixes (#854)', () => {
    describe('#854.1 fail-closed collaborator touch cap watermark', () => {
        test('fails closed on undo when collaborator touches exceed MAX_COLLABORATOR_TOUCHES and evict older touches', () => {
            const engine = new PatchSyncEngine('win-local');
            engine.initFromJson(makeMinimalFontJson());

            engine.beginTransaction('Edit A width', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'sidebearing'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'M1'],
                'width',
                600,
                650
            );
            engine.endTransaction();

            expect(engine.canUndo('A', 'M1')).toBe(true);

            // Simulate a collaborator editing A, followed by >2000 touches on other
            // paths so the A touch is evicted from _collaboratorTouches.
            const manyPaths = ['glyphs.A.layers.M1.width'];
            for (let i = 0; i < 2005; i += 1) {
                manyPaths.push(`glyphs.Other${i}.layers.M1.width`);
            }
            engine._noteCollaboratorTouches(manyPaths);

            expect(engine.undo('A', 'M1')).toBeNull();

            // Reset clears the watermark so subsequent edits can be undone normally.
            engine.truncateUndoHistory();
            engine.beginTransaction('Edit A width again', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'sidebearing'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'M1'],
                'width',
                650,
                700
            );
            engine.endTransaction();
            expect(engine.undo('A', 'M1')).not.toBeNull();

            engine.destroy();
        });

        test('preserves disjoint undo when collaborator touches stay below cap', () => {
            const engine = new PatchSyncEngine('win-local');
            engine.initFromJson(makeMinimalFontJson());

            engine.beginTransaction('Edit A width', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'sidebearing'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'M1'],
                'width',
                600,
                650
            );
            engine.endTransaction();

            engine._noteCollaboratorTouches(['glyphs.B.layers.M1.width']);
            expect(engine.undo('A', 'M1')).not.toBeNull();

            engine.destroy();
        });
    });

    describe('#854.2 forwardRetiredLayoutEdits guards', () => {
        test('returns 0 and does not write or emit when read-only or destroyed', () => {
            const engine = new PatchSyncEngine('win-ro');
            engine.initFromJson(makeMinimalFontJson());
            engine.setReadOnly('viewer');
            expect(engine.forwardRetiredLayoutEdits()).toBe(0);
            engine.destroy();
            expect(engine.forwardRetiredLayoutEdits()).toBe(0);
        });
    });

    describe('#854.3 applyIndexedMapArray orphan key cleanup', () => {
        test('deletes stale keys from *ById even when the parent Y.Map is detached', () => {
            const drawingMap = new Y.Map();
            const byId = new Y.Map();
            const a1 = new Y.Map();
            a1.set('id', 'a1');
            a1.set('name', 'top');
            a1.set('x', 10);
            a1.set('y', 20);
            byId.set('a1', a1);

            const stale = new Y.Map();
            stale.set('id', 'stale-1');
            stale.set('name', 'ghost');
            stale.set('x', 0);
            stale.set('y', 0);
            byId.set('stale-1', stale);

            const order = new Y.Array();
            order.insert(0, ['a1', 'stale-1']);
            drawingMap.set('anchorsById', byId);
            drawingMap.set('anchorOrder', order);

            applyIndexedMapArray(drawingMap, 'anchors', [
                { id: 'a1', name: 'top', x: 15, y: 25 }
            ]);

            const doc = new Y.Doc();
            doc.getMap('root').set('drawing', drawingMap);
            const integratedById = doc
                .getMap('root')
                .get('drawing')
                .get('anchorsById');
            expect(integratedById.has('a1')).toBe(true);
            expect(integratedById.has('stale-1')).toBe(false);
            doc.destroy();
        });
    });

    describe('#854.4 RemoteCascadePreview stageOverlay guards', () => {
        test('skips repaint/compile when host becomes busy or refresh is superseded, and catches rejections', async () => {
            let resolveFirst;
            let rejectSecond;
            let stageCall = 0;
            const host = {
                busy: false,
                repaints: [],
                compiles: 0,
                isBusyLocally: () => host.busy,
                recompose: () => [{ glyphName: 'Aacute', layerId: 'M1' }],
                stageOverlay: () => {
                    stageCall += 1;
                    if (stageCall === 1) {
                        return new Promise((resolve) => {
                            resolveFirst = resolve;
                        });
                    }
                    return new Promise((_resolve, reject) => {
                        rejectSecond = reject;
                    });
                },
                requestCompile: () => {
                    host.compiles += 1;
                },
                repaint: (names) => host.repaints.push(names),
                settle: () => [],
                repairComposites: () => []
            };
            const queue = [];
            const clock = {
                now: () => 1000,
                setTimer: () => 1,
                clearTimer: () => {},
                queue: (cb) => queue.push(cb)
            };

            const preview = new RemoteCascadePreview(host, clock);
            preview.noteCollaboratorEdit([
                {
                    path: 'glyphs.A.layers.M1.width',
                    oldValue: 600,
                    newValue: 620
                }
            ]);
            while (queue.length) queue.shift()();
            expect(host.repaints).toEqual([['Aacute']]);

            // User starts a local drag while stageOverlay is in flight.
            host.busy = true;
            resolveFirst(true);
            await Promise.resolve();
            await Promise.resolve();
            expect(host.repaints).toEqual([['Aacute']]);
            expect(host.compiles).toBe(0);

            // Second refresh rejects stageOverlay — must not cause unhandled rejection.
            host.busy = false;
            const errSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            preview.noteCollaboratorEdit([
                {
                    path: 'glyphs.A.layers.M1.width',
                    oldValue: 620,
                    newValue: 640
                }
            ]);
            while (queue.length) queue.shift()();
            rejectSecond(new Error('worker busy'));
            await Promise.resolve();
            await Promise.resolve();
            expect(errSpy).toHaveBeenCalled();
            errSpy.mockRestore();
            preview.destroy();
        });
    });

    describe('#854.5 recomposeStaleComposites transitive stillPending skip', () => {
        test('skips transitive composites built on a drawing skipped due to stillPending', () => {
            const rebuilds = [];
            const makeDrawing = (glyphName, refs) => ({
                id: 'M1',
                components: refs.map((reference) => ({ reference })),
                getMatchingDrawingOnGlyph: (ref) => glyphs[ref]?.drawings[0],
                isAutomaticAlignedDrawing: () => refs.length > 0,
                invalidateContentCaches: () => {},
                invalidateLayoutCache: () => {},
                rebuildAutomaticComposition: () => rebuilds.push(glyphName)
            });
            const glyphs = {
                A: { name: 'A', drawings: [makeDrawing('A', [])] },
                B: { name: 'B', drawings: [makeDrawing('B', ['A'])] },
                C: { name: 'C', drawings: [makeDrawing('C', ['B'])] }
            };
            const prevFontManager = window.fontManager;
            window.fontManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: (name) => glyphs[name],
                        collectComponentDependentGlyphs: () => ['B', 'C']
                    }
                }
            };
            const bridge = {
                glyphDocumentIdForName: (name) => `glyph:${name}`,
                hasResidentGlyphDocument: () => true,
                livePreviewDrawingDiffers: () => true,
                revertLivePreviewDrawings: () => {}
            };

            try {
                const stale = recomposeStaleComposites(
                    bridge,
                    ['A'],
                    [{ glyphName: 'A', layerId: 'M1' }]
                );
                expect(rebuilds).toEqual([]);
                expect(stale).toEqual([]);
            } finally {
                window.fontManager = prevFontManager;
            }
        });
    });

    describe('#854.7 LiveDragEditFunnel drainAndClearQueued for prepare-only request', () => {
        test('runs a queued prepare-only request during drainAndClearQueued instead of dropping it', async () => {
            const funnel = new LiveDragEditFunnel();
            let finishFirstRun;
            let finishSecondPrepare;
            const ran = [];

            funnel.queue({
                run: () =>
                    new Promise((resolve) => {
                        ran.push('first');
                        finishFirstRun = () => resolve(false);
                    })
            });

            funnel.queue({
                prepare: () =>
                    new Promise((resolve) => {
                        finishSecondPrepare = () => resolve(true);
                    }),
                run: () => {
                    ran.push('second');
                    return false;
                }
            });

            const drainPromise = funnel.drainAndClearQueued();
            finishSecondPrepare();
            await Promise.resolve();
            finishFirstRun();
            await drainPromise;

            expect(ran).toEqual(['first', 'second']);
        });
    });

    describe('#854.6 & #854.9 Drawing.setDirectSidebearing and _translateContentsX', () => {
        test('shifts foreground and background drawing contents cleanly', () => {
            const font = new Font({
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        metrics: {},
                        kerning: {}
                    }
                ],
                instances: [],
                glyphs: [
                    {
                        id: 'g-A',
                        name: 'A',
                        layers: [
                            {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 600,
                                background_layer_id: 'bg-M1',
                                shapes: [
                                    {
                                        id: 'p1',
                                        closed: true,
                                        nodes: [
                                            { x: 50, y: 0, nodetype: 'Line' },
                                            { x: 250, y: 0, nodetype: 'Line' },
                                            { x: 250, y: 500, nodetype: 'Line' }
                                        ]
                                    }
                                ],
                                anchors: [
                                    { id: 'a1', name: 'top', x: 150, y: 500 }
                                ],
                                guides: []
                            },
                            {
                                id: 'bg-M1',
                                is_background: true,
                                width: 600,
                                shapes: [
                                    {
                                        id: 'bp1',
                                        closed: true,
                                        nodes: [
                                            { x: 50, y: 0, nodetype: 'Line' },
                                            { x: 250, y: 0, nodetype: 'Line' },
                                            { x: 250, y: 500, nodetype: 'Line' }
                                        ]
                                    }
                                ],
                                anchors: [
                                    { id: 'ba1', name: 'top', x: 150, y: 500 }
                                ],
                                guides: []
                            }
                        ]
                    }
                ]
            });

            const glyph = font.findGlyph('A');
            const fg = glyph.findDrawingById('M1');
            const bg = glyph.findDrawingById('bg-M1');
            fg.setDirectSidebearing('left', 100);

            expect(fg.shapes[0].asPath().nodes[0].x).toBe(100);
            expect(fg.anchors[0].x).toBe(200);
            expect(bg.shapes[0].asPath().nodes[0].x).toBe(100);
            expect(bg.anchors[0].x).toBe(200);
        });
    });
});
