/**
 * @jest-environment jsdom
 */

const {
    loadDocumentSetWithProgress,
    shardIoOptionsFromSession,
    isTransferCancelled
} = require('../js/filesystem-plugins/cancellable-shard-transfer.ts');
const { TransferCancelledError } = require('../js/ui/transfer-progress.ts');

describe('cancellable shard transfer', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('passes abort signal and progress into the shard I/O', async () => {
        await loadDocumentSetWithProgress({
            total: 2,
            work: async (session) => {
                const options = shardIoOptionsFromSession(session);
                expect(options.signal).toBeInstanceOf(AbortSignal);
                options.onProgress({
                    completed: 1,
                    total: 2,
                    bytesCompleted: 10,
                    bytesTotal: 20,
                    shardId: 'font-core'
                });
                expect(session.completed).toBe(1);
            }
        });
    });

    test('cancel rejects the transfer as cancelled', async () => {
        const pending = loadDocumentSetWithProgress({
            work: (session) =>
                new Promise((_resolve, reject) => {
                    const { signal } = shardIoOptionsFromSession(session);
                    signal.addEventListener('abort', () => {
                        reject(signal.reason);
                    });
                })
        });
        await Promise.resolve();
        document.querySelector('[data-action="cancel"]').click();
        await expect(pending).rejects.toBeInstanceOf(TransferCancelledError);
        expect(isTransferCancelled(new TransferCancelledError())).toBe(true);
    });
});
