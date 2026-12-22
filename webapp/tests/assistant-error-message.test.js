jest.mock('tippy.js', () => ({
    __esModule: true,
    default: jest.fn()
}));
jest.mock('tippy.js/dist/tippy.css', () => ({}), { virtual: true });

describe('assistantErrorMessage', () => {
    let assistantErrorMessage;

    beforeAll(() => {
        ({ assistantErrorMessage } = require('../js/ai-assistant'));
    });

    test('uses a string error as-is', () => {
        expect(
            assistantErrorMessage({ error: 'Insufficient credits' }, 402)
        ).toBe('Insufficient credits');
    });

    test('prefers the detailed message on 402 credit-exhaustion responses and localizes resetDateUtc when resetsAt is present', () => {
        const resetDateUtc = 'January 1, 2027 at 00:00 UTC';
        const detail = `Out of AI credits. You’ve used your free monthly AI credit. Open Settings → Account to subscribe — every paid plan includes a larger credit allowance and optional pay-as-you-go overage — or wait until your free credit resets on ${resetDateUtc}.`;
        expect(
            assistantErrorMessage(
                { error: 'Insufficient credits', message: detail },
                402
            )
        ).toBe(detail);
        expect(
            assistantErrorMessage({
                error: 'Insufficient credits',
                message: detail
            })
        ).toBe(detail);

        const resetsAt = '2027-01-01T00:00:00.000Z';
        const expectedLocal = new Intl.DateTimeFormat(undefined, {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZoneName: 'short'
        }).format(new Date(resetsAt));
        expect(
            assistantErrorMessage(
                {
                    error: 'Insufficient credits',
                    message: detail,
                    resetsAt,
                    resetDateUtc
                },
                402
            )
        ).toBe(detail.replace(resetDateUtc, expectedLocal));
    });

    test('reads the message from an OpenRouter-style error object', () => {
        const body = {
            error: { message: 'Missing Authentication header', code: 401 }
        };
        expect(assistantErrorMessage(body, 401)).toBe(
            'Missing Authentication header'
        );
    });

    test('falls back to a top-level message', () => {
        expect(
            assistantErrorMessage(
                { error: 'Internal server error', message: 'boom' },
                500
            )
        ).toBe('Internal server error');
        expect(assistantErrorMessage({ message: 'boom' }, 500)).toBe('boom');
    });

    test('never returns [object Object]', () => {
        expect(assistantErrorMessage({ error: { code: 500 } }, 500)).toBe(
            'Request failed (HTTP 500)'
        );
        expect(assistantErrorMessage(null)).toBe('Request failed');
        expect(
            assistantErrorMessage({ type: 'error' }, undefined, 'Stream error')
        ).toBe('Stream error');
    });
});
