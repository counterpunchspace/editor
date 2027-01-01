import { type Page } from '@playwright/test';
import {
    LOCAL_ROOM_ORIGIN,
    LOCAL_WEBSITE_ORIGIN
} from './cloud-collab-session';

/**
 * Counts what the pages send to a Worker from outside. Each of these is billed
 * as one Worker request: an HTTP request, the preflight the browser sends
 * before it, and the upgrade that opens a WebSocket. WebSocket messages,
 * service-binding calls (validator, compactor), calls from a Worker to a
 * Durable Object and alarms are not:
 * https://developers.cloudflare.com/workers/platform/pricing/ (read 31 Dec
 * 2026). The website’s /api routes are Pages Functions, billed the same way.
 * Not seen here: a deployed room also reports each compaction to the website,
 * one more request (0.03 per edit here, $0.01 per 1M edits).
 */
export class WorkerRequestCounter {
    private byType: Record<string, number> = {};
    private preflightCount = 0;

    async watch(page: Page): Promise<void> {
        const session = await page.context().newCDPSession(page);
        // Playwright’s own request events leave the preflights out. Chrome
        // gives them the type “Other” here and names them in the initiator.
        session.on('Network.requestWillBeSent', ({ request, initiator }) =>
            this.add(request.url, initiator.type === 'preflight')
        );
        session.on('Network.webSocketCreated', ({ url }) => this.add(url));
        await session.send('Network.enable');
    }

    private add(requestUrl: string, preflight = false): void {
        const { host, pathname } = new URL(requestUrl);
        let type: string;
        if (host === new URL(LOCAL_ROOM_ORIGIN).host) {
            // Only tests call these; an alarm starts a compaction otherwise.
            if (/^\/room\/[^/]+\/(internal|control)\b/.test(pathname)) return;
            type =
                /^\/room\/[^/]+\/shards\/([^/]+)/.exec(pathname)?.[1] ?? 'hub';
        } else if (
            host === new URL(LOCAL_WEBSITE_ORIGIN).host &&
            pathname.startsWith('/api/') &&
            !pathname.startsWith('/api/dev/')
        ) {
            type = 'website';
        } else {
            return;
        }
        this.byType[type] = (this.byType[type] ?? 0) + 1;
        if (preflight) this.preflightCount += 1;
    }

    reset(): void {
        this.byType = {};
        this.preflightCount = 0;
    }

    /** Requests so far, by the type of room they ask for. */
    read(): {
        total: number;
        preflights: number;
        byType: Record<string, number>;
    } {
        return {
            total: Object.values(this.byType).reduce((sum, n) => sum + n, 0),
            preflights: this.preflightCount,
            byType: { ...this.byType }
        };
    }
}
