const Y = require('../js/rust-yrs');
const {
    PatchSyncEngine,
    historyEntryChangesInterpolationStructure
} = require('../js/patch-sync-engine');
const { WindowSync } = require('../js/window-sync');

function makeIncrementalDelta() {
    const srcDoc = new Y.Doc({ gc: false });
    srcDoc.getMap('glyph').set('name', 'A');
    const sv = Y.encodeStateVector(srcDoc);
    srcDoc.getMap('glyph').set('width', 600);
    const delta = Y.encodeStateAsUpdate(srcDoc, sv);
    srcDoc.destroy();
    return delta;
}

describe('Cycle 21 Wave 1 Collab & Memory fixes', () => {
    test('CT-82: linked-window undo-of-delete on main is not dropped, while linked window drops collaborator delta for deleted glyph', async () => {
        const prevWindowRole = window.windowRole;
        const deltaBytes = makeIncrementalDelta();
        try {
            // Case 1: Main window receiving a linked-window local undo-of-delete packet.
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            const mainBridge = {
                hasDocumentInstance: jest.fn(() => false),
                hasLoadedDocumentState: jest.fn(() => false),
                isDeletedGlyphDocument: jest.fn(() => true),
                onLocalUpdate: () => () => {},
                onGlyphRevisionFeed: () => () => {},
                onDocumentLoaded: () => () => {},
                onReadOnlyChanged: () => () => {}
            };
            const mainSync = new WindowSync(mainBridge, {
                channelName: 'ct82-main'
            });
            const enqueueSpy = jest
                .spyOn(mainSync, '_enqueueMissingGlyphIds')
                .mockImplementation(() => {});

            const linkedUndoPacket = {
                type: 'yjs-update',
                documentId: 'glyph:g-del',
                update: deltaBytes,
                fromCollaborator: false,
                collaborationMessage: { source: 'window-sync', metadata: {} }
            };
            expect(mainSync._packetsReadyToApply(linkedUndoPacket)).toEqual([]);
            expect(mainSync._heldUntilLoaded.count('glyph:g-del')).toBe(1);
            await Promise.resolve();
            // Must NOT drop the held packet on main; requests hydration instead.
            expect(mainSync._heldUntilLoaded.count('glyph:g-del')).toBe(1);
            expect(enqueueSpy).toHaveBeenCalledWith(['g-del'], {
                immediate: true
            });
            mainSync.destroy();

            // Case 2: Linked window receiving a collaborator delta for an unloaded deleted glyph.
            window.windowRole = {
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            const linkedSync = new WindowSync(mainBridge, {
                channelName: 'ct82-linked'
            });
            const collabPacket = {
                type: 'yjs-update',
                documentId: 'glyph:g-del',
                update: deltaBytes,
                fromCollaborator: true,
                collaborationMessage: { source: 'window-sync', metadata: {} }
            };
            expect(linkedSync._packetsReadyToApply(collabPacket)).toEqual([]);
            expect(linkedSync._heldUntilLoaded.count('glyph:g-del')).toBe(0);
            linkedSync.destroy();
        } finally {
            window.windowRole = prevWindowRole;
        }
    });

    test('CT-82: PM-153 skips auto-teardown when windowSync has connected linked peers', () => {
        const prevWindowSync = window.windowSync;
        const engine = new PatchSyncEngine('win-ct82-main');
        try {
            window.windowSync = { peers: new Map([['peer-1', {}]]) };
            expect(engine._hasConnectedLinkedPeers()).toBe(true);

            window.windowSync = { peers: new Map() };
            expect(engine._hasConnectedLinkedPeers()).toBe(false);
        } finally {
            engine.destroy();
            window.windowSync = prevWindowSync;
        }
    });

    test('PM-154: applyRemoteUpdate restores format_specific after >= 256 KiB pre-clear on !didChange and drawing-scoped didChange', () => {
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    id: 'g-pm154',
                    name: 'A',
                    codepoints: [65],
                    format_specific: { 'com.example.keep': 1 },
                    layers: [
                        {
                            id: 'L1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            format_specific: { siblingKey: 'keep-me' }
                        }
                    ]
                }
            ],
            features: { features: [], prefixes: {}, classes: {} }
        };
        const engine = new PatchSyncEngine('win-pm154');
        engine.initFromJson(fontData);

        const peer = new PatchSyncEngine('win-pm154-peer');
        peer.initFromJson(JSON.parse(JSON.stringify(fontData)));
        const glyphDoc = peer._docForId('glyph:g-pm154');
        // Write a >= 256 KiB payload into peer's glyph doc to create a large update.
        glyphDoc.transact(() => {
            glyphDoc.getMap('glyph').set('note', 'x'.repeat(270 * 1024));
        });
        const hugeUpdate = Y.encodeStateAsUpdate(glyphDoc);
        expect(hugeUpdate.byteLength).toBeGreaterThanOrEqual(256 * 1024);

        const rustDocStore = require('../js/rust-doc-store');
        const clearSpy = jest
            .spyOn(rustDocStore, 'clearRustGlyphFormatSpecific')
            .mockReturnValue(true);
        const patchSpy = jest.spyOn(engine, '_patchGlyphFromYDoc');
        const drawingEntry = {
            id: 1,
            timestamp: Date.now(),
            windowId: 'win-pm154-peer',
            windowRoleLabel: 'Peer',
            historyAction: 'change',
            op: 'set',
            path: 'glyphs.A.layers.L1.width',
            oldValue: 500,
            newValue: 500
        };
        try {
            // First apply (didChange = true) with drawing-scoped remote entry.
            const applied = engine.applyRemoteUpdate(
                hugeUpdate,
                [drawingEntry],
                undefined,
                'glyph:g-pm154'
            );
            expect(applied).toBe(true);
            expect(clearSpy).toHaveBeenCalledTimes(1);
            expect(patchSpy).toHaveBeenCalledWith('A');

            // Second apply of the exact same hugeUpdate (didChange = false).
            patchSpy.mockClear();
            const reapplied = engine.applyRemoteUpdate(
                hugeUpdate,
                [drawingEntry],
                undefined,
                'glyph:g-pm154'
            );
            expect(reapplied).toBe(false);
            expect(clearSpy).toHaveBeenCalledTimes(2);
            expect(patchSpy).toHaveBeenCalledWith('A');
        } finally {
            clearSpy.mockRestore();
            patchSpy.mockRestore();
            peer.destroy();
            engine.destroy();
        }
    });

    test('CT-83: toggling com.counterpunch.pen changes interpolation structure while numeric pen handle drags do not', () => {
        const toggleDirectOn = {
            op: 'set',
            path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.counterpunch.pen',
            oldValue: undefined,
            newValue: { width: 40 }
        };
        const toggleDirectOff = {
            op: 'delete',
            path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.counterpunch.pen',
            oldValue: { width: 40 },
            newValue: undefined
        };
        const dragDirectWidth = {
            op: 'set',
            path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.counterpunch.pen.width',
            oldValue: 40,
            newValue: 55
        };
        const dragDirectObj = {
            op: 'set',
            path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.counterpunch.pen',
            oldValue: { width: 40 },
            newValue: { width: 55 }
        };
        const toggleGlyphsAttrOn = {
            op: 'set',
            path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.schriftgestalt.Glyphs.attr',
            oldValue: {},
            newValue: { 'com.counterpunch.pen': { width: 40 } }
        };
        const dragGlyphsAttr = {
            op: 'set',
            path: 'glyphs.A.layers.L1.shapes.0.format_specific.com.schriftgestalt.Glyphs.attr',
            oldValue: { 'com.counterpunch.pen': { width: 40 } },
            newValue: { 'com.counterpunch.pen': { width: 55 } }
        };

        expect(historyEntryChangesInterpolationStructure(toggleDirectOn)).toBe(
            true
        );
        expect(historyEntryChangesInterpolationStructure(toggleDirectOff)).toBe(
            true
        );
        expect(historyEntryChangesInterpolationStructure(dragDirectWidth)).toBe(
            false
        );
        expect(historyEntryChangesInterpolationStructure(dragDirectObj)).toBe(
            false
        );
        expect(
            historyEntryChangesInterpolationStructure(toggleGlyphsAttrOn)
        ).toBe(true);
        expect(historyEntryChangesInterpolationStructure(dragGlyphsAttr)).toBe(
            false
        );
    });
});
