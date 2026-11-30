// Auto-Compile Manager
// Automatically recompiles the font when data changes (using DIRTY_COMPILE flag)
// Uses continuous loop for instant compilation during editing
import fontManager from './font-manager';

(function () {
    'use strict';

    let isEnabled = true;
    let isCompiling = false; // Prevent overlapping compilations
    let loopRunning = false;
    let animationFrameId: number | null = null;
    let initialCheckTimeoutId: number | null = null;
    let isStartupBlocked = false;
    let triggerQueued = false;
    let pendingTriggerWhileCompiling = false;
    let failedCompileRequestVersion: number | null = null;
    let failedCompileFont: unknown = null;

    function getCurrentCompileRequestVersion() {
        return fontManager.currentFont?.compileRequestVersion ?? null;
    }

    function isCurrentRequestFailureLatched() {
        return (
            failedCompileRequestVersion !== null &&
            failedCompileFont === fontManager.currentFont &&
            failedCompileRequestVersion === getCurrentCompileRequestVersion()
        );
    }

    function queueImmediateTrigger() {
        if (triggerQueued) {
            return;
        }

        triggerQueued = true;
        queueMicrotask(() => {
            triggerQueued = false;
            triggerCompilation().catch((err) => {
                console.error('Compilation error:', err);
                isCompiling = false;
            });
        });
    }

    /**
     * Continuous check loop using requestAnimationFrame
     * Runs every frame to detect changes and compile immediately
     */
    function checkLoop() {
        if (!isEnabled) {
            loopRunning = false;
            return;
        }

        if (isStartupBlocked) {
            loopRunning = false;
            animationFrameId = null;
            return;
        }

        // Check if font needs recompilation and we're not already compiling
        if (
            fontManager.currentFont?.needsRecompile &&
            !isCompiling &&
            !isCurrentRequestFailureLatched()
        ) {
            // Trigger compilation immediately (non-blocking); triggerCompilation
            // drains any edits arriving mid-flight, so no rAF spin is needed.
            loopRunning = false;
            animationFrameId = null;
            triggerCompilation().catch((err) => {
                console.error('Compilation error:', err);
                isCompiling = false; // Reset flag on error
            });
        } else {
            // Nothing to do (or compilation already in flight) - stop the loop to save CPU
            loopRunning = false;
            animationFrameId = null;
        }
    }

    /**
     * Start the continuous check loop
     */
    function startLoop() {
        if (loopRunning) {
            return; // Already running
        }
        loopRunning = true;
        if (initialCheckTimeoutId !== null) {
            clearTimeout(initialCheckTimeoutId);
        }
        initialCheckTimeoutId = window.setTimeout(() => {
            initialCheckTimeoutId = null;
            checkLoop();
        }, 0);
    }

    /**
     * Stop the continuous check loop
     */
    function stopLoop() {
        if (initialCheckTimeoutId !== null) {
            clearTimeout(initialCheckTimeoutId);
            initialCheckTimeoutId = null;
        }
        if (animationFrameId !== null) {
            cancelAnimationFrame(animationFrameId);
            animationFrameId = null;
        }
        loopRunning = false;
    }

    /**
     * Check if font needs compilation and trigger it.
     * Keeps compiling in a loop while data changes during compilation,
     * ensuring only one compilation is in flight at a time.
     */
    async function triggerCompilation() {
        if (!isEnabled || isStartupBlocked) {
            return;
        }
        if (isCompiling) {
            pendingTriggerWhileCompiling = true;
            return;
        }

        if (
            fontManager.currentFont?.needsRecompile &&
            !isCurrentRequestFailureLatched()
        ) {
            isCompiling = true;
            pendingTriggerWhileCompiling = false;

            try {
                // Keep compiling in a loop while data changes during compilation
                let needsRecompile = true;

                while (
                    needsRecompile &&
                    fontManager.currentFont?.needsRecompile
                ) {
                    // Trigger recompilation - returns true if data changed and needs another compile
                    // The initial editing compile is the operation that makes
                    // the manager ready. Requiring an existing result here
                    // turns a transient startup failure into a permanent one.
                    if (fontManager?.currentFont) {
                        const startedFont: unknown = fontManager.currentFont;
                        const startedVersion =
                            getCurrentCompileRequestVersion();
                        try {
                            needsRecompile =
                                await fontManager.recompileEditingFont();
                            failedCompileRequestVersion = null;
                            failedCompileFont = null;
                        } catch (err) {
                            console.error('Compilation error:', err);
                            if (
                                fontManager.currentFont === startedFont &&
                                getCurrentCompileRequestVersion() ===
                                    startedVersion
                            ) {
                                failedCompileRequestVersion = startedVersion;
                                failedCompileFont = startedFont;
                                if (fontManager.currentFont) {
                                    fontManager.currentFont.needsRecompile = false;
                                }
                                needsRecompile = false;
                            } else {
                                // A newer compile request or font switch arrived
                                // while this one failed; do not latch failure on it.
                                failedCompileRequestVersion = null;
                                failedCompileFont = null;
                                needsRecompile = true;
                            }
                        }
                    } else {
                        needsRecompile = false;
                    }
                }
            } finally {
                isCompiling = false;
                if (
                    pendingTriggerWhileCompiling &&
                    isEnabled &&
                    !isStartupBlocked &&
                    fontManager.currentFont?.needsRecompile &&
                    !isCurrentRequestFailureLatched()
                ) {
                    pendingTriggerWhileCompiling = false;
                    queueImmediateTrigger();
                } else {
                    pendingTriggerWhileCompiling = false;
                }
            }
        }
    }

    /**
     * Called when data changes to trigger compilation check.
     * Now just ensures the loop is running.
     */
    function checkAndSchedule() {
        if (!isEnabled) {
            return;
        }
        if (!loopRunning) {
            startLoop();
        }
        queueImmediateTrigger();
    }

    /**
     * Enable or disable auto-compilation.
     */
    function setEnabled(enabled: boolean) {
        isEnabled = enabled;
        if (!enabled) {
            stopLoop();
        } else if (enabled && !loopRunning) {
            startLoop();
        }
    }

    function setStartupBlocked(blocked: boolean) {
        isStartupBlocked = blocked;
        if (!blocked && isEnabled && !loopRunning) {
            startLoop();
        }
    }

    /**
     * Manual test function to check compile-pending state without waiting.
     */
    async function testDirtyCheck() {
        return fontManager.currentFont?.needsRecompile;
    }

    /**
     * Force trigger a compilation check immediately (for testing).
     */
    async function forceTrigger() {
        await triggerCompilation();
    }

    // Export API
    window.autoCompileManager = {
        checkAndSchedule,
        setEnabled,
        setStartupBlocked,
        scheduleCompilation: checkAndSchedule, // Alias for compatibility
        testDirtyCheck,
        forceTrigger,
        getStatus: () => ({
            isEnabled,
            isCompiling,
            loopRunning,
            isStartupBlocked
        })
    };

    // Start the loop immediately
    startLoop();
})();
