/**
 * Regression tests for CT-342b (`runBridgeTransaction`):
 * When `fn` throws partway through a transaction, `runBridgeTransaction` must
 * call `abortTransaction({ restoreModel: true })` so `_fontJson` is restored
 * from committed Y.Doc state instead of retaining uncommitted mutations.
 */

const { runBridgeTransaction } = require('../js/bridge-transaction');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

function makeFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'BridgeTxTest' },
        axes: [],
        masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
        glyphs: [
            {
                name: 'A',
                production_name: null,
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('runBridgeTransaction', () => {
    test('calls beginTransaction and endTransaction on success', () => {
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        const target = { kind: 'glyph', glyphName: 'A' };
        const metadata = { origin: 'panel' };

        const result = runBridgeTransaction(
            bridge,
            'Edit width',
            target,
            metadata,
            () => 42
        );

        expect(result).toBe(42);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.beginTransaction).toHaveBeenCalledWith(
            'Edit width',
            target,
            metadata
        );
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
    });

    test('calls abortTransaction({ restoreModel: true }) and rethrows when fn throws', () => {
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        const boom = new Error('SparseGlyphEditBlockedError');

        expect(() =>
            runBridgeTransaction(bridge, 'Edit width', null, undefined, () => {
                throw boom;
            })
        ).toThrow(boom);

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('runs fn directly when bridge is null or undefined', () => {
        expect(
            runBridgeTransaction(null, 'No bridge', null, undefined, () => 'ok')
        ).toBe('ok');
        expect(
            runBridgeTransaction(
                undefined,
                'No bridge',
                null,
                undefined,
                () => 'ok2'
            )
        ).toBe('ok2');
    });

    test('restores _fontJson from committed Y.Doc state on throw with PatchSyncEngine', () => {
        const engine = new PatchSyncEngine('ct-342b-bridge-tx');
        engine.initFromJson(makeFont());

        const liveJson = engine.getDocView();
        expect(liveJson.glyphs[0].layers[0].width).toBe(500);

        expect(() =>
            runBridgeTransaction(
                engine,
                'Drawing property panel edit',
                null,
                {
                    compileChangeSource: 'drawing-property-panel',
                    compileEditType: null
                },
                () => {
                    liveJson.glyphs[0].layers[0].width = 777;
                    throw new Error('simulated mid-transaction failure');
                }
            )
        ).toThrow('simulated mid-transaction failure');

        expect(engine.getDocView().glyphs[0].layers[0].width).toBe(500);
        expect(engine.canUndo()).toBe(false);
    });
});
