const { PatchSyncEngine } = require('../js/patch-sync-engine');

function makeTwoDrawingFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'SiblingSync' },
        axes: [
            {
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            { id: 'M1', name: { dflt: 'Regular' }, location: { wght: 400 } },
            { id: 'M2', name: { dflt: 'Bold' }, location: { wght: 700 } }
        ],
        glyphs: [
            {
                name: 'p',
                id: 'id-p',
                production_name: null,
                category: 'Base',
                codepoints: [],
                exported: true,
                layers: [
                    {
                        id: 'M2',
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        width: 400,
                        shapes: [
                            {
                                nodes: [
                                    {
                                        x: 10,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        x: 110,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    }
                                ],
                                closed: true
                            }
                        ],
                        anchors: []
                    },
                    {
                        id: 'var-1',
                        master: { type: 'AssociatedWithMaster', master: 'M2' },
                        width: 560,
                        shapes: [
                            {
                                nodes: [
                                    {
                                        x: -118,
                                        y: -120,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        x: 112,
                                        y: -120,
                                        nodetype: 'Line',
                                        smooth: false
                                    }
                                ],
                                closed: true
                            }
                        ],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('PatchSyncEngine _syncRemoteJsonFromYDoc sibling/variation drawing sync (CT-285)', () => {
    test('patches entry path drawing even when workerReplayTargets only names another drawing', () => {
        const senderFont = makeTwoDrawingFont();
        const receiverFont = JSON.parse(JSON.stringify(senderFont));
        const sender = new PatchSyncEngine('sender-ct285');
        const receiver = new PatchSyncEngine('receiver-ct285');
        sender.initFromJson(senderFont);
        receiver.setFontJson(receiverFont);
        receiver.applyDocumentSetState(sender.encodeDocumentSet());

        const glyphDocId = sender.glyphDocumentIdForName('p');
        expect(glyphDocId).toBeTruthy();

        const packets = [];
        sender.onLocalUpdate((update, message, entries, documentId) => {
            packets.push({ update, message, entries, documentId });
        });

        sender.beginTransaction('Arrow key', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: 'outline'
        });
        sender.recordChange(
            ['glyphs', 'p', 'layers', 'var-1', 'shapes', 0, 'nodes', 0],
            'x',
            -118,
            -128
        );
        sender.endTransaction();

        const glyphPacket = packets.find((p) => p.documentId === glyphDocId);
        expect(glyphPacket).toBeTruthy();

        const entriesWithM2Target = glyphPacket.entries.map((e) => ({
            ...e,
            workerReplayTargets: [{ glyphName: 'p', layerId: 'M2' }]
        }));

        receiver.applyRemoteUpdate(
            glyphPacket.update,
            entriesWithM2Target,
            glyphPacket.message
                ? [
                      {
                          ...glyphPacket.message,
                          metadata: {
                              ...glyphPacket.message.metadata,
                              workerReplayTargets: [
                                  { glyphName: 'p', layerId: 'M2' }
                              ]
                          }
                      }
                  ]
                : undefined,
            glyphDocId,
            { fromCollaborator: true }
        );

        const pGlyph = receiver.getDocView().glyphs.find((g) => g.name === 'p');
        const varDrawing = pGlyph.layers.find((l) => l.id === 'var-1');
        expect(varDrawing.shapes[0].nodes[0].x).toBe(-128);

        const drift = receiver.describeStoredDrawingDrift(
            'p',
            'var-1',
            varDrawing
        );
        expect(drift.difference).toBeNull();
    });
});
