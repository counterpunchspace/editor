/**
 * Mega-Round 44 compile-pipeline & worker audit regression tests.
 *
 * Covers:
 *  - CM-2: Explicit StoreFontJsonState discriminated union prevents overlapping
 *    storeFontJson requests from clobbering each other's in-flight state or
 *    lastStoredFontJson fingerprint, and bumps replaceEpoch on poisoned recovery.
 *  - CM-3: commitTransientAnchor invalidates compile-filter cache inside the
 *    transaction and avoids a duplicate full compile when patchSyncEngine exists.
 *  - CM-5: openFontSparse delegates cleanly to handleOpenFontMessage.
 */

const fs = require('fs');
const path = require('path');

describe('Mega-Round 44 compile-pipeline audit fixes', () => {
    describe('CM-2: FontCompilation StoreFontJsonState explicit state machine', () => {
        test('overlapping storeFontJson requests do not clobber newer storing state or lastStoredFontJson', async () => {
            const {
                FontCompilation,
                fingerprintFontJson
            } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage(msg) {
                    posted.push(msg);
                }
            };

            const payloadA = JSON.stringify({ font: 'A', glyphs: [1] });
            const payloadB = JSON.stringify({ font: 'B', glyphs: [2] });
            const fpB = fingerprintFontJson(payloadB);

            const reqA = fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadA
            });
            expect(fc.storeFontJsonState.kind).toBe('storing');
            const reqAId = posted[0].id;

            const reqB = fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadB
            });
            expect(fc.storeFontJsonState.kind).toBe('storing');
            expect(fc.storeFontJsonState.fingerprint).toBe(fpB);
            const pendingBPromise =
                fc.storeFontJsonState.kind === 'storing'
                    ? fc.storeFontJsonState.promise
                    : null;
            expect(pendingBPromise).not.toBeNull();
            const reqBId = posted[1].id;

            // Resolving older request A must NOT clear B's in-flight state or
            // overwrite lastStoredFontJson with stale payload A.
            fc.handleWorkerMessage({
                data: { id: reqAId, type: 'storeFontJson', success: true }
            });
            await reqA;
            expect(fc.storeFontJsonState.kind).toBe('storing');
            expect(
                fc.storeFontJsonState.kind === 'storing'
                    ? fc.storeFontJsonState.promise
                    : null
            ).toBe(pendingBPromise);
            expect(
                fc.storeFontJsonState.kind === 'storing'
                    ? fc.storeFontJsonState.fingerprint
                    : null
            ).toBe(fpB);
            expect(fc.storeFontJsonState.lastStoredFingerprint).toBeNull();

            // Joining B while still in flight reuses the in-flight request without posting again.
            const joinedB = fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadB
            });
            expect(posted).toHaveLength(2);

            // Resolving B transitions cleanly to 'stored' with fpB and resolves both callers.
            fc.handleWorkerMessage({
                data: { id: reqBId, type: 'storeFontJson', success: true }
            });
            const [resB, resJoinedB] = await Promise.all([reqB, joinedB]);
            expect(resJoinedB).toEqual(resB);
            expect(fc.storeFontJsonState).toEqual({
                kind: 'stored',
                fingerprint: fpB
            });
            expect(
                fc.storeFontJsonState.kind === 'storing'
                    ? fc.storeFontJsonState.promise
                    : null
            ).toBeNull();
            expect(
                fc.storeFontJsonState.kind === 'storing'
                    ? fc.storeFontJsonState.fingerprint
                    : null
            ).toBeNull();

            // Subsequent identical payload B is deduplicated without posting.
            const deduped = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadB
            });
            expect(deduped.skipped).toBe('cached');
            expect(posted).toHaveLength(2);
        });

        test('failed storeFontJson restores prior stored fingerprint without clobbering newer requests', async () => {
            const {
                FontCompilation,
                fingerprintFontJson
            } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage(msg) {
                    posted.push(msg);
                }
            };

            const payloadInitial = JSON.stringify({ font: 'initial' });
            const fpInitial = fingerprintFontJson(payloadInitial);
            fc._storeFontJsonState = {
                kind: 'stored',
                fingerprint: fpInitial
            };

            const payloadFail = JSON.stringify({ font: 'fail' });
            const reqFail = fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: payloadFail
            });
            fc.handleWorkerMessage({
                data: {
                    id: posted[0].id,
                    type: 'storeFontJson',
                    error: 'parse failed'
                }
            });
            await expect(reqFail).rejects.toThrow(/parse failed/);
            expect(fc.storeFontJsonState).toEqual({
                kind: 'stored',
                fingerprint: fpInitial
            });
        });

        test('storeFontJson recovers from poisoned state even while a prior mutation is still in flight', async () => {
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            fc.worker = {
                postMessage(msg) {
                    posted.push(msg);
                }
            };

            // Seed worker first, then start two applyYjsUpdate calls; fail the
            // first so state is poisoned with inFlight === 1.
            const seedP = fc.sendMessage({
                type: 'seedYdoc',
                state: new Uint8Array([1, 2, 3])
            });
            fc.handleWorkerMessage({
                data: { id: posted[0].id, type: 'seedYdoc', success: true }
            });
            await seedP;

            const upd1 = fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([1, 2, 3])
            });
            const upd2 = fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([4, 5, 6])
            });

            // Fail upd1 while upd2 is still in flight -> poisoned with inFlight: 1.
            fc.handleWorkerMessage({
                data: {
                    id: posted[1].id,
                    type: 'applyYjsUpdate',
                    error: 'boom'
                }
            });
            await expect(upd1).rejects.toThrow(/boom/);
            expect(fc.workerDocCacheState.kind).toBe('poisoned');
            expect(fc.workerDocCacheState.inFlight).toBe(1);
            const poisonedReplaceEpoch = fc.workerDocCacheState.replaceEpoch;

            // Recovery via storeFontJson must bump replaceEpoch and exit poisoned.
            const recoverP = fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: JSON.stringify({ recovered: true })
            });
            expect(fc.workerDocCacheState.kind).toBe('mutating');
            expect(fc.workerDocCacheState.replaceEpoch).toBe(
                poisonedReplaceEpoch + 1
            );

            // Late failure of stale upd2 must be fenced by replaceEpoch.
            fc.handleWorkerMessage({
                data: {
                    id: posted[2].id,
                    type: 'applyYjsUpdate',
                    error: 'stale failure'
                }
            });
            await expect(upd2).rejects.toThrow(/stale failure/);
            expect(fc.workerDocCacheState.kind).toBe('mutating');

            // Recovery completes -> ready!
            fc.handleWorkerMessage({
                data: {
                    id: posted[3].id,
                    type: 'storeFontJson',
                    success: true
                }
            });
            await recoverP;
            expect(fc.workerDocCacheState.kind).toBe('ready');
            expect(fc.hasWorkerCacheDocument()).toBe(true);
        });
    });

    describe('CM-3: commitTransientAnchor avoids duplicate full compile', () => {
        const saved = {};

        beforeEach(() => {
            saved.pyodide = window.pyodide;
            saved.patchSyncEngine = window.patchSyncEngine;
            saved.fontManager = window.fontManager;
            saved.currentFontModel = window.currentFontModel;
        });

        afterEach(() => {
            window.pyodide = saved.pyodide;
            window.patchSyncEngine = saved.patchSyncEngine;
            window.fontManager = saved.fontManager;
            window.currentFontModel = saved.currentFontModel;
        });

        test('invalidates compile-filter cache inside transaction and does not invoke recompileEditingFont directly when bridge is present', async () => {
            const {
                commitTransientAnchor,
                getCompileFilterCacheState
            } = require('../js/compile-filter-host');

            const events = [];
            window.pyodide = {
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filter_transient_anchor'
                },
                runPythonAsync: jest.fn(async () =>
                    JSON.stringify({ ok: true, y: 620 })
                )
            };
            window.currentFontModel = {
                format_specific: {},
                glyphs: []
            };
            const epochBefore = getCompileFilterCacheState().epoch;
            window.patchSyncEngine = {
                beginTransaction: jest.fn(() => events.push('begin')),
                endTransaction: jest.fn(() => {
                    events.push(
                        `end:epoch=${getCompileFilterCacheState().epoch}`
                    );
                })
            };
            const recompileEditingFont = jest.fn(async () => false);
            window.fontManager = {
                currentFont: {
                    needsRecompile: false,
                    requestRecompileWithoutDataChange: jest.fn()
                },
                recompileEditingFont
            };

            const ok = await commitTransientAnchor({
                pluginId: 'de.yanone.harakat',
                name: 'top',
                glyphName: 'beh',
                drawingId: 'm0',
                stationId: 'm0',
                x: 200,
                y: 620,
                defaultX: 200
            });

            expect(ok).toBe(true);
            expect(events).toEqual(['begin', `end:epoch=${epochBefore + 1}`]);
            expect(recompileEditingFont).not.toHaveBeenCalled();
        });

        test('falls back to recompileEditingFont when bridge is absent and decision succeeded', async () => {
            const {
                commitTransientAnchor
            } = require('../js/compile-filter-host');

            window.pyodide = {
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filter_transient_anchor'
                },
                runPythonAsync: jest.fn(async () =>
                    JSON.stringify({ ok: true, y: 640 })
                )
            };
            window.currentFontModel = { format_specific: {}, glyphs: [] };
            window.patchSyncEngine = undefined;
            const requestRecompileWithoutDataChange = jest.fn();
            window.fontManager = {
                currentFont: {
                    needsRecompile: false,
                    compileRequestVersion: 1,
                    requestRecompileWithoutDataChange
                }
            };

            const ok = await commitTransientAnchor({
                pluginId: 'de.yanone.harakat',
                name: 'top',
                glyphName: 'beh',
                drawingId: 'm0',
                stationId: 'm0',
                x: 200,
                y: 640,
                defaultX: 200
            });

            expect(ok).toBe(true);
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledWith({
                compileContext: {
                    changeSource: 'compile-filter',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            });
        });
    });

    describe('CM-5: openFontSparse deduplication', () => {
        test('fontc-worker.ts delegates both openFont and openFontSparse to handleOpenFontMessage', () => {
            const workerSrc = fs.readFileSync(
                path.join(__dirname, '../js/fontc-worker.ts'),
                'utf8'
            );
            const calls = workerSrc.match(/handleOpenFontMessage\(/g) || [];
            // 1 definition + 2 call sites (openFont, openFontSparse)
            expect(calls.length).toBe(3);
        });
    });
});
