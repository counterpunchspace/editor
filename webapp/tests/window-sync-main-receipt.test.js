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
            hint: 'The font is read-only in the main window. Try again to go on without it.'
        });
    });

    /** Wait as a save does, which then tells the user what is missing. */
    const report = async () => {
        const result = await arrival();
        result.noteReported?.();
        return result.kind === 'incomplete' ? result.hint : result.kind;
    };

    test('an edit refused while read-only is reported once, and counts on closing until it applies', async () => {
        state.error = new ReadOnlyFontError('You can only view it.', 'edit');
        pair.edit();
        expect(await report()).toContain('read-only');
        expect(await report()).toBe('complete');
        expect(pair.main.lacksLinkedEdits()).toBe(true);
        pair.edit();
        expect(await report()).toContain('read-only');

        state.error = null;
        pair.main._replayAllRefusedLinkedPackets();
        expect(pair.main.lacksLinkedEdits()).toBe(false);
        expect(applied).toHaveLength(2);
    });

    test('each later edit of a glyph that failed is reported again', async () => {
        state.loaded.add('glyph:id-X').add('glyph:id-Y');
        state.error = new Error('broken');
        pair.edit('glyph:id-X');
        expect(await report()).toContain('the glyph “X”');
        state.error = null;
        pair.edit('glyph:id-X');
        pair.edit('glyph:id-Y');
        expect(await report()).toContain('the glyph “X”');
        expect(await report()).toBe('complete');
        expect(pair.main.lacksLinkedEdits(pair.linked)).toBe(false);
        expect(applied).toEqual(['glyph:id-Y']);
    });

    test('an edit that got lost before others is reported once', async () => {
        const { _channel: channel } = pair.linked;
        const post = channel.postMessage;
        channel.postMessage = () => {
            throw new Error('can’t be cloned');
        };
        pair.edit();
        await settle();
        channel.postMessage = post;
        pair.edit();
        expect(await report()).toContain('An edit got lost');
        expect(await report()).toBe('complete');
        expect(applied).toHaveLength(1);
    });

    test.each([
        [
            'never comes',
            () => (pair.main._channel.onmessage = null),
            'font-core'
        ],
        ['waits for a glyph that never loads', () => {}, 'glyph:id-X']
    ])(
        'an edit that %s is reported once, then saving goes on',
        async (_name, prepare, documentId) => {
            prepare();
            pair.edit(documentId);
            await settle();
            jest.useFakeTimers();
            try {
                const wait = report();
                await jest.advanceTimersByTimeAsync(6000);
                expect(await wait).toContain('the next try goes on without');
                expect(await report()).toBe('complete');
            } finally {
                jest.useRealTimers();
            }
        }
    );

    test('a window that lost its main window says to close or reload it', async () => {
        pair.main._channel.onmessage = null;
        pair.edit();
        pair.linked._mainLiveness = { kind: 'linked-detached' };
        jest.useFakeTimers();
        try {
            const wait = arrival();
            await jest.advanceTimersByTimeAsync(6000);
            expect((await wait).hint).toContain('close or reload');
        } finally {
            jest.useRealTimers();
        }
        const without = await pair.linked.waitUntilMainHasAllSent(undefined);
        expect(without.hint).toContain('close or reload');
    });

    test('an edit that failed to apply is reported once, then saving goes on', async () => {
        state.loaded.add('glyph:id-X');
        state.error = new Error('broken');
        pair.edit('glyph:id-X');
        const failed = {
            kind: 'incomplete',
            hint: expect.stringContaining('an edit of the glyph “X”')
        };
        // Nobody told the user yet.
        expect(await arrival()).toMatchObject(failed);
        const told = await arrival();
        expect(told).toMatchObject(failed);
        told.noteReported();
        expect(await arrival()).toEqual(COMPLETE);
    });
});
