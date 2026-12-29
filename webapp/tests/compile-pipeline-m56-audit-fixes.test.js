/**
 * Cycle 56 Compile Pipeline Audit Fixes (CM-2):
 * Verifies the collapsed plain-field lifecycles in `font-compilation.ts`,
 * `compiled-edit-funnel.ts`, `font-manager.ts`, `compile-filter-host.ts`,
 * and `auto-compile-manager.ts` retain full behavioral parity.
 */

const {
    FontCompilation,
    fingerprintFontJson
} = require('../js/font-compilation');
const compiledEditFunnel = require('../js/compiled-edit-funnel');

describe('Cycle 56 Compile Pipeline Audit Fixes (CM-2)', () => {
    test('FontCompilation plain fields preserve storeFontJson dedup, failure restore, and reset', async () => {
        const fc = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        fc.worker = {
            postMessage(msg) {
                posted.push(msg);
            }
        };

        const payloadA = JSON.stringify({ glyphs: ['A'] });
        const payloadB = JSON.stringify({ glyphs: ['B'] });
        const fpA = fingerprintFontJson(payloadA);

        expect(fc.isStoreFontJsonInFlight).toBe(false);
        expect(fc._lastStoredFontFingerprint).toBeNull();

        const reqA = fc.sendMessage({
            type: 'storeFontJson',
            babelfontJson: payloadA
        });
        expect(fc.isStoreFontJsonInFlight).toBe(true);
        fc.handleWorkerMessage({
            data: { id: posted[0].id, type: 'storeFontJson', success: true }
        });
        await reqA;

        expect(fc.isStoreFontJsonInFlight).toBe(false);
        expect(fc._lastStoredFontFingerprint).toBe(fpA);

        // Failed subsequent store must preserve prior _lastStoredFontFingerprint.
        const reqB = fc.sendMessage({
            type: 'storeFontJson',
            babelfontJson: payloadB
        });
        expect(fc.isStoreFontJsonInFlight).toBe(true);
        fc.handleWorkerMessage({
            data: { id: posted[1].id, type: 'storeFontJson', error: 'bad json' }
        });
        await expect(reqB).rejects.toThrow('bad json');
        expect(fc.isStoreFontJsonInFlight).toBe(false);
        expect(fc._lastStoredFontFingerprint).toBe(fpA);

        fc.resetStoreFontJsonState();
        expect(fc._lastStoredFontFingerprint).toBeNull();
        expect(fc._storeFontJsonInFlight).toBeNull();
    });

    test('CompiledEditFunnel plain timer fields arm, cancel, and reset cleanly', async () => {
        jest.useFakeTimers();
        const prevFm = window.fontManager;
        const prevAcm = window.autoCompileManager;
        try {
            compiledEditFunnel.reset();
            const font = {
                documentState: { changeVersion: 1 },
                compileRequestVersion: 1,
                requestRecompileWithoutDataChange: jest.fn(() => {
                    font.compileRequestVersion += 1;
                })
            };
            window.fontManager = {
                currentFont: font,
                editingFont: {},
                lastCompilationMode: 'kerning-only',
                clearEditingCompileContext: jest.fn()
            };
            window.autoCompileManager = { checkAndSchedule: jest.fn() };

            expect(compiledEditFunnel.isDeferredFullCompileArmed()).toBe(false);
            await compiledEditFunnel.processCommittedEdit(
                'keyboard-kerning',
                'kerning-value'
            );
            expect(compiledEditFunnel.isDeferredFullCompileArmed()).toBe(true);

            compiledEditFunnel.cancelDeferredFullCompile();
            expect(compiledEditFunnel.isDeferredFullCompileArmed()).toBe(false);
        } finally {
            compiledEditFunnel.reset();
            window.fontManager = prevFm;
            window.autoCompileManager = prevAcm;
            jest.useRealTimers();
        }
    });

    test('autoCompileManager drops dead scheduleCompilation alias', () => {
        jest.isolateModules(() => {
            require('../js/auto-compile-manager');
            expect(typeof window.autoCompileManager.checkAndSchedule).toBe(
                'function'
            );
            expect(
                window.autoCompileManager.scheduleCompilation
            ).toBeUndefined();
        });
    });
});
