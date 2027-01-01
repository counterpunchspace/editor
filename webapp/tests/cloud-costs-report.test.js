/**
 * @jest-environment node
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Jest does not load .mjs here, so a child process runs the code.
function run(source) {
    const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', source],
        { cwd: path.resolve(__dirname, '../scripts'), encoding: 'utf8' }
    );
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout);
}

const answer = {
    invocations: [
        { dimensions: { type: 'http' }, sum: { requests: 100 } },
        { dimensions: { type: 'hibernation' }, sum: { requests: 40 } },
        { dimensions: { type: 'alarm' }, sum: { requests: 3 } }
    ],
    periodic: [
        {
            dimensions: { name: 'A:font-core' },
            sum: {
                duration: 1.5,
                rowsRead: 200,
                rowsWritten: 60,
                inboundWebsocketMsgCount: 0
            }
        },
        {
            dimensions: { name: 'A:glyph:1' },
            sum: {
                duration: 0.5,
                rowsRead: 100,
                rowsWritten: 40,
                inboundWebsocketMsgCount: 20
            }
        }
    ],
    objects: [
        { dimensions: { actionType: 'PutObject' }, sum: { requests: 10 } },
        { dimensions: { actionType: 'HeadObject' }, sum: { requests: 4 } },
        { dimensions: { actionType: 'GetObject' }, sum: { requests: 6 } },
        { dimensions: { actionType: 'DeleteObject' }, sum: { requests: 9 } }
    ]
};

describe('what Cloudflare billed for a font', () => {
    test('sorts the analytics rows into billed items', () => {
        expect(
            run(`import { billedUsage } from './cloudflare-billing.mjs';
                 console.log(JSON.stringify(billedUsage(${JSON.stringify(answer)})));`)
        ).toEqual({
            httpRequests: 100,
            wsMessages: 60,
            alarmRuns: 3,
            durationGbSeconds: 2,
            rowsRead: 300,
            rowsWritten: 100,
            r2ClassA: 10,
            r2ClassB: 10,
            rooms: 2
        });
    });

    test('an unknown R2 action, an error or a missing permission stops it', () => {
        const messages = run(`
            import { billedUsage, CloudflareBilling } from './cloudflare-billing.mjs';
            const messages = [];
            const note = (error) => messages.push(error.message);
            try {
                billedUsage({ invocations: [], periodic: [], objects: [
                    { dimensions: { actionType: 'NewThing' }, sum: { requests: 1 } }] });
            } catch (error) { note(error); }
            const answers = [
                { errors: [{ message: 'not authorized for that account' }] },
                { data: { viewer: { accounts: [] } } }
            ];
            for (const body of answers) {
                const billing = new CloudflareBilling({ accountId: 'a', token: 't',
                    fetchImpl: async () => Response.json(body) });
                await billing.fontUsage({ assetId: 'A', script: 's', bucket: 'b',
                    from: '2027-01-01T00:00:00Z', to: '2027-01-01T01:00:00Z' }).catch(note);
            }
            console.log(JSON.stringify(messages));`);
        expect(messages[0]).toContain('NewThing');
        expect(messages[1]).toContain('not authorized');
        expect(messages[2]).toContain('Account Analytics');
    });

    test('has settled when only the sampled requests still differ', () => {
        // Two readings of 1 January 2027, of the same minutes.
        const before = {
            httpRequests: 459,
            wsMessages: 8,
            rowsRead: 2033,
            durationGbSeconds: 3.1467096320000008
        };
        const settledAfter = (change) =>
            run(`import { settled } from './cloud-costs-report.mjs';
                 const before = ${JSON.stringify(before)};
                 console.log(settled({ A: before }, { A: { ...before, ...${JSON.stringify(change)} } }));`);
        expect(
            settledAfter({
                httpRequests: 466,
                wsMessages: 9,
                durationGbSeconds: 3.146709632
            })
        ).toBe(true);
        expect(settledAfter({ httpRequests: 490 })).toBe(false);
        expect(settledAfter({ rowsRead: 2034 })).toBe(false);
        expect(settledAfter({ durationGbSeconds: 3.15 })).toBe(false);
    });

    test('divides by edits, hours and openings, and refuses a short run', () => {
        const workerRequests = { total: 50, preflights: 5, byType: {} };
        const fonts = [
            {
                id: 'light',
                assetId: 'A',
                editsPerHour: 400,
                watchers: 0,
                edits: 50,
                workerRequests
            },
            { id: 'connected', assetId: 'B', minutes: 30, workerRequests },
            { id: 'opened', assetId: 'C', opens: 5, workerRequests }
        ];
        const plan = {
            from: '2027-01-01T00:00:00.000Z',
            to: '2027-01-01T00:25:00.000Z',
            editMinutes: 10,
            settleMinutes: 12,
            fonts
        };
        const report = run(`
            import { billedUsage } from './cloudflare-billing.mjs';
            import { buildReport } from './cloud-costs-report.mjs';
            const billed = billedUsage(${JSON.stringify(answer)});
            const plan = ${JSON.stringify(plan)};
            let short = '';
            try { buildReport({ ...plan, settleMinutes: 3 }, {}, 1); }
            catch (error) { short = error.message; }
            console.log(JSON.stringify({ short, ...buildReport(plan, { A: billed, B: billed, C: billed }, 2) }));`);
        expect(report.short).toContain('too short');
        expect(report.date).toBe('2027-01-01');
        expect(report.edits).toEqual([
            {
                editsPerHour: 400,
                watchers: 0,
                edits: 50,
                usage: {
                    // 100 requests, 3 alarms, 60 messages as 3 requests
                    doRequests: 2.12,
                    workerRequests: 1,
                    durationGbSeconds: 0.04,
                    // 100 rows ÷ 50, and the later delete of the edit’s row
                    rowsWritten: 3,
                    rowsRead: 6,
                    r2ClassA: 0.2,
                    r2ClassB: 0.2,
                    cpuMs: 2
                }
            }
        ]);
        expect(report.connectedHour.rowsWritten).toBe(200);
        expect(report.opening.rowsWritten).toBe(20);
    });
});
