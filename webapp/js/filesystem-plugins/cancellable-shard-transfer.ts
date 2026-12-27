/**
 * Bind the general transfer-progress dialog to document-set seed/load I/O.
 */

import type {
    CloudShardIoOptions,
    CloudShardIoProgress
} from '../cloud-adapter';
import {
    runWithTransferProgress,
    type TransferProgressSession
} from '../ui/transfer-progress';

export {
    isTransferCancelled,
    TransferCancelledError
} from '../ui/transfer-progress';

export function bindSessionProgress(
    session: TransferProgressSession,
    message: string
): (progress: CloudShardIoProgress) => void {
    return (progress) => {
        session.update({
            completed: progress.completed,
            total: progress.total,
            bytesCompleted: progress.bytesCompleted,
            bytesTotal: progress.bytesTotal,
            message
        });
    };
}

export async function loadDocumentSetWithProgress<T>(params: {
    total?: number;
    bytesTotal?: number;
    work: (session: TransferProgressSession) => Promise<T>;
}): Promise<T> {
    return runWithTransferProgress({
        kind: 'load',
        title: 'Opening',
        message: 'Loading font…',
        total: params.total ?? 0,
        bytesTotal: params.bytesTotal,
        work: params.work
    });
}

export function shardIoOptionsFromSession(
    session: TransferProgressSession,
    extra?: CloudShardIoOptions
): CloudShardIoOptions {
    return {
        ...extra,
        signal: session.signal,
        onProgress: bindSessionProgress(session, 'Loading font…')
    };
}
