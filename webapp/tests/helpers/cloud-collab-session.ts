import { type BrowserContext, type APIRequestContext } from '@playwright/test';

export const LOCAL_WEBSITE_ORIGIN =
    process.env.CLOUD_COLLAB_WEBSITE_URL || 'https://localhost:8788';
export const LOCAL_EDITOR_ORIGIN =
    process.env.CLOUD_E2E_EDITOR_URL || 'https://localhost:8000';
export const LOCAL_ROOM_ORIGIN =
    process.env.CLOUD_COLLAB_ROOM_URL || 'http://localhost:8787';

export function cloudCollabOperatorHeaders(): Record<string, string> {
    const token = process.env.E2E_OPERATOR_TOKEN || '';
    if (!token) {
        return {};
    }
    return { Authorization: `Bearer ${token}` };
}

/** Browser fetches that also send the session cookie. Authorization would hide that cookie. */
export function cloudCollabOperatorBrowserHeaders(): Record<string, string> {
    const token = process.env.E2E_OPERATOR_TOKEN || '';
    if (!token) {
        return {};
    }
    return { 'X-Counterpunch-E2E-Operator': token };
}

export type CloudCollabRole = 'owner' | 'invitee' | 'viewer';

export type CloudCollabUserSession = {
    role: CloudCollabRole;
    email: string;
    sessionToken: string;
    user: {
        id: string;
        email: string;
        name: string | null;
    };
};

function websiteUrl(): string {
    return process.env.CLOUD_COLLAB_WEBSITE_URL || LOCAL_WEBSITE_ORIGIN;
}

export function makeCloudCollabEmails(
    runId: string
): Record<CloudCollabRole, string> {
    return {
        owner: `e2e-${runId}-owner@counterpunch.test`,
        invitee: `e2e-${runId}-invitee@counterpunch.test`,
        viewer: `e2e-${runId}-viewer@counterpunch.test`
    };
}

export async function bootstrapCloudCollabSession(
    request: APIRequestContext,
    email: string,
    role: CloudCollabRole
): Promise<CloudCollabUserSession> {
    const response = await request.post(
        `${websiteUrl()}/api/dev/local-cloud-session`,
        {
            data: { email, name: `E2E ${role}` },
            headers: {
                Origin: LOCAL_EDITOR_ORIGIN,
                ...cloudCollabOperatorHeaders()
            },
            failOnStatusCode: false
        }
    );
    if (!response.ok()) {
        throw new Error(
            `local-cloud-session failed (${response.status()}): ${await response.text()}`
        );
    }
    const body = (await response.json()) as {
        sessionToken: string;
        user: CloudCollabUserSession['user'];
    };
    if (!body?.sessionToken || !body?.user?.id) {
        throw new Error(
            'local-cloud-session response missing sessionToken/user'
        );
    }
    return {
        role,
        email,
        sessionToken: body.sessionToken,
        user: body.user
    };
}

export async function attachCloudCollabCookies(
    context: BrowserContext,
    session: CloudCollabUserSession
): Promise<void> {
    if (LOCAL_WEBSITE_ORIGIN !== 'https://localhost:8788') {
        await context.addInitScript((origin) => {
            (window as any).__COUNTERPUNCH_LOCAL_WEBSITE_URL__ = origin;
        }, LOCAL_WEBSITE_ORIGIN);
    }
    await context.addCookies([
        {
            name: 'editor_session',
            value: session.sessionToken,
            url: LOCAL_EDITOR_ORIGIN,
            sameSite: 'Lax'
        },
        {
            name: 'session',
            value: session.sessionToken,
            url: websiteUrl(),
            sameSite: 'Lax'
        }
    ]);
}

export async function cleanupCloudCollabUsers(
    request: APIRequestContext,
    emails: string[],
    packages: string[] = []
): Promise<void> {
    if (!emails.length && !packages.length) {
        return;
    }
    const data: { emails?: string[]; packages?: string[] } = {};
    if (emails.length) {
        data.emails = emails;
    }
    if (packages.length) {
        data.packages = packages;
    }
    // A large font is purged over several calls; the website answers
    // `more: true` until every room is gone.
    for (let pass = 0; pass < 200; pass += 1) {
        if (!(await postCloudCollabCleanup(request, data))) {
            return;
        }
    }
    throw new Error('local-cloud-cleanup did not finish after 200 calls');
}

/** One cleanup call. Returns true while the website has more to purge. */
async function postCloudCollabCleanup(
    request: APIRequestContext,
    data: { emails?: string[]; packages?: string[] }
): Promise<boolean> {
    // Staging D1 and the edge drop connections now and then (ECONNRESET,
    // "D1_ERROR: Network connection lost"). Cleanup is idempotent.
    let response;
    for (let attempt = 1; ; attempt += 1) {
        try {
            response = await request.post(
                `${websiteUrl()}/api/dev/local-cloud-cleanup`,
                {
                    data,
                    headers: {
                        Origin: LOCAL_EDITOR_ORIGIN,
                        ...cloudCollabOperatorHeaders()
                    },
                    failOnStatusCode: false
                }
            );
        } catch (error) {
            if (attempt >= 3) throw error;
            await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
            continue;
        }
        if (response.status() < 500 || attempt >= 3) break;
        await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
    }
    if (!response.ok()) {
        const detail = await response.text();
        if (
            process.env.CLOUD_COLLAB_REMOTE === '1' ||
            response.status() !== 404
        ) {
            throw new Error(
                `local-cloud-cleanup failed (${response.status()}): ${detail}`
            );
        }
        console.warn(
            `local-cloud-cleanup failed (${response.status()}): ${detail}`
        );
        return false;
    }
    const body = (await response.json()) as {
        ok?: boolean;
        more?: boolean;
        leftovers?: Record<string, unknown>;
    };
    if (body.more) {
        return true;
    }
    const leftoverCount = body.leftovers
        ? Object.values(body.leftovers).reduce<number>((sum, value) => {
              if (typeof value === 'number') return sum + value;
              if (Array.isArray(value)) return sum + value.length;
              return sum;
          }, 0)
        : 0;
    if (body.ok === false || leftoverCount > 0) {
        throw new Error(
            `local-cloud-cleanup left data behind: ${JSON.stringify(body)}`
        );
    }
    return false;
}
