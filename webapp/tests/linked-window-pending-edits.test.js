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
const {
    commitPendingEditsNow,
    flushPendingEdits,
    mayReplaceCurrentFont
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
        document.querySelector('.font-window-notice')?.remove();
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
        jest.useFakeTimers();
        try {
            const outcome = window.saveButton.handleSave();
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
