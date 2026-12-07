/**
 * @jest-environment jsdom
 *
 * Cycle 86 AP-2 (P2):
 *  - DocumentRootAdapter.attach() / detach() must reset NativeAdapter's
 *    in-flight permission check and timeout cooldown so a newly attached
 *    document is never served a stale `'prompt'` or old document's promise.
 *  - NativeAdapter.checkPermission() must only write permissionQueryTimedOutAt
 *    when `this.directoryHandle === handle`, so a late timeout from a
 *    superseded handle cannot poison the new handle for 30 seconds.
 */

jest.mock('idb-keyval', () => ({
    get: jest.fn(async () => undefined),
    set: jest.fn(async () => undefined),
    del: jest.fn(async () => undefined)
}));

function makeDoc(name, queryPermission) {
    const parent = {
        kind: 'directory',
        name: `${name}-dir`,
        queryPermission,
        requestPermission: jest.fn(async () => 'granted')
    };
    const handle = {
        kind: 'directory',
        name,
        queryPermission,
        requestPermission: jest.fn(async () => 'granted')
    };
    return {
        id: name,
        name,
        format: 'ufo',
        handle,
        parent,
        addedAt: Date.now()
    };
}

describe('Cycle 86 AP-2: DocumentRootAdapter & NativeAdapter permission state across handle switches', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('attach() clears prior document timeout cooldown so the new document is queried immediately', async () => {
        const {
            DocumentRootAdapter
        } = require('../js/font-windows/document-root-adapter');

        const adapter = new DocumentRootAdapter();
        const hangingQuery = jest.fn(() => new Promise(() => {}));
        const grantedQuery = jest.fn(async () => 'granted');

        adapter.attach(makeDoc('DocA.ufo', hangingQuery));
        const firstCheck = adapter.checkPermission();
        jest.advanceTimersByTime(2000);
        await expect(firstCheck).resolves.toBe('prompt');
        expect(adapter.isPermissionQueryTimedOut()).toBe(true);

        adapter.attach(makeDoc('DocB.ufo', grantedQuery));
        expect(adapter.isPermissionQueryTimedOut()).toBe(false);
        await expect(adapter.checkPermission()).resolves.toBe('granted');
        expect(grantedQuery).toHaveBeenCalledTimes(1);
    });

    test('attach() clears an in-flight checkPermission() promise and late timeout from old handle does not poison new handle', async () => {
        const {
            DocumentRootAdapter
        } = require('../js/font-windows/document-root-adapter');

        const adapter = new DocumentRootAdapter();
        const hangingQuery = jest.fn(() => new Promise(() => {}));
        const grantedQuery = jest.fn(async () => 'granted');

        adapter.attach(makeDoc('DocA.ufo', hangingQuery));
        const staleCheck = adapter.checkPermission();

        // Switch to DocB while DocA's queryPermission is still pending.
        adapter.attach(makeDoc('DocB.ufo', grantedQuery));
        await expect(adapter.checkPermission()).resolves.toBe('granted');
        expect(grantedQuery).toHaveBeenCalledTimes(1);

        // Now let DocA's 2s timeout fire.
        jest.advanceTimersByTime(2000);
        await expect(staleCheck).resolves.toBe('prompt');

        // DocB must NOT be poisoned with DocA's 30s timeout cooldown.
        expect(adapter.isPermissionQueryTimedOut()).toBe(false);
        await expect(adapter.checkPermission()).resolves.toBe('granted');
        expect(grantedQuery).toHaveBeenCalledTimes(2);
    });

    test('detach() clears timeout cooldown state', async () => {
        const {
            DocumentRootAdapter
        } = require('../js/font-windows/document-root-adapter');

        const adapter = new DocumentRootAdapter();
        const hangingQuery = jest.fn(() => new Promise(() => {}));

        adapter.attach(makeDoc('DocA.ufo', hangingQuery));
        const check = adapter.checkPermission();
        jest.advanceTimersByTime(2000);
        await expect(check).resolves.toBe('prompt');
        expect(adapter.isPermissionQueryTimedOut()).toBe(true);

        adapter.detach();
        expect(adapter.isPermissionQueryTimedOut()).toBe(false);
    });
});
