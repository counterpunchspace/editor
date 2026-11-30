/** Bounded parallel I/O for cloud shard hydrate/seed. Fail the batch if any worker throws. */

export {
    HYDRATE_SHARD_CONCURRENCY,
    SEED_SHARD_CONCURRENCY
} from './cloud-shard-limits';

export async function mapPool<T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    if (!items.length) {
        return [];
    }
    const limit = Math.max(1, Math.min(concurrency, items.length));
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    let failed = false;
    const workers = Array.from({ length: limit }, async () => {
        while (!failed) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= items.length) {
                return;
            }
            try {
                results[index] = await fn(items[index], index);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    });
    await Promise.all(workers);
    return results;
}
