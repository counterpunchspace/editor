/**
 * Cycle 57 cloud/collab audit regression tests (CO-1).
 */
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Cycle 57 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowRole;
    });

    test('CO-1: ensureSparseHydration does not drop a request arriving in the microtask between hydrate completion and outer finally', async () => {
        const plugin = new CloudPlugin();
        const first = deferred();
        const calls = [];
        jest.spyOn(plugin, '_hydrateOverviewGlyphs').mockImplementation(
            (input) => {
                calls.push(input.glyphNames);
                if (calls.length === 1) {
                    return first.promise;
                }
                return Promise.resolve(input.glyphNames || []);
            }
        );

        const events = [];
        const onModelSync = () => events.push('fontModelSync');
        window.addEventListener('fontModelSync', onModelSync);
        try {
            const p1 = plugin.ensureSparseHydration({ glyphNames: ['A'] });
            let p2;
            // Attached after hydrate's `await this._hydrateOverviewGlyphs(...)`
            // reaction, so this microtask runs right after `while (queued.length)`
            // exits and before the outer `await hydrate` `finally` runs.
            const hook = first.promise.then(() => {
                p2 = plugin.ensureSparseHydration({ glyphNames: ['B'] });
            });

            first.resolve(['A']);
            const [res1] = await Promise.all([p1, hook]);
            const res2 = await p2;

            expect(res1).toEqual(['A']);
            expect(res2).toEqual(['B']);
            expect(calls).toEqual([['A'], ['B']]);
            expect(plugin.overviewHydrationState).toEqual({ kind: 'idle' });
            expect(events.length).toBeGreaterThanOrEqual(2);
        } finally {
            window.removeEventListener('fontModelSync', onModelSync);
        }
    });

    test('CO-1: ensureSparseHydration does not hand a stale rejection to a request arriving in the microtask after a failed hydrate', async () => {
        const plugin = new CloudPlugin();
        const first = deferred();
        const calls = [];
        jest.spyOn(plugin, '_hydrateOverviewGlyphs').mockImplementation(
            (input) => {
                calls.push(input.glyphNames);
                if (calls.length === 1) {
                    return first.promise;
                }
                return Promise.resolve(input.glyphNames || []);
            }
        );

        const p1 = plugin.ensureSparseHydration({ glyphNames: ['A'] });
        let p2;
        const hook = first.promise.catch(() => {
            p2 = plugin.ensureSparseHydration({ glyphNames: ['B'] });
        });

        first.reject(new Error('transient hydrate failure'));
        await expect(p1).rejects.toThrow('transient hydrate failure');
        await hook;
        const res2 = await p2;

        expect(res2).toEqual(['B']);
        expect(calls).toEqual([['A'], ['B']]);
        expect(plugin.overviewHydrationState).toEqual({ kind: 'idle' });
    });
});
