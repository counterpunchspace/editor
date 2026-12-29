/**
 * What `CloudAdapter.hydrateDocumentSet` returns for these document states:
 * `[documentId, bytes]` pairs, each with the log id `logIds` names for it.
 */
function hydratedShards(entries, logIds = {}) {
    return new Map(
        [...entries].map(([documentId, bytes]) => [
            documentId,
            { bytes, logId: logIds[documentId] ?? null }
        ])
    );
}

module.exports = { hydratedShards };
