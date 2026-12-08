// Python Package Lazy Loader
// Automatically installs matplotlib, numpy, and pandas on-demand when imported

(function () {
    'use strict';

    // Track which packages have been installed in this session
    const installedPackages = new Set<string>();

    // Packages that should be lazy-loaded
    const lazyPackages = {
        matplotlib: 'matplotlib',
        numpy: 'numpy',
        pandas: 'pandas'
    };

    // Currently installing packages (shared promise so concurrent runs await completion)
    const installingPackages = new Map<string, Promise<void>>();

    /**
     * Check if code imports any lazy-loadable packages not yet installed
     * @param {string} code - Python code to scan
     * @returns {string[]} - Array of package names that need to be installed or awaited
     */
    function detectRequiredPackages(code: string): string[] {
        const required: string[] = [];

        for (const [packageName, pipName] of Object.entries(lazyPackages)) {
            if (installedPackages.has(packageName)) {
                continue;
            }

            // Check for various import patterns:
            // import matplotlib
            // from matplotlib import ...
            // import matplotlib.pyplot as plt
            const importPatterns = [
                new RegExp(`^\\s*import\\s+${packageName}(?:\\s|$|\\.)`, 'm'),
                new RegExp(`^\\s*from\\s+${packageName}(?:\\s|\\.)`, 'm')
            ];

            if (importPatterns.some((pattern) => pattern.test(code))) {
                required.push(pipName);
            }
        }

        return required;
    }

    /**
     * Install required packages (or wait for any in-flight install of the same package)
     * @param {string[]} packages - Array of package names to install
     */
    async function installPackages(packages: string[]): Promise<void> {
        if (packages.length === 0) {
            return;
        }

        const pendingPromises: Promise<void>[] = [];
        const toInstall: string[] = [];
        for (const pkg of packages) {
            const inFlight = installingPackages.get(pkg);
            if (inFlight) {
                pendingPromises.push(inFlight);
            } else if (!installedPackages.has(pkg)) {
                toInstall.push(pkg);
            }
        }

        if (toInstall.length > 0) {
            const installPromise = runPackageInstall(toInstall);
            toInstall.forEach((pkg) =>
                installingPackages.set(pkg, installPromise)
            );
            pendingPromises.push(installPromise);
        }

        if (pendingPromises.length > 0) {
            await Promise.all(pendingPromises);
        }
    }

    async function runPackageInstall(packages: string[]): Promise<void> {
        console.log(
            '[LazyLoader]',
            `Installing packages on-demand: ${packages.join(', ')}`
        );

        // Show status update if available
        if (window.updateLoadingStatus) {
            window.updateLoadingStatus(`Installing ${packages.join(', ')}...`);
        }

        try {
            // Install packages sequentially
            for (const pkg of packages) {
                console.log('[LazyLoader]', `Installing ${pkg}...`);
                await window.pyodide._originalRunPythonAsync(`
                    import micropip
                    await micropip.install('${pkg}')
                `);
                installedPackages.add(pkg);
                console.log('[LazyLoader]', `✅ ${pkg} installed successfully`);
            }

            // Mirror installs into glyph filter worker runtime (if available)
            if (window.glyphOverviewFilterManager?.syncWorkerPackages) {
                try {
                    await window.glyphOverviewFilterManager.syncWorkerPackages(
                        packages
                    );
                    console.log(
                        '[LazyLoader]',
                        `✅ Synced packages to glyph filter worker: ${packages.join(', ')}`
                    );
                } catch (syncError) {
                    console.warn(
                        '[LazyLoader]',
                        'Failed to sync packages to glyph filter worker:',
                        syncError
                    );
                }
            }

            // Apply matplotlib patch if matplotlib was installed
            if (packages.includes('matplotlib')) {
                console.log(
                    '[LazyLoader]',
                    '🎨 Matplotlib detected, applying auto-cleanup patch...'
                );
                try {
                    const patchResponse = await fetch(
                        './py/matplotlib_patch.py'
                    );
                    const patchCode = await patchResponse.text();
                    await window.pyodide._originalRunPythonAsync(patchCode);
                    console.log(
                        '[LazyLoader]',
                        '✅ Applied matplotlib auto-cleanup patch'
                    );
                    // Also print to Python console so it's visible
                    await window.pyodide._originalRunPythonAsync(
                        `print("[LazyLoader] ✅ Matplotlib auto-cleanup patch applied")`
                    );
                } catch (error) {
                    const message =
                        error instanceof Error ? error.message : String(error);
                    console.error(
                        '[LazyLoader]',
                        '❌ Failed to apply matplotlib patch:',
                        error
                    );
                    // Print error to Python console
                    await window.pyodide._originalRunPythonAsync(
                        `print(${JSON.stringify(`[LazyLoader] ❌ Failed to apply matplotlib patch: ${message}`)})`
                    );
                }
            }
        } catch (error) {
            console.error(
                '[LazyLoader]',
                'Package installation failed:',
                error
            );
            throw error;
        } finally {
            // Remove from installing set
            packages.forEach((pkg) => installingPackages.delete(pkg));

            // Clear status if available
            if (window.updateLoadingStatus) {
                window.updateLoadingStatus('');
            }
        }
    }

    /**
     * Hook into Python execution to install packages as needed
     */
    let lazyLoaderInstalled = false;
    function setupLazyLoader(): void {
        if (lazyLoaderInstalled) {
            return;
        }
        if (!window.pyodide) {
            window.addEventListener('pyodideLoaded', setupLazyLoader, {
                once: true
            });
            return;
        }
        lazyLoaderInstalled = true;

        console.log('[LazyLoader]', '🔧 Installing lazy package loader...');

        // Save existing hook
        const existingBeforeHook = window.beforePythonExecution as
            | ((code?: string, options?: { sync?: boolean }) => unknown)
            | undefined;

        // Install our hook. Sync calls (pyodide.runPython) must stay synchronous
        // and forward `{ sync: true }` so local-sparse hydration never leaks an
        // unclosed async transaction (PM-250).
        window.beforePythonExecution = function (
            code?: string,
            options?: { sync?: boolean }
        ) {
            if (options?.sync) {
                return typeof existingBeforeHook === 'function'
                    ? (existingBeforeHook(
                          code,
                          options
                      ) as Window['pythonExecutionHistoryContext'])
                    : null;
            }

            return (async () => {
                const hookStartTime = performance.now();

                // Detect and install required packages before calling the
                // existing hook, which opens a patchSyncEngine transaction and
                // recording suppression. If package installation rejects, no
                // transaction or suppression is leaked.
                if (code && typeof code === 'string') {
                    const detectionStart = performance.now();
                    const required = detectRequiredPackages(code);
                    const detectionDuration =
                        performance.now() - detectionStart;

                    console.log(
                        '[LazyLoader]',
                        `📦 Package detection: ${detectionDuration.toFixed(1)}ms, found: [${required.join(', ') || 'none'}], installed: [${[...installedPackages].join(', ') || 'none'}]`
                    );

                    if (required.length > 0) {
                        const installStart = performance.now();
                        await installPackages(required);
                        const installDuration =
                            performance.now() - installStart;
                        console.log(
                            '[LazyLoader]',
                            `⏱️ Package installation took ${installDuration.toFixed(1)}ms`
                        );
                    }
                }

                let historyContext: Window['pythonExecutionHistoryContext'] =
                    null;

                // Call existing hook after installs succeed. Its context belongs to this run.
                if (typeof existingBeforeHook === 'function') {
                    const existingHookStart = performance.now();
                    const returned = await existingBeforeHook(code, options);
                    if (
                        returned &&
                        typeof returned === 'object' &&
                        'beforeFontDataJson' in returned
                    ) {
                        historyContext =
                            returned as Window['pythonExecutionHistoryContext'];
                    }
                    const existingHookDuration =
                        performance.now() - existingHookStart;
                    if (existingHookDuration > 10) {
                        console.log(
                            '[LazyLoader]',
                            `⏱️ Existing hook took ${existingHookDuration.toFixed(1)}ms`
                        );
                    }
                }

                const totalDuration = performance.now() - hookStartTime;
                if (totalDuration > 10) {
                    console.log(
                        '[LazyLoader]',
                        `⏱️ Total beforePythonExecution hook: ${totalDuration.toFixed(1)}ms`
                    );
                }
                return historyContext;
            })();
        } as typeof window.beforePythonExecution;

        console.log(
            '[LazyLoader]',
            '✅ Lazy package loader installed successfully'
        );
    }

    // Start initialization when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupLazyLoader);
    } else {
        setupLazyLoader();
    }
})();
