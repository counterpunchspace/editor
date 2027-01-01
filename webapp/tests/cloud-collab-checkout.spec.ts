import { test, expect } from '@playwright/test';
import {
    LOCAL_WEBSITE_ORIGIN,
    bootstrapCloudCollabSession,
    cleanupCloudCollabUsers
} from './helpers/cloud-collab-session';

/**
 * Stripe itself must accept every checkout of a new user, who has no address yet. The
 * website's own tests use a fake Stripe, which once took what the real one refuses.
 */
const CHECKOUTS = {
    '/api/subscription/checkout': {
        billingPeriod: 'monthly',
        productId: 'basic',
        country: 'DEU',
        // Nothing is charged here. A wrong price would only have to be confirmed later.
        shownCents: 1000,
        shownTotalCents: 1190
    },
    '/api/patrons/checkout': { tier: 'patron', amountCents: 2000 },
    '/api/billing/payment-method': {}
};

test('Stripe opens every checkout for a new user', async ({ request }) => {
    test.skip(
        process.env.CLOUD_COLLAB_REMOTE !== '1',
        'The local website has no Stripe key'
    );
    test.setTimeout(120000);
    const runId = `checkout-${Date.now().toString(36)}`;
    const emails: string[] = [];
    try {
        for (const [index, [path, data]] of Object.entries(
            CHECKOUTS
        ).entries()) {
            // Each as somebody else, so none finds the customer of another.
            const email = `e2e-${runId}-${index}@counterpunch.test`;
            emails.push(email);
            const { sessionToken } = await bootstrapCloudCollabSession(
                request,
                email,
                'owner'
            );
            const response = await request.post(
                `${LOCAL_WEBSITE_ORIGIN}${path}`,
                {
                    data,
                    headers: {
                        Cookie: `session=${sessionToken}`,
                        Origin: LOCAL_WEBSITE_ORIGIN
                    },
                    failOnStatusCode: false
                }
            );
            const answer = await response.text();
            expect.soft(response.status(), `${path}: ${answer}`).toBe(200);
            expect.soft(answer, path).toContain('https://checkout.stripe.com/');
        }
    } finally {
        await cleanupCloudCollabUsers(request, emails);
    }
});
