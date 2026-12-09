import type {
    PatchSyncEngine,
    TransactionHistoryTarget
} from './patch-sync-engine';

export type BridgeTransactionHost = Pick<
    PatchSyncEngine,
    'beginTransaction' | 'endTransaction'
> & {
    abortTransaction?(options?: {
        restoreModel?: boolean;
        glyphNames?: Iterable<string>;
    }): void;
};

export function runBridgeTransaction<T>(
    bridge: BridgeTransactionHost | null | undefined,
    label: string,
    historyTarget: TransactionHistoryTarget | null | undefined,
    historyMetadata: Parameters<PatchSyncEngine['beginTransaction']>[2],
    fn: () => T
): T {
    if (!bridge) {
        return fn();
    }
    bridge.beginTransaction(label, historyTarget, historyMetadata);
    let failed = false;
    try {
        return fn();
    } catch (error) {
        failed = true;
        throw error;
    } finally {
        if (failed && typeof bridge.abortTransaction === 'function') {
            bridge.abortTransaction({ restoreModel: true });
        } else {
            bridge.endTransaction();
        }
    }
}
