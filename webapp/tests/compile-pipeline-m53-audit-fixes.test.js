/**
 * Cycle 53 compile-pipeline audit tests:
 *  - CM-2: WorkerMemoryStatsState explicit state machine in memory-breakdown.ts
 *  - CM-5: O(V+E) BFS closure in glyphNamesClosedBySubstitutions (compile-filter-host.ts)
 */

const {
    getWorkerMemoryStatsState,
    refreshWorkerMemoryDomains,
    resetWorkerMemoryStatsState
} = require('../js/memory-breakdown');
const {
    glyphNamesClosedBySubstitutions
} = require('../js/compile-filter-host');

describe('Cycle 53 compile-pipeline fixes (CM-2, CM-5)', () => {
    describe('CM-2: WorkerMemoryStatsState transitions', () => {
        const originalFontCompilation = window.fontCompilation;

        beforeEach(() => {
            resetWorkerMemoryStatsState();
        });

        afterEach(() => {
            window.fontCompilation = originalFontCompilation;
            resetWorkerMemoryStatsState();
        });

        test('transitions unavailable -> loading -> ready and deduplicates concurrent refreshes', async () => {
            expect(getWorkerMemoryStatsState().kind).toBe('unavailable');

            let resolveStats;
            const getWorkerMemoryStats = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveStats = resolve;
                    })
            );
            window.fontCompilation = { getWorkerMemoryStats };

            const p1 = refreshWorkerMemoryDomains();
            const p2 = refreshWorkerMemoryDomains();
            expect(getWorkerMemoryStats).toHaveBeenCalledTimes(1);
            expect(getWorkerMemoryStatsState().kind).toBe('loading');

            resolveStats({
                workerUsedBytes: 1024,
                cachedBabelfontJsonChars: 0,
                rust: { linearMemoryBytes: 4096, items: [] }
            });
            const [domains1, domains2] = await Promise.all([p1, p2]);
            expect(domains1).toBe(domains2);
            expect(domains1).toHaveLength(2);
            expect(getWorkerMemoryStatsState().kind).toBe('ready');
        });

        test('transitions loading -> error when worker stats throw', async () => {
            window.fontCompilation = {
                getWorkerMemoryStats: jest
                    .fn()
                    .mockRejectedValue(new Error('worker boom'))
            };
            const warnSpy = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});

            const domains = await refreshWorkerMemoryDomains();
            expect(domains[0].error).toContain('worker boom');
            expect(getWorkerMemoryStatsState().kind).toBe('error');
            warnSpy.mockRestore();
        });
    });

    describe('CM-5: glyphNamesClosedBySubstitutions BFS closure', () => {
        test('computes transitive closure across multi-output rules and cycles', () => {
            const features = {
                features: [
                    [
                        'ccmp',
                        {
                            code: [
                                '# comment',
                                'sub a by b c;',
                                'sub b by d;',
                                'sub d by a;',
                                'sub c by e missingGlyph;'
                            ].join('\n')
                        }
                    ],
                    [
                        'liga',
                        {
                            code: 'sub a by ignoredLiga;'
                        }
                    ]
                ]
            };
            const known = new Set(['a', 'b', 'c', 'd', 'e', 'ignoredLiga']);
            const closed = glyphNamesClosedBySubstitutions(
                features,
                new Set(['a']),
                known
            );
            expect(Array.from(closed).sort()).toEqual([
                'a',
                'b',
                'c',
                'd',
                'e'
            ]);
        });
    });
});
