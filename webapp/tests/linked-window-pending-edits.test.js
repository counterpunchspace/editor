// CT-91: text still being typed in a linked window belongs to the font. The
// main window has it committed and handed over before it saves, replaces,
// closes or hands on the font. Here `window` is the main window.

const { freshState } = require('./helpers/document-state');
const { makeWindowPair } = require('./helpers/linked-window-pair');

global.$ = new Proxy(function () {}, {
    get: (_target, key) =>
        key === 'ready' ? (callback) => callback() : () => global.$,
    apply: () => global.$
});
const { letGoOfClosedWindows } = require('../js/linked-windows');
const { messageToShow } = require('../js/missing-edits');
const { ReadOnlyFontError } = require('../js/patch-sync-engine.ts');
const {
    commitPendingEditsNow,
    flushPendingEdits,
    mayReplaceCurrentFont,
    requireNoKnownMissingEdits
} = require('../js/pending-edits');
require('../js/save-button');
require('../js/font-windows/font-window');
const { openLinkedEditorWindow } = require('../js/window-buttons');
const { initLinkNavigationGuard } = require('../js/link-navigation');

const MAIN = {
    isMainWindow: () => true,
    isLinkedWindow: () => false,
    getTitleSuffix: () => '(Main)',
    releaseLinkedOrdinal() {},
    sessionId: 'session',
    instanceId: 'main'
};
const KEYS = [
    'windowRole',
    'windowSync',
    'fontManager',
    'counterpunchWindows',
    'close',
    'open'
];

/** A linked window with `text` typed into a field and not committed. */
function makeLinkedWindow(pair, text) {
    let typed = text;
    const documentState = freshState();
    const commit = () => {
        if (typed === null) return;
        typed = null;
        documentState.noteChange();
        pair.edit();
    };
    return {
        closed: false,
        addEventListener() {},
        postMessage() {},
        windowRole: { isLinkedWindow: () => true, isMainWindow: () => false },
        windowSync: pair.linked,
        fontManager: { currentFont: { documentState } },
        type: (next) => (typed = next),
        saveButton: {
            commitPendingEdits: () => {
                commit();
                return false;
            },
            handPendingEditsToMain: async (main) => {
                commit();
                return pair.linked.waitUntilMainHasAllSent(main.windowSync);
            }
        }
    };
}

describe('CT-91: text typed in a linked window', () => {
    const previous = {};
    let pair;
    let linked;
    let font;
    let file;

    beforeAll(() => initLinkNavigationGuard());

    beforeEach(() => {
        for (const key of KEYS) previous[key] = window[key];
        window.windowRole = MAIN;
        const content = [];
        file = [];
        font = {
            name: 'Mine',
            path: '/Mine.ufo',
            folderSource: {},
            documentState: freshState(),
            isCloudBacked: () => false,
            sourcePlugin: { getId: () => 'disk', getIcon: () => '' },
            syncJsonFromModel() {},
            save: () =>
                font.documentState.runSave(async () => {
                    file = [...content];
                    return true;
                })
        };
        window.fontManager = {
            currentFont: font,
            hasUnsyncedChanges: (f) => f.documentState.isUnsaved,
            hasAnyDirtyState: () => font.documentState.isUnsaved,
            updateDirtyIndicator: async () => {}
        };
        pair = makeWindowPair({
            onMainEdit: () => {
                content.push('typed');
                font.documentState.noteChange();
            }
        });
        window.windowSync = pair.main;
        linked = makeLinkedWindow(pair, 'typed');
        window.open = () => linked;
        openLinkedEditorWindow({ url: 'linked', linkedOrdinal: 1 });
    });

    afterEach(() => {
        linked.closed = true;
        pair.destroy();
        for (const key of KEYS) window[key] = previous[key];
        for (const notice of document.querySelectorAll('.font-window-notice'))
            notice.remove();
    });

    test('is in the file when the main window saves', async () => {
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(file).toEqual(['typed']);
        expect(font.documentState.isUnsaved).toBe(false);
    });

    test('is asked about when the main window closes, then only if unsaved', async () => {
        const asks = () => {
            const event = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(event);
            return event.defaultPrevented;
        };
        expect(asks()).toBe(true);
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(file).toEqual(['typed']);
        expect(asks()).toBe(false);
    });

    test('is asked about before the font is replaced', async () => {
        const allowed = mayReplaceCurrentFont();
        await new Promise((resolve) => setTimeout(resolve, 20));
        document.querySelector('[data-action="cancel"]').click();
        expect(await allowed).toBe(false);
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test('keeps the font in its window at a hand-over', async () => {
        window.counterpunchWindows = {
            documentKey: 'doc',
            instance: 'me'
        };
        window.close = jest.fn();
        const channel = new BroadcastChannel('counterpunch-handover');
        const reply = await new Promise((resolve) => {
            channel.addEventListener('message', ({ data }) => {
                if (data.type === 'reply') resolve(data);
            });
            channel.postMessage({
                type: 'request',
                key: 'doc',
                instance: 'other'
            });
        });
        channel.close();
        expect(reply.ok).toBe(false);
        expect(window.close).not.toHaveBeenCalled();
    });

    test('fails the save when it doesn’t arrive, and says so', async () => {
        pair.main._channel.onmessage = null;
        const alsoTell = jest.fn();
        jest.useFakeTimers();
        try {
            const outcome = window.saveButton.handleSave(alsoTell);
            await jest.advanceTimersByTimeAsync(11000);
            expect(await outcome).toBe('failed');
        } finally {
            jest.useRealTimers();
        }
        expect(
            document.querySelector('.font-window-notice').textContent
        ).toContain(
            'Couldn’t save: a linked window’s latest edits didn’t arrive.'
        );
        // The linked window that asked for the save shows it, too.
        expect(alsoTell).toHaveBeenCalledWith(
            expect.stringContaining('latest edits didn’t arrive')
        );
    });

    test('that was sent but hasn’t arrived is asked about on closing', async () => {
        linked.type(null);
        const { _channel: channel } = pair.main;
        const read = channel.onmessage;
        const unread = [];
        channel.onmessage = (event) => unread.push(event);
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(font.documentState.isUnsaved).toBe(false);
        expect(commitPendingEditsNow()).toBe(true);

        unread.forEach(read);
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(commitPendingEditsNow()).toBe(false);
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test.each([
        ['never answers', () => new Promise(() => {})],
        [
            'breaks off',
            () =>
                new Promise((_resolve, reject) =>
                    setTimeout(() => reject(new Error('window gone')), 50)
                )
        ]
    ])(
        'arrives from a window that closes meanwhile and %s',
        async (_name, answer) => {
            linked.saveButton.handPendingEditsToMain = () => {
                setTimeout(() => {
                    pair.edit();
                    linked.closed = true;
                }, 20);
                return answer();
            };
            expect(await window.saveButton.handleSave()).toBe('saved');
            expect(file).toEqual(['typed']);
        }
    );

    test('fails the save while it waits for its glyph, also once its window is closed', async () => {
        pair.main._bridge.hasDocumentInstance = () => false;
        pair.main._bridge.glyphNameForId = () => 'X';
        pair.edit('glyph:id-X');
        await new Promise((resolve) => setTimeout(resolve, 5));
        linked.closed = true;
        expect(commitPendingEditsNow()).toBe(true);
        jest.useFakeTimers();
        try {
            const outcome = window.saveButton.handleSave();
            await jest.advanceTimersByTimeAsync(6000);
            expect(await outcome).toBe('failed');
        } finally {
            jest.useRealTimers();
        }
        expect(
            document.querySelector('.font-window-notice').textContent
        ).toContain('the glyph “X”');
        // The user knows now: the next save goes on, but closing still asks.
        font.documentState.noteChange();
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(font.documentState.isUnsaved).toBe(false);
        expect(commitPendingEditsNow()).toBe(true);
        // A hand-over goes on, too.
        expect(commitPendingEditsNow({ ignoreReported: true })).toBe(false);

        // The edit applies after all: the font has to be saved again.
        pair.main._bridge.hasDocumentInstance = () => true;
        pair.main.drainDeltasHeldUntilLoaded();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(font.documentState.isUnsaved).toBe(true);
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(file).toEqual(['typed']);
    });

    test('fails two overlapping saves alike', async () => {
        linked.type(null);
        pair.main._bridge.hasDocumentInstance = () => false;
        pair.edit('glyph:id-X');
        await new Promise((resolve) => setTimeout(resolve, 5));
        jest.useFakeTimers();
        try {
            const first = flushPendingEdits().catch((error) => error);
            await jest.advanceTimersByTimeAsync(300);
            const second = flushPendingEdits().catch((error) => error);
            // One that a linked window waits for, too.
            const other = pair.linked.waitUntilMainHasAllSent(pair.main);
            await jest.advanceTimersByTimeAsync(5300);
            messageToShow(await first);
            expect(await second).toBe(await first);
            expect((await first).message).toContain('hasn’t loaded');
            await jest.advanceTimersByTimeAsync(300);
            expect((await other).kind).toBe('incomplete');
        } finally {
            jest.useRealTimers();
        }
        await flushPendingEdits();
    });

    test('is reported until the user saw it', async () => {
        linked.type(null);
        pair.main._bridge.markDocumentBroken = () => {};
        pair.main._bridge.applyRemoteUpdate = () => {
            throw new Error('broken');
        };
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await expect(flushPendingEdits()).rejects.toThrow('apply an edit');
        expect(() => requireNoKnownMissingEdits()).toThrow('apply an edit');
        await flushPendingEdits().catch(messageToShow);
        await flushPendingEdits();
    });

    test('that was refused: Save says that nothing was written', async () => {
        linked.type(null);
        pair.main._bridge.applyRemoteUpdate = () => {
            throw new ReadOnlyFontError('You can only view it.', 'edit');
        };
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        const alsoTell = jest.fn();
        expect(await window.saveButton.handleSave(alsoTell)).toBe('failed');
        expect(await window.saveButton.handleSave(alsoTell)).toBe('failed');
        expect(alsoTell).toHaveBeenLastCalledWith(
            expect.stringContaining('Nothing was saved')
        );
        expect(file).toEqual([]);
    });

    test('is waited for when its window closed before the main window read it', async () => {
        linked.type(null);
        const { _channel: channel } = pair.main;
        const read = channel.onmessage;
        const unread = [];
        channel.onmessage = (event) => unread.push(event);
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        linked.closed = true;
        expect(commitPendingEditsNow()).toBe(true);
        const outcome = window.saveButton.handleSave();
        await new Promise((resolve) => setTimeout(resolve, 5));
        unread.forEach(read);
        expect(await outcome).toBe('saved');
        expect(file).toEqual(['typed']);
        expect(commitPendingEditsNow()).toBe(false);
        expect(window.linkedEditorWindows.has(linked)).toBe(false);
    });

    test('keeps its closed window only until the main window has read it', async () => {
        linked.type(null);
        const { _channel: channel } = pair.main;
        const read = channel.onmessage;
        const unread = [];
        channel.onmessage = (event) => unread.push(event);
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        linked.closed = true;
        letGoOfClosedWindows();
        expect(window.linkedEditorWindows.has(linked)).toBe(true);
        unread.forEach(read);
        await new Promise((resolve) => setTimeout(resolve, 5));
        letGoOfClosedWindows();
        expect(window.linkedEditorWindows.has(linked)).toBe(false);
    });

    test('in a window closed before the font was opened again is not waited for', async () => {
        linked.type(null);
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        linked.closed = true;
        pair.destroy();
        pair = makeWindowPair();
        window.windowSync = pair.main;
        expect(commitPendingEditsNow()).toBe(false);
    });

    test('that failed to apply is told in both windows, once', async () => {
        linked.type(null);
        linked.saveButton.tellMissingEdits = jest.fn();
        pair.main._bridge.markDocumentBroken = () => {};
        pair.main._bridge.applyRemoteUpdate = () => {
            throw new Error('broken');
        };
        pair.edit();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(await window.saveButton.handleSave()).toBe('failed');
        expect(linked.saveButton.tellMissingEdits).toHaveBeenCalledWith(
            expect.stringContaining('couldn’t apply an edit')
        );
        font.documentState.noteChange();
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(linked.saveButton.tellMissingEdits).toHaveBeenCalledTimes(1);
    });

    test('that fails to commit there fails the save here once', async () => {
        linked.saveButton.handPendingEditsToMain = jest
            .fn(async () => ({ kind: 'complete' }))
            .mockRejectedValueOnce(new Error('an edit didn’t get in'));
        expect(await window.saveButton.handleSave()).toBe('failed');
        expect(
            document.querySelector('.font-window-notice').textContent
        ).toContain('an edit didn’t get in');
        font.documentState.noteChange();
        expect(await window.saveButton.handleSave()).toBe('saved');
    });

    test('that never arrives leaves it to the user to replace the font', async () => {
        linked.saveButton.handPendingEditsToMain = async () => ({
            kind: 'incomplete',
            hint: 'Not today.',
            mayStillArrive: true
        });
        const allowed = mayReplaceCurrentFont();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(
            document.querySelector('.font-window-notice').textContent
        ).toContain('Not today.');
        document.querySelector('[data-action="discard"]').click();
        expect(await allowed).toBe(true);
    });

    test('of a window on an older version fails the save and says so', async () => {
        delete linked.saveButton.handPendingEditsToMain;
        expect(await window.saveButton.handleSave()).toBe('failed');
        expect(
            document.querySelector('.font-window-notice').textContent
        ).toContain('a linked window runs an older version of Counterpunch');
    });

    test('of another document, or in a closed window, is left alone', async () => {
        const commit = jest.spyOn(linked.saveButton, 'commitPendingEdits');
        const handOver = jest.spyOn(
            linked.saveButton,
            'handPendingEditsToMain'
        );
        linked.windowSync = { channelName: 'another-font' };
        expect(commitPendingEditsNow()).toBe(false);
        await flushPendingEdits();
        linked.windowSync = pair.linked;
        linked.closed = true;
        expect(commitPendingEditsNow()).toBe(false);
        await flushPendingEdits();
        expect(commit).not.toHaveBeenCalled();
        expect(handOver).not.toHaveBeenCalled();
    });

    test('is found in a window opened from a linked window', () => {
        const second = makeLinkedWindow(pair, 'typed');
        window.linkedEditorWindows.delete(linked);
        const main = {
            windowRole: MAIN,
            fontManager: { currentFont: { path: font.path } },
            linkedEditorWindows: new Set([linked])
        };
        window.windowRole = {
            ...MAIN,
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        Object.defineProperty(window, 'opener', {
            value: main,
            configurable: true
        });
        window.open = () => second;
        openLinkedEditorWindow({ url: 'linked', linkedOrdinal: 2 });
        Object.defineProperty(window, 'opener', {
            value: null,
            configurable: true
        });
        second.closed = true;
        expect([...main.linkedEditorWindows]).toEqual([linked, second]);
    });
});
