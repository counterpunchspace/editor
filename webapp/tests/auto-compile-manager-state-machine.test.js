describe('auto-compile-manager explicit state machine', () => {
    let originalConsoleError;

    beforeEach(() => {
        jest.resetModules();
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
        originalConsoleError = console.error;
        console.error = jest.fn();
        delete window.autoCompileManager;
    });

    afterEach(() => {
        jest.useRealTimers();
        console.error = originalConsoleError;
        delete window.autoCompileManager;
        jest.dontMock('../js/font-manager');
    });

    function loadManager(fontManagerMock) {
        jest.doMock('../js/font-manager', () => ({
            __esModule: true,
            default: fontManagerMock
        }));
        return require('../js/auto-compile-manager');
    }

    async function flushMicrotasks(ticks = 6) {
        for (let i = 0; i < ticks; i++) {
            await Promise.resolve();
        }
    }

    test('transitions through idle → scheduled → compiling → idle on normal lifecycle', async () => {
        const currentFont = {
            needsRecompile: false,
            compileRequestVersion: 1
        };
        let resolveCompile;
        const recompileEditingFont = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveCompile = resolve;
                })
        );
        const { getCompileRunnerState } = loadManager({
            currentFont,
            recompileEditingFont
        });

        // Module boot schedules an initial deferred timer check.
        const bootState = getCompileRunnerState();
        expect(bootState.kind).toBe('scheduled');
        expect(bootState.viaMicrotask).toBe(false);
        expect(bootState.timerId).not.toBeNull();
        expect(Object.isFrozen(bootState)).toBe(true);

        // Flush initial check with clean font -> idle.
        jest.runOnlyPendingTimers();
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        expect(window.autoCompileManager.getStatus()).toMatchObject({
            isEnabled: true,
            isCompiling: false,
            loopRunning: false,
            isStartupBlocked: false,
            isCurrentRequestFailureLatched: false
        });

        // Schedule edit via microtask -> scheduled (viaMicrotask: true, timerId: null).
        currentFont.needsRecompile = true;
        window.autoCompileManager.checkAndSchedule();
        expect(getCompileRunnerState()).toEqual({
            kind: 'scheduled',
            timerId: null,
            viaMicrotask: true
        });
        expect(window.autoCompileManager.getStatus().loopRunning).toBe(true);

        // Microtask fires -> compiling (rerunRequested: false).
        await Promise.resolve();
        expect(recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(getCompileRunnerState()).toEqual({
            kind: 'compiling',
            rerunRequested: false
        });
        expect(window.autoCompileManager.getStatus()).toMatchObject({
            isCompiling: true,
            loopRunning: false
        });

        // Finish compile -> idle.
        currentFont.needsRecompile = false;
        resolveCompile(false);
        await flushMicrotasks();
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        expect(window.autoCompileManager.getStatus().isCompiling).toBe(false);
    });

    test('trigger arriving while compiling sets rerunRequested: true and runs exactly one follow-up compile', async () => {
        const currentFont = {
            needsRecompile: false,
            compileRequestVersion: 1
        };
        let resolveFirst;
        let resolveSecond;
        const recompileEditingFont = jest
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveFirst = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveSecond = resolve;
                    })
            );
        const { getCompileRunnerState } = loadManager({
            currentFont,
            recompileEditingFont
        });

        // Move to idle first.
        jest.runOnlyPendingTimers();
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });

        // Kick off first compile.
        currentFont.needsRecompile = true;
        window.autoCompileManager.checkAndSchedule();
        await Promise.resolve();
        expect(recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(getCompileRunnerState()).toEqual({
            kind: 'compiling',
            rerunRequested: false
        });

        // Multiple triggers arrive mid-flight while compiling.
        currentFont.compileRequestVersion = 2;
        currentFont.needsRecompile = true;
        window.autoCompileManager.checkAndSchedule();
        window.autoCompileManager.checkAndSchedule();
        expect(getCompileRunnerState()).toEqual({
            kind: 'compiling',
            rerunRequested: true
        });

        // First compile completes returning false -> schedules follow-up microtask compile.
        resolveFirst(false);
        await flushMicrotasks();
        expect(recompileEditingFont).toHaveBeenCalledTimes(2);
        expect(getCompileRunnerState()).toEqual({
            kind: 'compiling',
            rerunRequested: false
        });

        // Follow-up compile finishes -> idle, no third compile.
        currentFont.needsRecompile = false;
        resolveSecond(false);
        await flushMicrotasks();
        expect(recompileEditingFont).toHaveBeenCalledTimes(2);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
    });

    test('setEnabled(false) while scheduled cancels timer and prevents stale microtask from firing', async () => {
        const currentFont = {
            needsRecompile: true,
            compileRequestVersion: 1
        };
        const recompileEditingFont = jest.fn(async () => false);
        const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

        try {
            const { getCompileRunnerState } = loadManager({
                currentFont,
                recompileEditingFont
            });

            // 1. Disable while scheduled via setTimeout(0).
            expect(getCompileRunnerState().kind).toBe('scheduled');
            expect(getCompileRunnerState().viaMicrotask).toBe(false);
            window.autoCompileManager.setEnabled(false);

            expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
            expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
            jest.runOnlyPendingTimers();
            await flushMicrotasks();
            expect(recompileEditingFont).not.toHaveBeenCalled();

            // 2. Re-enable, upgrade to microtask schedule, then disable before microtask drains.
            window.autoCompileManager.setEnabled(true);
            window.autoCompileManager.checkAndSchedule();
            expect(getCompileRunnerState()).toEqual({
                kind: 'scheduled',
                timerId: null,
                viaMicrotask: true
            });

            window.autoCompileManager.setEnabled(false);
            expect(getCompileRunnerState()).toEqual({ kind: 'idle' });

            // Even if re-enabled synchronously before the cancelled microtask runs,
            // the stale microtask must not fire early.
            window.autoCompileManager.setEnabled(true);
            expect(getCompileRunnerState().kind).toBe('scheduled');
            expect(getCompileRunnerState().viaMicrotask).toBe(false);

            await flushMicrotasks();
            expect(recompileEditingFont).not.toHaveBeenCalled();

            // Disabling again cancels the deferred timer too.
            window.autoCompileManager.setEnabled(false);
            jest.runOnlyPendingTimers();
            await flushMicrotasks();
            expect(recompileEditingFont).not.toHaveBeenCalled();
            expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        } finally {
            clearTimeoutSpy.mockRestore();
        }
    });

    test('setEnabled(false) while compiling clears pending rerunRequested and prevents follow-up compile', async () => {
        const currentFont = {
            needsRecompile: false,
            compileRequestVersion: 1
        };
        let resolveFirst;
        const recompileEditingFont = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );
        const { getCompileRunnerState } = loadManager({
            currentFont,
            recompileEditingFont
        });

        jest.runOnlyPendingTimers();
        currentFont.needsRecompile = true;
        window.autoCompileManager.checkAndSchedule();
        await Promise.resolve();
        expect(recompileEditingFont).toHaveBeenCalledTimes(1);

        // Request a mid-flight rerun, then disable auto-compile before it finishes.
        currentFont.compileRequestVersion = 2;
        currentFont.needsRecompile = true;
        window.autoCompileManager.checkAndSchedule();
        expect(getCompileRunnerState()).toEqual({
            kind: 'compiling',
            rerunRequested: true
        });

        window.autoCompileManager.setEnabled(false);
        expect(getCompileRunnerState()).toEqual({
            kind: 'compiling',
            rerunRequested: false
        });

        resolveFirst(false);
        await flushMicrotasks();
        jest.runOnlyPendingTimers();
        await flushMicrotasks();

        expect(recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
    });

    test('compile failure transitions to failed-latched, avoids spin-loop, and unlatches on version advance or font change', async () => {
        const fontA = {
            needsRecompile: false,
            compileRequestVersion: 5
        };
        const fontB = {
            needsRecompile: true,
            compileRequestVersion: 5
        };
        const fontManagerMock = {
            currentFont: fontA,
            recompileEditingFont: jest
                .fn()
                .mockRejectedValueOnce(new Error('fontA v5 failed'))
                .mockImplementationOnce(async () => {
                    fontA.needsRecompile = false;
                    return false;
                })
                .mockRejectedValueOnce(new Error('fontA v6 failed'))
                .mockImplementationOnce(async () => {
                    fontB.needsRecompile = false;
                    return false;
                })
        };
        const { getCompileRunnerState } = loadManager(fontManagerMock);

        jest.runOnlyPendingTimers();
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });

        // First compile fails -> enters failed-latched for fontA v5.
        fontA.needsRecompile = true;
        await window.autoCompileManager.forceTrigger();
        expect(fontManagerMock.recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(fontA.needsRecompile).toBe(false);
        expect(getCompileRunnerState()).toEqual({
            kind: 'failed-latched',
            font: fontA,
            version: 5
        });
        expect(
            window.autoCompileManager.getStatus().isCurrentRequestFailureLatched
        ).toBe(true);

        // Repeated schedules and forceTriggers on unchanged fontA v5 do not spin-loop.
        fontA.needsRecompile = true;
        window.autoCompileManager.checkAndSchedule();
        await flushMicrotasks();
        await window.autoCompileManager.forceTrigger();
        expect(fontManagerMock.recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(getCompileRunnerState()).toEqual({
            kind: 'failed-latched',
            font: fontA,
            version: 5
        });

        // Advancing compileRequestVersion unlatches and compiles cleanly.
        fontA.compileRequestVersion = 6;
        fontA.needsRecompile = true;
        expect(
            window.autoCompileManager.getStatus().isCurrentRequestFailureLatched
        ).toBe(false);
        window.autoCompileManager.checkAndSchedule();
        await flushMicrotasks();
        expect(fontManagerMock.recompileEditingFont).toHaveBeenCalledTimes(2);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });

        // Latch again on fontA v6, then switch to fontB at the same version 5/6.
        fontA.needsRecompile = true;
        await window.autoCompileManager.forceTrigger();
        expect(fontManagerMock.recompileEditingFont).toHaveBeenCalledTimes(3);
        expect(getCompileRunnerState()).toEqual({
            kind: 'failed-latched',
            font: fontA,
            version: 6
        });

        fontB.compileRequestVersion = 6;
        fontB.needsRecompile = true;
        fontManagerMock.currentFont = fontB;
        expect(
            window.autoCompileManager.getStatus().isCurrentRequestFailureLatched
        ).toBe(false);

        window.autoCompileManager.checkAndSchedule();
        await flushMicrotasks();
        expect(fontManagerMock.recompileEditingFont).toHaveBeenCalledTimes(4);
        expect(fontB.needsRecompile).toBe(false);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
    });

    test('CW-21: transient infrastructure errors stay idle, preserve needsRecompile, and retry without latching', async () => {
        const font = {
            needsRecompile: true,
            compileRequestVersion: 3
        };
        const recompileEditingFont = jest
            .fn()
            .mockRejectedValueOnce(new Error('Compile worker terminated'))
            .mockRejectedValueOnce(
                new Error('Sparse hydration failed: Failed to fetch')
            )
            .mockRejectedValueOnce(new Error('Compile request timed out'))
            .mockImplementationOnce(async () => {
                font.needsRecompile = false;
                return false;
            });
        const { getCompileRunnerState } = loadManager({
            currentFont: font,
            recompileEditingFont
        });

        jest.runOnlyPendingTimers();
        await flushMicrotasks();

        // First transient failure: idle, not latched, needsRecompile preserved.
        expect(recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        expect(
            window.autoCompileManager.getStatus().isCurrentRequestFailureLatched
        ).toBe(false);
        expect(font.needsRecompile).toBe(true);

        // Second transient failure (same version): still not latched.
        await window.autoCompileManager.forceTrigger();
        expect(recompileEditingFont).toHaveBeenCalledTimes(2);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        expect(font.needsRecompile).toBe(true);

        // Third transient failure (timeout, same version): still not latched.
        await window.autoCompileManager.forceTrigger();
        expect(recompileEditingFont).toHaveBeenCalledTimes(3);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        expect(font.needsRecompile).toBe(true);

        // Next trigger succeeds on the same compileRequestVersion.
        await window.autoCompileManager.forceTrigger();
        expect(recompileEditingFont).toHaveBeenCalledTimes(4);
        expect(font.needsRecompile).toBe(false);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
    });

    test('CW-21: startupBlocked turning true mid-compile does not latch failure and resumes on unblock', async () => {
        const font = {
            needsRecompile: true,
            compileRequestVersion: 4
        };
        const recompileEditingFont = jest
            .fn()
            .mockImplementationOnce(async () => {
                window.autoCompileManager.setStartupBlocked(true);
                throw new Error('FEA compile aborted during font open');
            })
            .mockImplementationOnce(async () => {
                font.needsRecompile = false;
                return false;
            });
        const { getCompileRunnerState } = loadManager({
            currentFont: font,
            recompileEditingFont
        });

        jest.runOnlyPendingTimers();
        await flushMicrotasks();

        expect(recompileEditingFont).toHaveBeenCalledTimes(1);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
        expect(
            window.autoCompileManager.getStatus().isCurrentRequestFailureLatched
        ).toBe(false);
        expect(font.needsRecompile).toBe(true);

        // Unblocking schedules a deferred compile and succeeds on the same version.
        window.autoCompileManager.setStartupBlocked(false);
        jest.runOnlyPendingTimers();
        await flushMicrotasks();

        expect(recompileEditingFont).toHaveBeenCalledTimes(2);
        expect(font.needsRecompile).toBe(false);
        expect(getCompileRunnerState()).toEqual({ kind: 'idle' });
    });
});
