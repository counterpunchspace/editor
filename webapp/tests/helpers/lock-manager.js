/** Minimal Web Locks: exclusive, FIFO, `ifAvailable`, abortable while queued. */
function createLockManager() {
    const held = new Set();
    const queues = new Map();
    const grant = (name) => {
        if (held.has(name)) return;
        const next = (queues.get(name) || []).shift();
        if (!next) return;
        held.add(name);
        Promise.resolve()
            .then(() => next.callback({ name }))
            .then(
                (value) => {
                    held.delete(name);
                    next.resolve(value);
                    grant(name);
                },
                (error) => {
                    held.delete(name);
                    next.reject(error);
                    grant(name);
                }
            );
    };
    return {
        isHeld: (name) => held.has(name),
        query: async () => ({ held: [...held].map((name) => ({ name })) }),
        request(name, optionsOrCallback, maybeCallback) {
            const options =
                typeof optionsOrCallback === 'function'
                    ? {}
                    : optionsOrCallback;
            const callback =
                typeof optionsOrCallback === 'function'
                    ? optionsOrCallback
                    : maybeCallback;
            return new Promise((resolve, reject) => {
                const queue = queues.get(name) || [];
                queues.set(name, queue);
                if (options.ifAvailable && (held.has(name) || queue.length)) {
                    Promise.resolve(callback(null)).then(resolve, reject);
                    return;
                }
                const entry = { callback, resolve, reject };
                queue.push(entry);
                options.signal?.addEventListener('abort', () => {
                    const index = queue.indexOf(entry);
                    if (index < 0) return;
                    queue.splice(index, 1);
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
                grant(name);
            });
        }
    };
}

module.exports = { createLockManager };
