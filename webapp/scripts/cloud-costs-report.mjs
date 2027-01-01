#!/usr/bin/env node
/**
 * Turns a run of `tests/cloud-collab-costs.spec.ts` into usage per edit, per
 * hour connected and per opening, as Cloudflare counted it.
 *
 *   node scripts/cloud-costs-report.mjs test-results/cloud-costs-run.json \
 *        --out test-results/cloud-costs.json [--env staging]
 *
 * Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ANALYTICS_API_TOKEN. Prices are
 * not in here: the website’s `webapp/js/cloudflare-cost.js` has them, and its
 * `scripts/measured-costs.mjs` compares this report with the pricing page.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { CloudflareBilling } from './cloudflare-billing.mjs';

const MIN_EDIT_MINUTES = 10;
const MIN_SETTLE_MINUTES = 12;
/**
 * A room keeps the rows of a compaction until the next one deletes them, and a
 * deleted row is billed like a written one. This run ends before that.
 */
const LATER_DELETES_PER_EDIT = 1;

/** Billed usage ÷ `per`, with the requests from outside and their CPU. */
export function usagePer(per, billed, workerRequests, cpuMsPerRequest) {
    const round = (value) => Number((value / per).toPrecision(4));
    return {
        doRequests: round(
            billed.httpRequests + billed.alarmRuns + billed.wsMessages / 20
        ),
        workerRequests: round(workerRequests),
        durationGbSeconds: round(billed.durationGbSeconds),
        rowsWritten: round(billed.rowsWritten),
        rowsRead: round(billed.rowsRead),
        r2ClassA: round(billed.r2ClassA),
        r2ClassB: round(billed.r2ClassB),
        cpuMs: round(workerRequests * cpuMsPerRequest)
    };
}

export function buildReport(run, billedByAsset, cpuMsPerRequest) {
    if (
        run.editMinutes < MIN_EDIT_MINUTES ||
        run.settleMinutes < MIN_SETTLE_MINUTES
    ) {
        throw new Error('This run was too short to measure compaction');
    }
    const usage = (font, per) =>
        usagePer(
            per,
            billedByAsset[font.assetId],
            font.workerRequests.total,
            cpuMsPerRequest
        );
    const byId = Object.fromEntries(run.fonts.map((font) => [font.id, font]));
    return {
        date: run.to.slice(0, 10),
        from: run.from,
        to: run.to,
        cpuMsPerRequest: Number(cpuMsPerRequest.toPrecision(4)),
        edits: run.fonts
            .filter((font) => font.editsPerHour)
            .map((font) => {
                const perEdit = usage(font, font.edits);
                perEdit.rowsWritten += LATER_DELETES_PER_EDIT;
                return {
                    editsPerHour: font.editsPerHour,
                    watchers: font.watchers,
                    edits: font.edits,
                    usage: perEdit
                };
            }),
        connectedHour: usage(byId.connected, byId.connected.minutes / 60),
        opening: usage(byId.opened, byId.opened.opens)
    };
}

/** Every edit writes a row, so fewer rows mean the figures are still coming. */
function complete(run, billedByAsset) {
    return run.fonts.every((font) => {
        const billed = billedByAsset[font.assetId];
        return font.edits
            ? billed.rowsWritten >= font.edits && billed.httpRequests > 0
            : billed.httpRequests > 0;
    });
}

/**
 * Cloudflare estimates requests and messages from a sample, and two readings of
 * the same minutes differed by up to 1.5 %. Everything else is counted, and
 * equal once it has all arrived.
 */
const SAMPLED = { httpRequests: 0.03, wsMessages: 0.03 };

export function settled(before, after) {
    return Object.keys(after).every((assetId) =>
        Object.entries(after[assetId]).every(([name, value]) => {
            const change = Math.abs(value - before[assetId][name]);
            return name in SAMPLED
                ? change <= Math.max(2, value * SAMPLED[name])
                : change <= value * 1e-9;
        })
    );
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            out: { type: 'string' },
            env: { type: 'string', default: 'staging' }
        }
    });
    const run = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
    const billing = new CloudflareBilling({
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
        token: process.env.CLOUDFLARE_ANALYTICS_API_TOKEN
    });
    const { from, to } = run;
    const read = async () =>
        Object.fromEntries(
            await Promise.all(
                run.fonts.map(async ({ assetId }) => [
                    assetId,
                    await billing.fontUsage({
                        assetId,
                        script: `room-${values.env}`,
                        bucket: `fonts-room-state-${values.env}`,
                        from,
                        to
                    })
                ])
            )
        );
    // The figures arrive some minutes late.
    let billed = await read();
    for (let tries = 0; ; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 180_000));
        const again = await read();
        const same = settled(billed, again);
        billed = again;
        if (same && complete(run, billed)) break;
        if (tries === 8) {
            throw new Error(
                `Cloudflare’s figures did not settle: ${JSON.stringify(billed)}`
            );
        }
    }
    const report = {
        commit: process.env.GITHUB_SHA || null,
        ...buildReport(
            run,
            billed,
            await billing.cpuMsPerRequest({
                scripts: ['room', 'validator', 'compactor'].map(
                    (name) => `${name}-${values.env}`
                ),
                from,
                to
            })
        ),
        billed: Object.fromEntries(
            run.fonts.map(({ id, assetId }) => [id, billed[assetId]])
        )
    };
    console.log(JSON.stringify(report, null, 2));
    if (values.out) {
        fs.writeFileSync(values.out, JSON.stringify(report, null, 2));
    }
}

if (process.argv[1]?.endsWith('cloud-costs-report.mjs')) await main();
