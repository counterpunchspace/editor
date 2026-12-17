const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    estimateValueApproxBytes
} = require('../js/patch-sync-engine');

describe('Cycle 19 Wave 1 Collab & Memory fixes', () => {
    test('CT-77: CloudLiveSession._restoreWriteAccess forwards fromViewerRole to adapters', () => {
        const restoreWriteAccess = jest.fn();
        const session = new CloudLiveSession({
            assetId: 'asset-ct77',
            websiteBaseUrl: 'https://counterpunch.space',
            bridge: {
                listLiveGlyphDocumentIds: () => [],
                onLocalUpdate: () => () => {}
            }
        });
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter: { restoreWriteAccess }
        });

        session._restoreWriteAccess({ pumpHttp: false, fromViewerRole: true });
        expect(restoreWriteAccess).toHaveBeenCalledWith({
            fromViewerRole: true
        });

        restoreWriteAccess.mockClear();
        session._restoreWriteAccess({ pumpHttp: false });
        expect(restoreWriteAccess).toHaveBeenCalledWith(undefined);
    });

    test('PM-140: estimateValueApproxBytes measures large strings even when node budget is exhausted', () => {
        const hugePayload = 'x'.repeat(20_000);
        const bytes = estimateValueApproxBytes(
            { format_specific: hugePayload },
            0,
            { nodes: 0 }
        );
        expect(bytes).toBeGreaterThanOrEqual(40_000);
    });
});
