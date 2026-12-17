const Y = require('../js/rust-yrs');
const {
    collaborationEnvelopeToLogItem
} = require('../js/collaboration-message');
const { WindowSync } = require('../js/window-sync');

describe('Cycle 20 Wave 1 Collab & Memory fixes', () => {
    test('CT-79: unloaded deltaCatchUp is held and requests hydration instead of draining held deltas', async () => {
        const prevWindowRole = window.windowRole;
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const bridge = {
            hasDocumentInstance: jest.fn(() => false),
            hasLoadedDocumentState: jest.fn(() => false),
            isDeletedGlyphDocument: jest.fn(() => false),
            applyDocumentCatchUp: jest.fn(),
            applyRemoteUpdate: jest.fn(),
            onLocalUpdate: () => () => {},
            onGlyphRevisionFeed: () => () => {},
            onDocumentLoaded: () => () => {},
            onReadOnlyChanged: () => () => {}
        };
        const sync = new WindowSync(bridge, { channelName: 'ct79-test' });
        const enqueueSpy = jest
            .spyOn(sync, '_enqueueMissingGlyphIds')
            .mockImplementation(() => {});

        try {
            // Build a real non-complete incremental Yjs delta (clock > 0).
            const srcDoc = new Y.Doc({ gc: false });
            srcDoc.getMap('glyph').set('name', 'A');
            const sv = Y.encodeStateVector(srcDoc);
            srcDoc.getMap('glyph').set('width', 600);
            const deltaBytes = Y.encodeStateAsUpdate(srcDoc, sv);
            srcDoc.destroy();

            // Pre-hold an earlier delta for glyph:g1.
            const earlierDelta = {
                type: 'yjs-update',
                documentId: 'glyph:g1',
                update: deltaBytes,
                collaborationMessage: {
                    source: 'window-sync',
                    metadata: {}
                }
            };
            expect(sync._packetsReadyToApply(earlierDelta)).toEqual([]);
            expect(sync._heldUntilLoaded.count('glyph:g1')).toBe(1);

            // Now a deltaCatchUp packet arrives for the same unloaded shard.
            const deltaCatchUpPacket = {
                type: 'yjs-update',
                documentId: 'glyph:g1',
                update: deltaBytes,
                collaborationMessage: {
                    source: 'window-sync.catch-up',
                    metadata: { deltaCatchUp: true }
                }
            };
            expect(sync._packetsReadyToApply(deltaCatchUpPacket)).toEqual([]);
            // Must NOT have drained the held delta; both stay held.
            expect(sync._heldUntilLoaded.count('glyph:g1')).toBe(2);

            // Microtask schedules hydration for glyph g1.
            await Promise.resolve();
            expect(enqueueSpy).toHaveBeenCalledWith(['g1'], {
                immediate: true
            });

            // Direct fallback in _applyInboundYjsMessages when shard has an empty shell doc
            // (hasDocumentInstance = true, hasLoadedDocumentState = false).
            enqueueSpy.mockClear();
            sync._heldUntilLoaded.take('glyph:g1');
            bridge.hasDocumentInstance.mockReturnValue(true);
            sync._applyInboundYjsMessages(
                [{ updates: [deltaCatchUpPacket] }],
                { updateBytes: 0, collaborationMessageCount: 0 }
            );
            expect(bridge.applyDocumentCatchUp).not.toHaveBeenCalled();
            expect(enqueueSpy).toHaveBeenCalledWith(['g1'], {
                immediate: true
            });
        } finally {
            sync.destroy();
            window.windowRole = prevWindowRole;
        }
    });

    test('PM-147: collaborationEnvelopeToLogItem strips replayOldValue and replayNewValue', () => {
        const heavyGraph = { shapes: [{ nodes: [{ x: 10, y: 20 }] }] };
        const envelope = {
            id: 'msg-pm147',
            sequence: 1,
            timestamp: 123456,
            windowId: 'win-1',
            windowRoleLabel: 'Main',
            historyItemId: 'h-1',
            historyAction: 'change',
            label: 'Edit A',
            summary: 'Edit A',
            source: 'local',
            editSource: 'mouse-drag-outline',
            undoScope: 'layer',
            undoSurfaceAffinity: 'canvas',
            metadata: {
                changedGlyphNames: ['A'],
                changedLayerIds: ['L1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'L1' }]
            },
            changes: [
                {
                    op: 'set',
                    path: 'glyphs.A.layers.L1.shapes',
                    oldValue: 'prev',
                    newValue: 'next',
                    replayOldValue: heavyGraph,
                    replayNewValue: heavyGraph,
                    workerReplayTargets: [{ glyphName: 'A', layerId: 'L1' }]
                }
            ]
        };

        for (const cloneChanges of [false, true]) {
            const item = collaborationEnvelopeToLogItem(envelope, {
                direction: 'local',
                cloneChanges
            });
            expect(item.changes).toHaveLength(1);
            expect(item.changes[0].path).toBe('glyphs.A.layers.L1.shapes');
            expect(item.changes[0].oldValue).toBe('prev');
            expect(item.changes[0].newValue).toBe('next');
            expect('replayOldValue' in item.changes[0]).toBe(false);
            expect('replayNewValue' in item.changes[0]).toBe(false);
            expect(item.changes[0].workerReplayTargets).toEqual([
                { glyphName: 'A', layerId: 'L1' }
            ]);
            if (cloneChanges) {
                expect(item.changes[0].workerReplayTargets).not.toBe(
                    envelope.changes[0].workerReplayTargets
                );
            }
        }
    });
});
