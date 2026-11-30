/**
 * Mega-Round 22 Y.Doc sync, font model & live-drag funnel regression tests:
 *  1. #1221.1: LiveDragEditFunnel.flushPendingCommit drains any keyboard
 *     preview queued while activeCommit is in flight before invoking the
 *     subsequent pendingCommit.
 *  2. #1221.2: requestPreviewOverlayCompile clears matching compile context
 *     on fontManager immediately after autoCompileManager.checkAndSchedule().
 *  3. #1221.3: diffYArray compares Y.Map array elements canonically regardless
 *     of key order (zero CRDT churn on unchanged objects), and setYPath on
 *     Y.Array short-circuits identical primitive writes.
 *  4. #1221.6a: Font.deleteGlyphs deletes multiple glyphs in a single O(N)
 *     pass while preserving remaining glyphs.
 *  5. #1221.6b: _prepareHistoryReplay checks _hasDocForId before waking
 *     dormant glyph Y.Docs so an aborted replay leaves dormant docs parked.
 */

import * as Y from 'yjs';
import { LiveDragEditFunnel } from '../js/live-drag-edit-funnel';
import { diffYArray, setYPath, toYType } from '../js/change-bridge-ydoc';
import { Font } from '../js/babelfont-model';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { createLinkedPreviewHost } from '../js/change-bridge-init';

function makeFontJson(glyphNames = ['a', 'b', 'c']) {
    return {
        upm: 1000,
        axes: [
            {
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Light' },
                location: { wght: 100 },
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        features: { prefixes: {}, classes: {}, features: [] },
        glyphs: glyphNames.map((name, idx) => ({
            name,
            id: `g-${name}`,
            category: 'Base',
            codepoints: [0x61 + idx],
            layers: [
                {
                    id: 'M1',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    shapes: [],
                    anchors: []
                }
            ]
        }))
    };
}

describe('Mega-Round 22 sync, model & funnel fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('#1221.1: flushPendingCommit drains newly queued preview before running next pendingCommit', async () => {
        const events = [];
        const origRaf = global.requestAnimationFrame;
        global.requestAnimationFrame = (cb) => {
            cb(0);
            return 0;
        };
        try {
            const funnel = new LiveDragEditFunnel();
            let resolveFirstCommit;
            let resolveSecondRun;
            const secondRunStarted = new Promise((resolve) => {
                resolveSecondRun = resolve;
            });
            let releaseSecondRun;
            const secondRunGate = new Promise((resolve) => {
                releaseSecondRun = resolve;
            });

            funnel.scheduleCommit(async () => {
                events.push('commit1:start');
                await new Promise((resolve) => {
                    resolveFirstCommit = resolve;
                });
                events.push('commit1:end');
            });

            const flushPromise = funnel.flushPendingCommit();
            // Yield so commit1 starts.
            await Promise.resolve();
            await Promise.resolve();
            expect(events).toEqual(['commit1:start']);

            // While commit1 is active, queue a new keyboard preview + commit2.
            funnel.queue({
                kind: 'outline',
                render: () => {
                    events.push('preview2:render');
                },
                run: async () => {
                    events.push('preview2:run-start');
                    resolveSecondRun();
                    await secondRunGate;
                    events.push('preview2:run-end');
                }
            });
            funnel.scheduleCommit(async () => {
                events.push('commit2:start');
            });

            await secondRunStarted;
            resolveFirstCommit();
            // Yield microtasks — commit2 must NOT start while preview2 is running.
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            expect(events).not.toContain('commit2:start');

            releaseSecondRun();
            await flushPromise;
            expect(events).toEqual([
                'commit1:start',
                'preview2:render',
                'preview2:run-start',
                'commit1:end',
                'preview2:run-end',
                'commit2:start'
            ]);
        } finally {
            global.requestAnimationFrame = origRaf;
        }
    });

    test('#1221.2: requestPreviewOverlayCompile clears matching compile context after scheduling', async () => {
        const prevFm = window.fontManager;
        const prevAcm = window.autoCompileManager;
        let lastChangeSource = null;
        let lastEditType = null;
        const clearEditingCompileContext = jest.fn(() => {
            lastChangeSource = null;
            lastEditType = null;
        });
        const checkAndSchedule = jest.fn();
        window.fontManager = {
            get lastChangeSource() {
                return lastChangeSource;
            },
            get lastEditType() {
                return lastEditType;
            },
            setEditingCompileContext: jest.fn((source, editType) => {
                lastChangeSource = source;
                lastEditType = editType;
            }),
            clearEditingCompileContext,
            currentFont: {
                requestRecompileWithoutDataChange: jest.fn()
            }
        };
        window.autoCompileManager = { checkAndSchedule };
        try {
            const host = createLinkedPreviewHost({
                revertLivePreviewDrawings: jest.fn()
            });
            host.requestCompile({
                changeSource: 'linked-live-preview',
                editType: 'outline'
            });
            expect(checkAndSchedule).toHaveBeenCalledTimes(1);
            expect(clearEditingCompileContext).toHaveBeenCalledTimes(1);
            expect(lastChangeSource).toBeNull();
            expect(lastEditType).toBeNull();
        } finally {
            window.fontManager = prevFm;
            window.autoCompileManager = prevAcm;
        }
    });

    test('#1221.3: diffYArray avoids CRDT churn on reordered Y.Map keys and setYPath skips identical array primitives', () => {
        const doc = new Y.Doc();
        const root = doc.getMap('font');
        const axes = new Y.Array();
        const axisMap = new Y.Map();
        // Insert keys in reverse order compared to nextValues below.
        axisMap.set('max', 900);
        axisMap.set('default', 400);
        axisMap.set('min', 100);
        axisMap.set('tag', 'wght');
        axes.insert(0, [axisMap]);
        root.set('axes', axes);

        const nums = new Y.Array();
        nums.insert(0, [10, 20, 30]);
        root.set('nums', nums);

        let updates = 0;
        doc.on('update', () => {
            updates += 1;
        });

        // Same logical object with different JS key order -> zero Yjs updates.
        doc.transact(() => {
            diffYArray(axes, [
                { tag: 'wght', min: 100, default: 400, max: 900 }
            ]);
        });
        expect(updates).toBe(0);
        expect(axes.get(0)).toBe(axisMap);

        // Identical primitive write to Y.Array index -> zero Yjs updates.
        doc.transact(() => {
            setYPath(root, ['nums', 1], 20);
        });
        expect(updates).toBe(0);

        // Actual change still writes cleanly.
        doc.transact(() => {
            setYPath(root, ['nums', 1], 25);
        });
        expect(updates).toBe(1);
        expect(nums.toArray()).toEqual([10, 25, 30]);

        // Primitive diffYArray still updates cleanly.
        doc.transact(() => {
            diffYArray(nums, [10, 25, 30, 40]);
        });
        expect(nums.toArray()).toEqual([10, 25, 30, 40]);

        // toYType check for new element insertion.
        doc.transact(() => {
            diffYArray(axes, [
                { tag: 'wght', min: 100, default: 400, max: 900 },
                { tag: 'wdth', min: 75, default: 100, max: 125 }
            ]);
        });
        expect(axes.length).toBe(2);
        expect(axes.get(0)).toBe(axisMap);
        expect(toYType({ a: 1 })).toBeInstanceOf(Y.Map);
    });

    test('#1221.6a: Font.deleteGlyphs removes multiple glyphs in one pass', () => {
        const font = new Font(makeFontJson(['a', 'b', 'c', 'd', 'e']));
        font.deleteGlyphs(['b', 'd']);
        expect(font.glyphs.map((g) => g.name)).toEqual(['a', 'c', 'e']);
        expect(font.findGlyph('b')).toBeUndefined();
        expect(font.findGlyph('d')).toBeUndefined();
        expect(font.findGlyph('c')?.name).toBe('c');
    });

    test('#1221.6b: _prepareHistoryReplay does not wake dormant glyph docs when another target doc is missing', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeFontJson(['a', 'b']);
        engine.initFromJson(fontJson);

        const idA = engine._glyphIdByName.get('a');
        expect(idA).toBeTruthy();
        // Park glyph 'a' into dormant bytes and drop glyph 'b' so 'b' is missing.
        const parked = engine._parkGlyphDoc(idA);
        expect(parked).toBe(true);
        expect(engine._glyphDocs.has(idA)).toBe(false);
        expect(engine._dormantGlyphStates.has(idA)).toBe(true);

        const idB = engine._glyphIdByName.get('b');
        engine._glyphDocs.delete(idB);
        engine._dormantGlyphStates.delete(idB);

        const fakeItem = {
            id: 'item-1',
            entries: [
                {
                    op: 'set',
                    path: 'glyphs.a.layers.M1.width',
                    oldValue: 500,
                    newValue: 600
                },
                {
                    op: 'set',
                    path: 'glyphs.b.layers.M1.width',
                    oldValue: 500,
                    newValue: 650
                }
            ]
        };

        const prepared = engine._prepareHistoryReplay(fakeItem, 'undo');
        expect(prepared).toBeNull();
        // Glyph 'a' must remain dormant (never woken during missing check).
        expect(engine._glyphDocs.has(idA)).toBe(false);
        expect(engine._dormantGlyphStates.has(idA)).toBe(true);
    });
});
