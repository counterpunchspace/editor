/**
 * Reads what Cloudflare counted for the rooms of one font: the numbers behind
 * its bill, from the GraphQL Analytics API, not our own counters. A room’s
 * Durable Object carries its name (`<font>:<shard>`) and every stored object
 * has the font in its path, so a font can be told from all others that use the
 * same Workers at the same time.
 *   https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/
 *
 * The token needs the permission Account → Account Analytics → Read.
 */
const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const PAGE = 10_000;

// https://developers.cloudflare.com/r2/pricing/ Deleting is free. An action
// that is in neither list stops the report, so nothing goes uncounted.
const CLASS_A = new Set([
    'ListBuckets',
    'PutBucket',
    'ListObjects',
    'PutObject',
    'CopyObject',
    'CompleteMultipartUpload',
    'CreateMultipartUpload',
    'ListMultipartUploads',
    'UploadPart',
    'UploadPartCopy',
    'ListParts'
]);
const CLASS_B = new Set([
    'HeadBucket',
    'HeadObject',
    'GetObject',
    'UsageSummary'
]);
const FREE = new Set(['DeleteObject', 'DeleteObjects', 'AbortMultipartUpload']);

/** Rows of the analytics answer → what is billed, before any price. */
export function billedUsage({ invocations, periodic, objects }) {
    const usage = {
        httpRequests: 0,
        wsMessages: 0,
        alarmRuns: 0,
        durationGbSeconds: 0,
        rowsRead: 0,
        rowsWritten: 0,
        r2ClassA: 0,
        r2ClassB: 0,
        rooms: new Set(periodic.map((row) => row.dimensions.name)).size
    };
    for (const { dimensions, sum } of invocations) {
        if (dimensions.type === 'alarm') usage.alarmRuns += sum.requests;
        // Messages to a room that may hibernate. Billed 20 to one request.
        else if (dimensions.type === 'hibernation')
            usage.wsMessages += sum.requests;
        else usage.httpRequests += sum.requests;
    }
    for (const { sum } of periodic) {
        usage.durationGbSeconds += sum.duration;
        usage.rowsRead += sum.rowsRead;
        usage.rowsWritten += sum.rowsWritten;
        usage.wsMessages += sum.inboundWebsocketMsgCount;
    }
    for (const { dimensions, sum } of objects) {
        if (CLASS_A.has(dimensions.actionType)) usage.r2ClassA += sum.requests;
        else if (CLASS_B.has(dimensions.actionType))
            usage.r2ClassB += sum.requests;
        else if (!FREE.has(dimensions.actionType))
            throw new Error(`Unknown R2 action ${dimensions.actionType}`);
    }
    return usage;
}

export class CloudflareBilling {
    constructor({ accountId, token, fetchImpl = fetch }) {
        if (!accountId || !token) {
            throw new Error(
                'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ANALYTICS_API_TOKEN are required'
            );
        }
        this.accountId = accountId;
        this.token = token;
        this.fetchImpl = fetchImpl;
    }

    async query(fields, variables) {
        const response = await this.fetchImpl(ENDPOINT, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                query: `query ($account: string!, $from: Time!, $to: Time!${Object.keys(
                    variables.strings ?? {}
                )
                    .map((name) => `, $${name}: string!`)
                    .join('')}) {
  viewer { accounts(filter: { accountTag: $account }) { ${fields} } }
}`,
                variables: {
                    account: this.accountId,
                    from: variables.from,
                    to: variables.to,
                    ...variables.strings
                }
            })
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || body.errors?.length) {
            const why = (body.errors ?? [])
                .map((error) => error.message)
                .join('; ');
            throw new Error(
                `Cloudflare analytics answered ${response.status}: ${why || 'no details'}`
            );
        }
        const account = body.data?.viewer?.accounts?.[0];
        if (!account) {
            throw new Error(
                'Cloudflare analytics returned no account: the token lacks Account Analytics → Read'
            );
        }
        for (const [name, rows] of Object.entries(account)) {
            if (rows.length >= PAGE) throw new Error(`${name}: too many rows`);
        }
        return account;
    }

    /** Usage of one font’s rooms in [from, to), both on a full minute. */
    async fontUsage({ assetId, script, bucket, from, to }) {
        const time = 'datetimeMinute_geq: $from, datetimeMinute_lt: $to';
        const account = await this.query(
            `invocations: durableObjectsInvocationsAdaptiveGroups(limit: ${PAGE}, filter: { scriptName: $script, name_like: $room, ${time} }) {
               dimensions { type } sum { requests } }
             periodic: durableObjectsPeriodicGroups(limit: ${PAGE}, filter: { name_like: $room, ${time} }) {
               dimensions { name } sum { duration rowsRead rowsWritten inboundWebsocketMsgCount } }
             objects: r2OperationsAdaptiveGroups(limit: ${PAGE}, filter: { bucketName: $bucket, objectName_like: $object, ${time} }) {
               dimensions { actionType } sum { requests } }`,
            {
                from,
                to,
                strings: {
                    script,
                    bucket,
                    room: `${assetId}%`,
                    // Not `room-ledger/`, which only staging keeps.
                    object: `font-assets/${assetId}/%`
                }
            }
        );
        return billedUsage(account);
    }

    /**
     * CPU of all given Workers per request the first one got from outside.
     * Workers don’t say for which font they ran. A Durable Object’s CPU is not
     * in it: Cloudflare bills those for duration, not for CPU.
     */
    async cpuMsPerRequest({ scripts, from, to }) {
        const names = Object.fromEntries(
            scripts.map((script, i) => [`script${i}`, script])
        );
        const account = await this.query(
            scripts
                .map(
                    (_, i) =>
                        `w${i}: workersInvocationsAdaptive(limit: ${PAGE}, filter: { scriptName: $script${i}, datetimeMinute_geq: $from, datetimeMinute_lt: $to }) { sum { requests cpuTimeUs } }`
                )
                .join('\n'),
            { from, to, strings: names }
        );
        const total = (rows, key) =>
            rows.reduce((sum, row) => sum + row.sum[key], 0);
        const requests = total(account.w0, 'requests');
        if (!requests) throw new Error(`${scripts[0]} got no requests`);
        const cpuUs = scripts.reduce(
            (sum, _, i) => sum + total(account[`w${i}`], 'cpuTimeUs'),
            0
        );
        return cpuUs / 1000 / requests;
    }
}
