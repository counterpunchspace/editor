/**
 * Mega-Round 39 compile-pipeline audit fix regression tests (#1818.6, #1818.7):
 *  - #1818.6: `FontCompilation.lastStoredFontJson` and `fontc-worker.ts`
 *    `storeFontJson` dedup retain only a compact 64-bit dual-hash + length
 *    fingerprint (never the raw multi-MB babelfont JSON string), while
 *    preserving `get/set lastStoredFontJson` compatibility and
 *    `cachedBabelfontJsonChars: 0` in `getMemoryStats`.
 *  - #1818.7: `drawingInkBounds` in `compile-filter-host.ts` reuses a single
 *    `seen` Set across sibling component branches and cyclic graphs without
 *    dropping sibling branches or leaking `seen` entries.
 */

const fs = require('fs');
const path = require('path');

describe('Mega-Round 39 compile-pipeline audit fixes (#1818.6, #1818.7)', () => {
    describe('#1818.6: compact dual-hash fingerprint for storeFontJson dedup', () => {
        test('fingerprintFontJson distinguishes same-length payloads and stays compact', () => {
            jest.resetModules();
            const { fingerprintFontJson } = require('../js/font-compilation');

            const payloadA = '{"upm":1000,"glyphs":[{"name":"A"}]}';
            const payloadB = '{"upm":1000,"glyphs":[{"name":"B"}]}';
            expect(payloadA.length).toBe(payloadB.length);

            const fpA = fingerprintFontJson(payloadA);
            const fpB = fingerprintFontJson(payloadB);
            expect(fpA).toBe(fingerprintFontJson(payloadA));
            expect(fpA).not.toBe(fpB);
            expect(fpA.startsWith('fp:')).toBe(true);
            expect(fpA.length).toBeLessThan(40);
        });

        test('FontCompilation.lastStoredFontJson stores fingerprint, deduplicates identical payloads, and never skips differing same-length payloads', async () => {
            jest.resetModules();
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });

            const posted = [];
            fc.worker = {
                postMessage(msg) {
                    posted.push(msg);
                    queueMicrotask(() => {
                        fc.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                success: true
                            }
                        });
                    });
                }
            };
            fc.isInitialized = true;

            const payloadA = '{"upm":1000,"glyphs":[{"name":"A"}]}';
            const payloadB = '{"upm":1000,"glyphs":[{"name":"B"}]}';

            const res1 = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadA
            });
            expect(res1.skipped).toBeUndefined();
            expect(posted).toHaveLength(1);
            // Stores compact fingerprint, not raw JSON string.
            expect(fc._storeFontJsonInFlight).toBeNull();
            expect(fc._lastStoredFontFingerprint).not.toBe(payloadA);
            expect(fc._lastStoredFontFingerprint.startsWith('fp:')).toBe(true);

            // Identical payload skips posting to worker.
            const res2 = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadA
            });
            expect(res2.skipped).toBe('cached');
            expect(res2.cachedSize).toBe(payloadA.length);
            expect(posted).toHaveLength(1);

            // Same-length differing payload must NOT be skipped.
            const res3 = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadB
            });
            expect(res3.skipped).toBeUndefined();
            expect(posted).toHaveLength(2);

            // Resetting returns to idle and re-storing caches again.
            fc.resetStoreFontJsonState();
            expect(fc._lastStoredFontFingerprint).toBeNull();
            expect(fc._storeFontJsonInFlight).toBeNull();
            const res4 = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadB
            });
            expect(res4.skipped).toBeUndefined();
            expect(posted).toHaveLength(3);
            const res5 = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadB
            });
            expect(res5.skipped).toBe('cached');
            expect(posted).toHaveLength(3);
        });

        test('fontc-worker.ts uses cachedBabelfontJsonFingerprint and reports cachedBabelfontJsonChars: 0', () => {
            const workerSrc = fs.readFileSync(
                path.join(__dirname, '..', 'js', 'fontc-worker.ts'),
                'utf8'
            );
            expect(workerSrc).toContain('cachedBabelfontJsonFingerprint');
            expect(workerSrc).not.toMatch(/let cachedBabelfontJson\s*:/);
            expect(workerSrc).toContain('cachedBabelfontJsonChars: 0');
        });
    });

    describe('#1818.7: single-Set drawingInkBounds in compile-filter-host.ts', () => {
        test('drawingInkBounds mutates seen in try/finally and handles sibling components + cycles identically', async () => {
            const hostSrc = fs.readFileSync(
                path.join(__dirname, '..', 'js', 'compile-filter-host.ts'),
                'utf8'
            );
            expect(hostSrc).not.toContain('const next = new Set(seen)');
            expect(hostSrc).toContain('seen.delete(glyphName);');

            jest.resetModules();
            const capturedPayloads = [];
            window.pyodide = {
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filters_discover' ||
                        name === '_cp_compile_filters_run'
                },
                runPythonAsync: async (code) => {
                    if (code.includes('_cp_compile_filters_discover')) {
                        return JSON.stringify([
                            {
                                id: 'de.yanone.harakat',
                                name: 'Harakat',
                                description: '',
                                hasDrawing: false,
                                hasPropagated: false,
                                hasFont: true,
                                hasSetup: false,
                                hasTakedown: false,
                                hasGuide: false
                            }
                        ]);
                    }
                    const match = code.match(
                        /_cp_compile_filters_run\(([\s\S]+)\)$/
                    );
                    if (match) {
                        capturedPayloads.push(JSON.parse(JSON.parse(match[1])));
                    }
                    return JSON.stringify({ drawings: {}, features: '' });
                }
            };

            // Above-vowel glyph referencing the SAME base component twice
            // (sibling branches at different y offsets) plus a cyclic glyph.
            window.currentFontModel = {
                upm: 1000,
                stations: [{ id: 'm1', name: 'Regular' }],
                axes: [],
                features: {},
                format_specific: {
                    'com.counterpunch.compile-filters': [
                        { id: 'de.yanone.harakat', active: true }
                    ]
                },
                glyphs: [
                    {
                        name: 'dot',
                        exported: true,
                        codepoints: [],
                        drawings: [
                            {
                                id: 'd-dot',
                                station: {
                                    type: 'DefaultForMaster',
                                    master: 'm1'
                                },
                                anchors: [],
                                data: {
                                    shapes: [
                                        {
                                            nodes: [
                                                { x: 0, y: 10 },
                                                { x: 50, y: 60 }
                                            ]
                                        }
                                    ]
                                }
                            }
                        ]
                    },
                    {
                        name: 'fatha-ar',
                        exported: true,
                        codepoints: [0x064e],
                        drawings: [
                            {
                                id: 'd-fatha',
                                station: {
                                    type: 'DefaultForMaster',
                                    master: 'm1'
                                },
                                anchors: [{ name: '_top', x: 100, y: 600 }],
                                data: {
                                    shapes: [
                                        {
                                            reference: 'dot',
                                            transform: [1, 0, 0, 1, 0, 500]
                                        },
                                        {
                                            reference: 'dot',
                                            transform: [1, 0, 0, 1, 0, 700]
                                        },
                                        {
                                            reference: 'fatha-ar',
                                            transform: [1, 0, 0, 1, 0, 0]
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                ]
            };

            const {
                prepareCompileFilters,
                invalidateCompileFilterCache
            } = require('../js/compile-filter-host');
            invalidateCompileFilterCache();
            await prepareCompileFilters(['fatha-ar']);

            expect(capturedPayloads).toHaveLength(1);
            const fatha = capturedPayloads[0].font.glyphs.find(
                (g) => g.name === 'fatha-ar'
            );
            expect(fatha).toBeDefined();
            // First sibling dot: y in [510, 560]; second sibling dot: y in [710, 760].
            // Both siblings must be visited (seen.delete on unwind), cycle ignored.
            expect(fatha.layers[0].yMin).toBe(510);
            expect(fatha.layers[0].yMax).toBe(760);
        });
    });
});
