/**
 * @jest-environment jsdom
 */

const {
    TransferCancelledError,
    TRANSFER_PROGRESS_Z_INDEX,
    isTransferCancelled,
    runWithTransferProgress
} = require('../js/ui/transfer-progress.ts');

describe('transfer progress dialog', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('shows a message and determinate progress, then closes', async () => {
        const result = await runWithTransferProgress({
            kind: 'load',
            message: 'Loading font…',
            total: 4,
            work: async (session) => {
                const overlay = document.querySelector(
                    '.transfer-progress-overlay'
                );
                expect(overlay).toBeTruthy();
                expect(overlay.style.zIndex).toBe(
                    String(TRANSFER_PROGRESS_Z_INDEX)
                );
                expect(Number(overlay.style.zIndex)).toBeGreaterThan(11000);
                session.update({ completed: 2 });
                const bar = document.querySelector('.transfer-progress-bar');
                expect(bar.value).toBe(2);
                expect(bar.max).toBe(4);
                expect(
                    document.querySelector('.transfer-progress-message')
                        .textContent
                ).toContain('2 of 4');
                return 'ok';
            }
        });
        expect(result).toBe('ok');
        expect(document.querySelector('.transfer-progress-overlay')).toBeNull();
    });

    test('cancel button aborts work and rejects as cancelled', async () => {
        const started = runWithTransferProgress({
            kind: 'seed',
            message: 'Uploading font to cloud…',
            total: 10,
            work: (session) =>
                new Promise((resolve, reject) => {
                    session.signal.addEventListener('abort', () => {
                        reject(session.signal.reason);
                    });
                })
        });
        await Promise.resolve();
        const cancel = document.querySelector('[data-action="cancel"]');
        expect(cancel).toBeTruthy();
        cancel.click();
        await expect(started).rejects.toBeInstanceOf(TransferCancelledError);
        expect(isTransferCancelled(new TransferCancelledError())).toBe(true);
        expect(document.querySelector('.transfer-progress-overlay')).toBeNull();
    });

    test('CT-48: Cancel after commit does nothing, and the outcome is what happened', async () => {
        const result = await runWithTransferProgress({
            kind: 'seed',
            message: 'Finalizing…',
            work: async (session) => {
                session.commit();
                const cancel = document.querySelector('[data-action="cancel"]');
                expect(cancel.disabled).toBe(true);
                cancel.disabled = false;
                cancel.click();
                document.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'Escape',
                        bubbles: true
                    })
                );
                expect(session.signal.aborted).toBe(false);
                return 'saved';
            }
        });
        expect(result).toBe('saved');
    });

    test('CT-48: Cancel before commit stops the work at commit', async () => {
        const afterCommit = jest.fn();
        const pending = runWithTransferProgress({
            kind: 'seed',
            message: 'Finalizing…',
            work: async (session) => {
                document.querySelector('[data-action="cancel"]').click();
                session.commit();
                afterCommit();
            }
        });
        await expect(pending).rejects.toBeInstanceOf(TransferCancelledError);
        expect(afterCommit).not.toHaveBeenCalled();
    });

    test('CT-48: a failure after commit is reported as that failure', async () => {
        const pending = runWithTransferProgress({
            kind: 'load',
            message: 'Connecting…',
            work: async (session) => {
                session.commit();
                throw new Error('cloud sync timed out');
            }
        });
        await expect(pending).rejects.toThrow('cloud sync timed out');
    });
});
