// Cache Management Utilities
// Simple utilities for cache inspection (no automatic clearing)

(function () {
    'use strict';

    type CacheOpResult = {
        success: boolean;
        count: number;
        message?: string;
        error?: string;
        reset?: boolean;
    };

    class CacheManager {
        constructor() {
            console.log('[CacheManager]', 'Cache Manager loaded');
        }

        private async clearBrowserStore<T>(options: {
            supported: boolean;
            unsupportedMessage: string;
            label: string;
            plural: string;
            list: () => Promise<readonly T[]>;
            remove: (item: T) => Promise<unknown>;
            describeItem: (item: T) => unknown;
            removedVerb: string;
            logItems?: boolean;
        }): Promise<CacheOpResult> {
            if (!options.supported) {
                return {
                    success: false,
                    count: 0,
                    message: options.unsupportedMessage
                };
            }
            try {
                const items = await options.list();
                if (items.length === 0) {
                    console.log(
                        '[CacheManager]',
                        `No ${options.plural} to clear`
                    );
                    return { success: true, count: 0 };
                }
                if (options.logItems) {
                    console.log(
                        '[CacheManager]',
                        `Found ${items.length} ${options.label}:`,
                        items
                    );
                } else {
                    console.log(
                        '[CacheManager]',
                        `Found ${items.length} ${options.label}`
                    );
                }
                for (const item of items) {
                    await options.remove(item);
                    console.log(
                        '[CacheManager]',
                        `✅ ${options.removedVerb}:`,
                        options.describeItem(item)
                    );
                }
                return {
                    success: true,
                    count: items.length,
                    message: `Cleared ${items.length} ${options.label}`
                };
            } catch (error) {
                return this.cacheOpError(
                    `Failed to clear ${options.plural}:`,
                    error
                );
            }
        }

        async clearServiceWorkers(): Promise<CacheOpResult> {
            return this.clearBrowserStore({
                supported: 'serviceWorker' in navigator,
                unsupportedMessage: 'Service workers not supported',
                label: 'service worker(s)',
                plural: 'service workers',
                list: () => navigator.serviceWorker.getRegistrations(),
                remove: (registration) => registration.unregister(),
                describeItem: (registration) => registration.scope,
                removedVerb: 'Unregistered service worker'
            });
        }

        async clearCaches(): Promise<CacheOpResult> {
            return this.clearBrowserStore({
                supported: 'caches' in window,
                unsupportedMessage: 'Cache API not supported',
                label: 'cache(s)',
                plural: 'caches',
                list: () => caches.keys(),
                remove: (cacheName) => caches.delete(cacheName),
                describeItem: (cacheName) => cacheName,
                removedVerb: 'Deleted cache',
                logItems: true
            });
        }

        private cacheOpError(label: string, error: unknown): CacheOpResult {
            const message =
                error instanceof Error ? error.message : String(error);
            console.error('[CacheManager]', label, error);
            return {
                success: false,
                count: 0,
                error: message
            };
        }

        async clearIndexedDB(): Promise<CacheOpResult> {
            return new Promise((resolve: (value: CacheOpResult) => void) => {
                // Pyodide uses IndexedDB for package caching
                const databases = ['pyodide', 'pyodide-packages'];
                let cleared = 0;
                let failed = 0;
                const finish = (
                    ok: boolean,
                    logMessage: string,
                    failureLabel?: string
                ) => {
                    console.log('[CacheManager]', logMessage);
                    if (ok) {
                        cleared++;
                    } else {
                        failed++;
                    }
                    if (cleared + failed === databases.length) {
                        resolve({
                            success: ok ? true : cleared > 0,
                            count: cleared,
                            message: failureLabel
                                ? `Cleared ${cleared} IndexedDB(s), ${failed} ${failureLabel}`
                                : `Cleared ${cleared} IndexedDB(s)`
                        });
                    }
                };

                databases.forEach((dbName) => {
                    const request = indexedDB.deleteDatabase(dbName);
                    request.onsuccess = () =>
                        finish(true, `✅ Deleted IndexedDB: ${dbName}`);
                    request.onerror = () =>
                        finish(
                            false,
                            `⚠️ Could not delete IndexedDB: ${dbName}`,
                            'failed'
                        );
                    request.onblocked = () =>
                        finish(
                            false,
                            `⚠️ IndexedDB deletion blocked: ${dbName}`,
                            'blocked'
                        );
                });
            });
        }

        async clearAll(): Promise<{
            serviceWorkers: CacheOpResult;
            caches: CacheOpResult;
            indexedDB: CacheOpResult;
        }> {
            console.log('[CacheManager]', '🗑️ Clearing all caches...');

            const results = {
                serviceWorkers: await this.clearServiceWorkers(),
                caches: await this.clearCaches(),
                indexedDB: await this.clearIndexedDB()
            };

            console.log('[CacheManager]', 'Cache clearing results:', results);

            // Show summary
            const messages: string[] = [];
            if (results.serviceWorkers.count > 0) {
                messages.push(results.serviceWorkers.message || '');
            }
            if (results.caches.count > 0) {
                messages.push(results.caches.message || '');
            }
            if (results.indexedDB.count > 0) {
                messages.push(results.indexedDB.message || '');
            }

            if (messages.length === 0) {
                console.log('[CacheManager]', '✅ No caches found to clear');
            } else {
                console.log(
                    '[CacheManager]',
                    '✅ Cache clearing complete:',
                    messages.join(', ')
                );
            }

            return results;
        }

        async clearAndReload(): Promise<void> {
            console.log(
                '[CacheManager]',
                '🔄 Clearing all caches and reloading...'
            );
            await this.clearAll();

            // Wait a moment for cleanup to complete
            setTimeout(() => {
                console.log('[CacheManager]', '🔄 Reloading page...');
                window.location.reload(); // Force reload from server
            }, 500);
        }

        getCacheStats(): Record<string, unknown> {
            const stats = {
                serviceWorkerSupported: 'serviceWorker' in navigator,
                cacheApiSupported: 'caches' in window,
                indexedDBSupported: 'indexedDB' in window,
                crossOriginIsolated:
                    typeof crossOriginIsolated !== 'undefined'
                        ? crossOriginIsolated
                        : false,
                sharedArrayBufferSupported:
                    typeof SharedArrayBuffer !== 'undefined'
            };

            console.log('[CacheManager]', 'Storage Statistics:');
            console.table(stats);
            return stats;
        }
    }

    // Export to window (for manual use only)
    window.cacheManager = new CacheManager();

    // Simple console helper
    window.cacheStats = () => window.cacheManager.getCacheStats();

    // No automatic clearing - keep it simple
    console.log(
        '[CacheManager]',
        `%c� Cache Info Available %c
  
To check cache support:
  cacheStats()
  
Manual cache access:
  window.cacheManager.clearServiceWorkers()
  window.cacheManager.clearCaches()
  window.cacheManager.clearIndexedDB()
`,
        'color: #0ff; font-weight: bold;',
        'color: #999;'
    );

    // Track memory across reloads
    function trackMemoryAcrossReloads(): void {
        const reloadCount =
            parseInt(sessionStorage.getItem('reloadCount') || '0') + 1;
        sessionStorage.setItem('reloadCount', reloadCount.toString());

        const perfWithMemory = performance as Performance & {
            memory?: {
                usedJSHeapSize: number;
                totalJSHeapSize: number;
                jsHeapSizeLimit: number;
            };
        };

        if (perfWithMemory.memory) {
            const currentMemory = {
                used: perfWithMemory.memory.usedJSHeapSize,
                total: perfWithMemory.memory.totalJSHeapSize,
                limit: perfWithMemory.memory.jsHeapSizeLimit,
                reloadCount: reloadCount,
                timestamp: Date.now()
            };

            const lastMemory = JSON.parse(
                sessionStorage.getItem('lastMemory') || 'null'
            );
            sessionStorage.setItem('lastMemory', JSON.stringify(currentMemory));

            if (lastMemory) {
                const usedMB = (currentMemory.used / 1048576).toFixed(2);
                const lastUsedMB = (lastMemory.used / 1048576).toFixed(2);
                const deltaValue =
                    (currentMemory.used - lastMemory.used) / 1048576;
                const delta = deltaValue.toFixed(2);
                const deltaPercent = (
                    ((currentMemory.used - lastMemory.used) / lastMemory.used) *
                    100
                ).toFixed(1);

                console.log(
                    '[CacheManager]',
                    `%c📊 Memory Tracking (Reload #${reloadCount})`,
                    'color: #ff0; font-weight: bold;'
                );
                console.log('[CacheManager]', `   Current: ${usedMB} MB`);
                console.log('[CacheManager]', `   Previous: ${lastUsedMB} MB`);

                if (deltaValue > 0) {
                    console.log(
                        '[CacheManager]',
                        `   %cΔ +${delta} MB (+${deltaPercent}%) 📈 INCREASE`,
                        'color: #f00; font-weight: bold;'
                    );
                } else {
                    console.log(
                        '[CacheManager]',
                        `   %cΔ ${delta} MB (${deltaPercent}%) 📉 DECREASE`,
                        'color: #0f0; font-weight: bold;'
                    );
                }

                // Warn if memory keeps growing
                if (reloadCount > 2 && deltaValue > 10) {
                    console.warn(
                        '[CacheManager]',
                        `%c⚠️ MEMORY LEAK DETECTED: Memory grew by ${delta}MB after reload!`,
                        'color: #f00; font-size: 14px; font-weight: bold;'
                    );
                    console.warn('[CacheManager]', 'Possible causes:');
                    console.warn(
                        '[CacheManager]',
                        '  1. Service worker maintaining state'
                    );
                    console.warn(
                        '[CacheManager]',
                        '  2. Browser not fully garbage collecting'
                    );
                    console.warn(
                        '[CacheManager]',
                        '  3. IndexedDB or LocalStorage growth'
                    );
                    console.warn('[CacheManager]', '');
                    console.warn(
                        '[CacheManager]',
                        'Try: Close all tabs and restart browser completely'
                    );
                }
            } else {
                const usedMB = (currentMemory.used / 1048576).toFixed(2);
                console.log(
                    '[CacheManager]',
                    `%c📊 Memory Tracking (First Load)`,
                    'color: #0ff; font-weight: bold;'
                );
                console.log('[CacheManager]', `   Initial: ${usedMB} MB`);
            }
        }
    }

    async function autoClearOnLoad() {
        // DISABLED: This was breaking the COI service worker
        // The COI service worker needs to stay registered to provide
        // Cross-Origin-Embedder-Policy and Cross-Origin-Opener-Policy headers
        // which are required for SharedArrayBuffer (needed for WASM)
        console.log(
            '[CacheManager]',
            '⚠️  Auto-clear on load DISABLED (required for COI service worker)'
        );

        // Track memory only
        trackMemoryAcrossReloads();
    }

    // Run auto-clear when page loads
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', autoClearOnLoad);
    } else {
        // Document already loaded
        autoClearOnLoad();
    }
})();
