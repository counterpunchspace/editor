// A linked window waits until its main window has every edit it sent
// (CT-90, CT-91), before the main window saves.

const { makeWindowPair } = require('./helpers/linked-window-pair');

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('waiting until main has all this window sent', () => {
    const previousRole = window.windowRole;
    let pair = null;
    let received;

    beforeEach(() => {
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        received = [];
    });

    afterEach(() => {
        pair.destroy();
        window.windowRole = previousRole;
    });

    test('ends after the edits before it were applied', async () => {
        pair = makeWindowPair({ onMainEdit: () => received.push('edit') });
        pair.edit();
        pair.edit();
        const wait = pair.linked
            .waitUntilMainHasAllSent(pair.main)
            .then((isReceived) => received.push(isReceived));
        expect(received).toEqual([]);
        await wait;
        expect(received).toEqual(['edit', 'edit', true]);
    });

    test('takes no other heartbeat for the answer', async () => {
        pair = makeWindowPair({ onMainEdit: () => received.push('edit') });
        // Main reads nothing yet: the edit and the ping wait in its channel.
        const { _channel: channel } = pair.main;
        const read = channel.onmessage;
        const unread = [];
        channel.onmessage = (event) => unread.push(event);
        // Main’s answers to another window’s ping and to a plain one.
        pair.main._sendMainHeartbeat();
        pair.edit();
        const wait = pair.linked
            .waitUntilMainHasAllSent(pair.main)
            .then((isReceived) => received.push(isReceived));
        pair.main._sendMainHeartbeat();
        pair.main._handleMessage({
            type: 'main-ping',
            windowId: 'another',
            sessionId: 'main'
        });
        await settle();
        expect(received).toEqual([]);

        unread.forEach(read);
        await wait;
        expect(received).toEqual(['edit', true]);
    });

    test('goes on while an edit waits for its glyph to be loaded', async () => {
        let isLoaded = false;
        pair = makeWindowPair({
            onMainEdit: () => received.push('edit'),
            mainBridge: { hasDocumentInstance: () => isLoaded }
        });
        pair.edit('glyph:id-a');
        const wait = pair.linked
            .waitUntilMainHasAllSent(pair.main)
            .then((isReceived) => received.push(isReceived));
        await settle();
        expect(pair.main.heldUntilLoadedCount('glyph:id-a')).toBe(1);
        expect(received).toEqual([]);

        isLoaded = true;
        pair.main.drainDeltasHeldUntilLoaded();
        await wait;
        expect(received).toEqual(['edit', true]);
    });

    test('ends without them when main closes the font', async () => {
        pair = makeWindowPair();
        pair.main._channel.onmessage = null;
        const wait = pair.linked.waitUntilMainHasAllSent(pair.main);
        pair.main.destroy();
        expect(await wait).toBe(false);
        expect(await pair.linked.waitUntilMainHasAllSent(undefined)).toBe(
            false
        );
    });
});
