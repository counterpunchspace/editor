/**
 * Mega-Round 33 compile-pipeline & worker audit regression tests.
 */

const fs = require('fs');
const path = require('path');

describe('Mega-Round 33 compile-pipeline audit fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        delete window.fontManager;
        delete window.autoCompileManager;
        delete window.glyphCanvas;
    });

    test('M33.3: CompiledEditFunnel clears forceFullEditingCacheRefresh when retry aborts on font switch or unavailable auto-compile', async () => {
        jest.useFakeTimers();
        const funnel = require('../js/compiled-edit-funnel');
        funnel.reset();

        const fontA = {
            documentState: { changeVersion: 1 },
            compileRequestVersion: 1,
            requestRecompileWithoutDataChange() {
                this.compileRequestVersion += 1;
            }
        };
        const fontB = {
            documentState: { changeVersion: 1 },
            compileRequestVersion: 1,
            requestRecompileWithoutDataChange() {
                this.compileRequestVersion += 1;
            }
        };

        let forceTriggerCalls = 0;
        window.fontManager = {
            currentFont: fontA,
            editingFont: {},
            forceFullEditingCacheRefresh: false,
            clearEditingCompileContext: jest.fn()
        };
        window.autoCompileManager = {
            checkAndSchedule: jest.fn(),
            getStatus: () => ({
                isEnabled: true,
                isStartupBlocked: false,
                isCurrentRequestFailureLatched: false
            }),
            forceTrigger: jest.fn(async () => {
                forceTriggerCalls += 1;
                if (forceTriggerCalls === 2) {
                    // Simulate user switching to fontB while the timeout retry is running.
                    window.fontManager.currentFont = fontB;
                }
            })
        };

        const runPromise = funnel.processCommittedEdit(
            'change-bridge-local',
            null,
            { forceTrigger: true, waitForCompletion: true }
        );

        // Advance past the 4000ms initial wait timeout to trigger the retry branch.
        await jest.advanceTimersByTimeAsync(4100);
        await runPromise;

        expect(forceTriggerCalls).toBe(2);
        expect(window.fontManager.forceFullEditingCacheRefresh).toBe(false);
    });

    test('M33.4: fontc-worker sourceWasmOp guards SOURCE_WASM_OPS with own-property check', () => {
        const workerSrc = fs.readFileSync(
            path.join(__dirname, '../js/fontc-worker.ts'),
            'utf8'
        );
        expect(workerSrc).toMatch(
            /Object\.prototype\.hasOwnProperty\.call\(\s*SOURCE_WASM_OPS,\s*op\s*\)/
        );
    });
});
