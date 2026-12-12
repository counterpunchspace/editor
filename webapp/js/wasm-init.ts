import { Logger } from './logger';
import { timelineSpanEnd, timelineSpanStart } from './perf-timeline';
import {
    ensureRustKernelReady,
    getRustKernelIfReady,
    getRustKernelState
} from './rust-kernel';

const console = new Logger('WasmInit');
console.log('wasm-init.ts module loaded');

/**
 * Initialize the shared-memory Rust WASM kernel (`counterpunch-core` + `fontc` + `harfrust`).
 * Safe to call multiple times — returns the single shared instance.
 */
export async function ensureWasmInitialized(): Promise<void> {
    if (getRustKernelIfReady()) {
        return;
    }
    const initSpanId = timelineSpanStart('wasm.mainThreadInit');
    try {
        const instance = await ensureRustKernelReady();
        console.log(
            '[WasmInit]',
            `✅ Shared-memory Rust WASM ready (sharedMemory=${instance.isSharedMemory})`
        );
    } catch (error) {
        console.error('[WasmInit]', '❌ Failed to initialize WASM:', error);
        throw error;
    } finally {
        timelineSpanEnd(initSpanId);
    }
}

/**
 * Check if WASM is ready (synchronous).
 */
export function isWasmReady(): boolean {
    return getRustKernelState().kind === 'ready';
}
