// A linked window waits until its main window has every edit it sent
// (CT-90, CT-91), before the main window saves.

const { makeWindowPair } = require('./helpers/linked-window-pair');

const { ReadOnlyFontError } = require('../js/patch-sync-engine.ts');

const COMPLETE = { kind: 'complete' };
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
            .then((arrival) => received.push(arrival.kind));
        expect(received).toEqual([]);
        await wait;
        expect(received).toEqual(['edit', 'edit', 'complete']);
    });

    test('takes no other heartbeat for the answer', async () => {
        pair = makeWindowPair({ onMainEdit: () => received.push('edit') });
        // Main reads nothing yet: the edit waits in its channel.
        const { _channel: channel } = pair.main;
        const read = channel.onmessage;
        const unread = [];
        channel.onmessage = (event) => unread.push(event);
        // Main’s answers to another window’s ping and to a plain one.
        pair.main._sendMainHeartbeat();
        pair.edit();
        const wait = pair.linked
            .waitUntilMainHasAllSent(pair.main)
            .then((arrival) => received.push(arrival.kind));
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
        expect(received).toEqual(['edit', 'complete']);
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
            .then((arrival) => received.push(arrival.kind));
        await settle();
        expect(pair.main.heldUntilLoadedCount('glyph:id-a')).toBe(1);
        expect(received).toEqual([]);

        isLoaded = true;
        pair.main.drainDeltasHeldUntilLoaded();
        await wait;
        expect(received).toEqual(['edit', 'complete']);
    });

    test('ends without them when main closes the font', async () => {
        pair = makeWindowPair();
        pair.main._channel.onmessage = null;
        pair.edit();
        const wait = pair.linked.waitUntilMainHasAllSent(pair.main);
        pair.main.destroy();
        const { linked } = pair;
        for (const arrival of [
            await wait,
            await linked.waitUntilMainHasAllSent(pair.main),
            await linked.waitUntilMainHasAllSent(undefined)
        ])
            expect(arrival.kind).toBe('incomplete');
    });

    test('says when main is too old to tell', async () => {
        pair = makeWindowPair();
        expect(await pair.linked.waitUntilMainHasAllSent({})).toEqual({
            kind: 'old-main'
        });
    });

    test('ends without an edit that could not be sent', async () => {
        pair = makeWindowPair();
        pair.linked._channel.postMessage = () => {
            throw new Error('can’t be cloned');
        };
        pair.edit();
        const wait = pair.linked.waitUntilMainHasAllSent(pair.main);
        await settle();
        expect(pair.main.lacksLinkedEdits(pair.linked)).toBe(true);
        pair.main.destroy();
        expect((await wait).kind).toBe('incomplete');
    });
});

describe('edits main has received but not in its font', () => {
    const previousRole = window.windowRole;
    let pair;
    let applied;
    let state;

    beforeEach(() => {
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        applied = [];
        state = { loaded: new Set(), deleted: new Set(), error: null };
        pair = makeWindowPair({
            onMainEdit: (_update, _entries, _messages, documentId) => {
                if (state.error) throw state.error;
                applied.push(documentId);
            },
            mainBridge: {
                hasDocumentInstance: (id) => state.loaded.has(id),
                isDeletedGlyphDocument: (id) => state.deleted.has(id),
                glyphNameForId: (id) => id.replace('id-', ''),
                markDocumentBroken: () => {}
            }
        });
    });

    afterEach(() => {
        pair.destroy();
        window.windowRole = previousRole;
    });

    const arrival = () => pair.linked.waitUntilMainHasAllSent(pair.main);

    test('an edit of a deleted glyph blocks nothing, and applies if the glyph comes back', async () => {
        state.deleted.add('glyph:id-X');
        pair.edit('glyph:id-X');
        expect(await arrival()).toEqual(COMPLETE);
        expect(pair.main.lacksLinkedEdits(pair.linked)).toBe(false);
        expect(pair.main.heldUntilLoadedCount('glyph:id-X')).toBe(1);

        state.deleted.clear();
        expect(pair.main.lacksLinkedEdits(pair.linked)).toBe(true);
        state.loaded.add('glyph:id-X');
        pair.main.drainDeltasHeldUntilLoaded();
        expect(await arrival()).toEqual(COMPLETE);
        expect(applied).toEqual(['glyph:id-X']);
    });

    test('a glyph that never loads is named, whichever window asks', async () => {
        pair.edit('glyph:id-X');
        await settle();
        jest.useFakeTimers();
        try {
            const waits = [arrival(), pair.main.waitForHeldLinkedEdits()];
            await jest.advanceTimersByTimeAsync(6000);
            for (const wait of waits)
                expect(await wait).toMatchObject({
                    kind: 'incomplete',
                    hint: expect.stringContaining('the glyph “X”')
                });
        } finally {
            jest.useRealTimers();
        }
        expect(pair.main.lacksLinkedEdits()).toBe(true);
    });

    test('edits that came after the wait began don’t extend it', async () => {
        pair.edit('glyph:id-X');
        const wait = arrival();
        await settle();
        pair.edit('glyph:id-Y');
        await settle();
        state.loaded.add('glyph:id-X');
        pair.main.drainDeltasHeldUntilLoaded();
        expect(await wait).toEqual(COMPLETE);
        expect(pair.main.heldUntilLoadedCount('glyph:id-Y')).toBe(1);
    });

    test('an edit refused while read-only is reported as missing', async () => {
        state.error = new ReadOnlyFontError('You can only view it.', 'edit');
        pair.edit();
        expect(await arrival()).toMatchObject({
            kind: 'incomplete',
            hint: 'The font is read-only in the main window.'
        });
    });

    test('an edit that failed to apply is reported once, then saving goes on', async () => {
        state.loaded.add('glyph:id-X');
        state.error = new Error('broken');
        pair.edit('glyph:id-X');
        expect(await arrival()).toMatchObject({
            kind: 'incomplete',
            hint: expect.stringContaining('an edit of the glyph “X”')
        });
        expect(await arrival()).toEqual(COMPLETE);
    });
});
