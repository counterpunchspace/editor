// Edits the font doesn’t hold yet are committed before every save, export,
// close and replacement (pending-edits.ts), and a font is replaced only when
// its save really happened.

const { editedState, freshState } = require('./helpers/document-state');

function jqueryStub() {
    const chain = new Proxy(function () {}, {
        get: (_target, key) =>
            key === 'ready' ? (callback) => callback() : () => chain,
        apply: () => chain
    });
    return chain;
}

function dirtyFont(overrides = {}) {
    const font = {
        name: 'Mine',
        path: '/Mine.ufo',
        documentState: editedState(),
        folderSource: {},
        sourcePlugin: { getId: () => 'disk', getIcon: () => '' },
        isCloudBacked: () => false,
        syncJsonFromModel: jest.fn(),
        save: jest.fn(() => font.documentState.runSave(async () => true)),
        ...overrides
    };
    return font;
}

function useFont(font) {
    window.fontManager = {
        currentFont: font,
        openedFonts: new Map([['f', font]]),
        hasUnsyncedChanges: (f) => f.documentState.isUnsaved,
        shouldShowDirtyState: (f) => f.documentState.isUnsaved,
        hasAnyDirtyState: () => font.documentState.isUnsaved,
        updateDirtyIndicator: async () => {}
    };
}

/** A focused field committing on blur, with `text` typed into it. */
function typeInto(text, commit, type = 'input') {
    const field = document.createElement(type);
    document.body.append(field);
    field.addEventListener('blur', () => commit(field.value));
    field.focus();
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return field;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

let pendingEdits;

beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = '';
    global.$ = jqueryStub();
    window.windowRole = { isLinkedWindow: () => false };
    pendingEdits = require('../js/pending-edits');
});

afterEach(() => {
    for (const key of [
        'fontManager',
        'saveButton',
        'saveFontAs',
        'glyphCanvas',
        'fontInfoManager',
        'windowRole'
    ])
        delete window[key];
});

describe('PM-17: the focused field', () => {
    test('commits once and keeps focus and caret', async () => {
        const commit = jest.fn();
        const field = typeInto('typed', commit);
        field.setSelectionRange(2, 4);
        await pendingEdits.flushPendingEdits();
        await pendingEdits.flushPendingEdits();
        expect(commit.mock.calls).toEqual([['typed']]);
        expect(document.activeElement).toBe(field);
        expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4]);
    });

    test('is left alone when nothing was typed or an input method composes', async () => {
        const commit = jest.fn();
        const field = document.createElement('input');
        document.body.append(field);
        field.addEventListener('blur', commit);
        field.focus();
        await pendingEdits.flushPendingEdits();

        field.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        field.value = 'か';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await pendingEdits.flushPendingEdits();
        expect(commit).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(field);

        field.dispatchEvent(new Event('compositionend', { bubbles: true }));
        await pendingEdits.flushPendingEdits();
        expect(commit).toHaveBeenCalledTimes(1);
    });

    test('that refuses its text does not stop the save', async () => {
        const font = dirtyFont();
        useFont(font);
        require('../js/save-button');
        const field = typeInto('abc', () => {
            field.value = '100';
        });
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(font.save).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(field);
    });

    test('is in the font before Save looks for changes', async () => {
        const font = dirtyFont({ documentState: freshState() });
        useFont(font);
        require('../js/save-button');
        typeInto(
            'note',
            (value) => {
                font.note = value;
                font.documentState.noteChange();
            },
            'textarea'
        );
        font.save.mockImplementation(async () => {
            expect(font.note).toBe('note');
            await font.documentState.runSave(async () => true);
        });
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(font.save).toHaveBeenCalledTimes(1);
    });

    test('is asked about when the window closes', () => {
        const font = dirtyFont({ documentState: freshState() });
        useFont(font);
        require('../js/link-navigation').initLinkNavigationGuard();
        typeInto('note', () => font.documentState.noteChange());
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
    });

    test('is asked about when it writes to the font only later', () => {
        const font = dirtyFont({ documentState: freshState() });
        useFont(font);
        typeInto('note', () =>
            setTimeout(() => font.documentState.noteChange(), 0)
        );
        expect(pendingEdits.commitPendingEditsNow()).toBe(true);
        expect(pendingEdits.commitPendingEditsNow()).toBe(false);
    });

    test.each([
        ['a search box', { type: 'search' }, false],
        ['a search box by role', { role: 'searchbox' }, false],
        ['a field marked so', { 'data-no-font-edits': '' }, false],
        ['any other field', {}, true]
    ])('counts as unsaved on closing: %s', (_name, attributes, isUnsaved) => {
        const field = document.createElement('input');
        for (const [name, value] of Object.entries(attributes))
            field.setAttribute(name, value);
        document.body.append(field);
        field.focus();
        field.value = 'typed';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        expect(pendingEdits.commitPendingEditsNow()).toBe(isUnsaved);
    });

    test('keeps a window from reloading into an update', () => {
        const font = dirtyFont({ documentState: freshState() });
        useFont(font);
        require('../js/save-button');
        let activate;
        const shouldReloadForUpdate = jest.fn(() => false);
        jest.doMock('../js/app-update', () => ({
            isApplyingUpdate: () => false,
            onNewVersionActive: (callback) => (activate = callback),
            shouldReloadForUpdate
        }));
        require('../js/font-windows/update-reload');
        typeInto('note', () => font.documentState.noteChange());
        activate();
        expect(shouldReloadForUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ hasUnsavedWork: true })
        );
        jest.dontMock('../js/app-update');
    });
});

test('glyph names that other windows changed are settled before a save or a script', async () => {
    const settleNames = jest.fn();
    window.patchSyncEngine = {
        settleNames,
        beginTransaction: jest.fn(),
        setRecordingSuppressed: jest.fn()
    };
    await pendingEdits.flushPendingEdits();
    expect(settleNames).toHaveBeenCalledTimes(1);
    require('../js/python-ui-sync');
    await window.beforePythonExecution('1');
    expect(settleNames).toHaveBeenCalledTimes(2);
    delete window.patchSyncEngine;
});

test('a field commit that fails is reported by the next save, once', async () => {
    const font = dirtyFont();
    useFont(font);
    require('../js/save-button');
    const commit = Promise.reject(new Error('glyphs didn’t load'));
    // Left to the caller, and so to the `unhandledrejection` handlers.
    await expect(pendingEdits.trackPendingCommit(commit)).rejects.toThrow(
        'glyphs didn’t load'
    );
    expect(pendingEdits.commitPendingEditsNow()).toBe(true);
    expect(await window.saveButton.handleSave()).toBe('failed');
    expect(font.save).not.toHaveBeenCalled();
    expect(document.querySelector('.font-window-notice').textContent).toContain(
        'an edit didn’t get into the font (glyphs didn’t load)'
    );
    expect(pendingEdits.commitPendingEditsNow()).toBe(false);
    expect(await window.saveButton.handleSave()).toBe('saved');
});

test.each([
    ['a linked window', true, '“Rename Class” in the window “Linked 1” waits'],
    ['a main window', false, '“Rename Class” waits']
])(
    'a commit in %s that waits for an answer names the question',
    async (_name, isLinked, text) => {
        window.windowRole = {
            isLinkedWindow: () => isLinked,
            getRoleLabel: () => 'Linked 1'
        };
        const { showChoiceDialog } = require('../js/ui/confirm-dialog');
        const answered = showChoiceDialog('Rename Class', 'Update?', [
            { id: 'keep', label: 'Keep' }
        ]);
        void pendingEdits.trackPendingCommit(answered.then(() => {}));
        jest.useFakeTimers();
        try {
            const flush = pendingEdits.flushPendingEdits().catch((e) => e);
            await jest.advanceTimersByTimeAsync(10000);
            expect((await flush).message).toContain(text);
            document.querySelector('[data-choice="keep"]').click();
            await answered;
            await pendingEdits.flushPendingEdits();
        } finally {
            jest.useRealTimers();
        }
    }
);

test('PM-17: every kind of pending edit is flushed, in order', async () => {
    const order = [];
    const later = (name) => async () => {
        await Promise.resolve();
        order.push(name);
    };
    window.fontInfoManager = {
        flushPendingFeatureCodeCommit: () => order.push('features')
    };
    window.glyphCanvas = {
        flushPendingPropertyEdits: later('properties'),
        flushLiveKerningPreview: later('kerning'),
        editorTabs: { flushToFont: () => order.push('tabs') },
        outlineEditor: { flushPendingKeyboardPreviewCommit: later('nudges') }
    };
    typeInto('x', () => order.push('field'));
    await pendingEdits.flushPendingEdits();
    expect(order).toEqual([
        'field',
        'features',
        'properties',
        'kerning',
        'tabs',
        'nudges'
    ]);
});

describe('PM-14: saves from the Save button', () => {
    test('an edit made during a save is saved by the next Save', async () => {
        const font = dirtyFont();
        useFont(font);
        require('../js/save-button');
        let finish;
        font.save.mockImplementationOnce(
            () => new Promise((resolve) => (finish = resolve))
        );
        const first = window.saveButton.handleSave();
        await settle();
        const second = window.saveButton.handleSave();
        await settle();
        expect(font.save).toHaveBeenCalledTimes(1);
        finish();
        expect(await first).toBe('saved');
        expect(await second).toBe('saved');
        expect(font.save).toHaveBeenCalledTimes(2);
    });

    test('a linked window keeps an edit made while its main window saves', async () => {
        const font = dirtyFont();
        font.documentState.changes.requireFullSave();
        useFont(font);
        window.windowRole = { isLinkedWindow: () => true };
        const main = {
            windowRole: { isMainWindow: () => true },
            fontManager: {
                currentFont: { path: font.path, documentState: freshState() }
            },
            saveButton: {
                handleSave: async () => {
                    font.documentState.noteChange();
                    return 'saved';
                }
            }
        };
        Object.defineProperty(window, 'opener', {
            value: main,
            configurable: true
        });
        require('../js/save-button');
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(font.documentState.isUnsaved).toBe(true);
        expect(font.documentState.changes.isEmpty).toBe(false);
        Object.defineProperty(window, 'opener', {
            value: null,
            configurable: true
        });
    });
});

describe('PM-15: replacing the current font', () => {
    async function choose(action) {
        const allowed = pendingEdits.mayReplaceCurrentFont();
        await settle();
        document.querySelector(`[data-action="${action}"]`).click();
        return allowed;
    }

    test.each(['disk', 'github', 'memory'])(
        'a %s font saves in place, without Save As',
        async (pluginId) => {
            const font = dirtyFont({
                sourcePlugin: { getId: () => pluginId, getIcon: () => '' }
            });
            useFont(font);
            window.saveFontAs = jest.fn();
            require('../js/save-button');
            expect(await choose('save')).toBe(true);
            expect(font.save).toHaveBeenCalledTimes(1);
            expect(window.saveFontAs).not.toHaveBeenCalled();
        }
    );

    test('stops when the save fails, is cancelled or leaves changes', async () => {
        const font = dirtyFont();
        useFont(font);
        require('../js/save-button');
        font.save.mockRejectedValueOnce(new Error('disk full'));
        expect(await choose('save')).toBe(false);
        font.save.mockRejectedValueOnce(new DOMException('no', 'AbortError'));
        expect(await choose('save')).toBe(false);
        font.save.mockResolvedValueOnce(undefined); // edited meanwhile
        expect(await choose('save')).toBe(false);
        expect(await choose('cancel')).toBe(false);
        expect(await choose('discard')).toBe(true);
    });

    test.each([
        ['saved', true],
        ['cancelled', false],
        ['failed', false]
    ])('a font without a file: Save As %s', async (outcome, allowed) => {
        const font = dirtyFont({
            path: 'untitled.babelfont',
            folderSource: undefined
        });
        useFont(font);
        window.saveFontAs = jest.fn(async () => {
            if (outcome === 'saved')
                await font.documentState.runSave(async () => true);
            return outcome;
        });
        require('../js/save-button');
        expect(await choose('save')).toBe(allowed);
        expect(window.saveFontAs).toHaveBeenCalledTimes(1);
    });
});

describe('CT-140: replacing a cloud font that is still sending', () => {
    let status;

    beforeEach(() => {
        status = 'syncing';
        const font = dirtyFont({ isCloudBacked: () => true });
        useFont(font);
        window.cloudPlugin = {
            get connectionStatus() {
                return status;
            }
        };
    });

    afterEach(() => {
        delete window.cloudPlugin;
    });

    const dialog = () => document.querySelector('[data-action="discard"]');

    test('waits for the edit on its way instead of asking', async () => {
        const allowed = pendingEdits.mayReplaceCurrentFont();
        await settle();
        expect(dialog()).toBeNull();
        window.fontManager.currentFont.documentState.matchSource();
        expect(await allowed).toBe(true);
        expect(dialog()).toBeNull();
    });

    test('asks about text typed during the wait', async () => {
        const font = window.fontManager.currentFont;
        const allowed = pendingEdits.mayReplaceCurrentFont();
        await settle();
        const field = typeInto('typed late', () =>
            font.documentState.noteChange()
        );
        status = 'disconnected';
        font.documentState.matchSource();
        while (!dialog()) await settle();
        expect(document.activeElement).not.toBe(field);
        document.querySelector('[data-action="cancel"]').click();
        expect(await allowed).toBe(false);
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test('keeps a font opened during the wait', async () => {
        const allowed = pendingEdits.mayReplaceCurrentFont();
        await settle();
        window.fontManager.currentFont = dirtyFont({ path: '/Other.ufo' });
        expect(await allowed).toBe(false);
        expect(dialog()).toBeNull();
    });

    test.each([
        ['at once when offline', 'disconnected', 0],
        ['after a moment when the cloud doesn’t answer', 'syncing', 2000]
    ])('asks %s', async (_when, connection, delay) => {
        status = connection;
        const start = performance.now();
        const allowed = pendingEdits.mayReplaceCurrentFont();
        while (!dialog()) await settle();
        const waited = performance.now() - start;
        expect(waited).toBeGreaterThanOrEqual(delay);
        if (!delay) expect(waited).toBeLessThan(1000);
        dialog().click();
        expect(await allowed).toBe(true);
    });
});

describe('PM-15: Save As says how it ended', () => {
    let saveCurrentFontAs;
    let showSaveAsDialog;

    beforeEach(() => {
        saveCurrentFontAs = jest.fn(async () => {});
        jest.doMock('../js/font-files', () => ({
            saveCurrentFontAs,
            isPartiallyLoadedFont: () => false,
            syncEditorFileStateFromCurrentFont: jest.fn()
        }));
        jest.doMock('../js/filesystem-plugins/registry', () => ({
            pluginRegistry: {
                get: (id) =>
                    id === 'memory'
                        ? {
                              getId: () => 'memory',
                              getAdapter: () => ({
                                  fileExists: async () => false
                              })
                          }
                        : null
            }
        }));
        ({ showSaveAsDialog } = require('../js/font-windows/save-as-dialog'));
        useFont(dirtyFont());
    });

    afterEach(() => {
        jest.dontMock('../js/font-files');
        jest.dontMock('../js/filesystem-plugins/registry');
    });

    const click = (selector) => document.querySelector(selector).click();

    test('saved', async () => {
        const saving = showSaveAsDialog({ destination: 'browser' });
        click('[data-go]');
        expect(await saving).toBe('saved');
        expect(document.querySelector('.font-window-save-as')).toBeNull();
    });

    test('cancelled, and failed when the last attempt failed', async () => {
        const cancelled = showSaveAsDialog({ destination: 'browser' });
        expect(showSaveAsDialog()).toBe(cancelled);
        click('[data-close]');
        expect(await cancelled).toBe('cancelled');

        saveCurrentFontAs.mockRejectedValueOnce(new Error('full'));
        const failed = showSaveAsDialog({ destination: 'browser' });
        click('[data-go]');
        await settle();
        click('[data-close]');
        expect(await failed).toBe('failed');
    });

    test('a dialog closed while saving waits for the save', async () => {
        let finish;
        saveCurrentFontAs.mockImplementationOnce(
            () => new Promise((resolve) => (finish = resolve))
        );
        const outcome = jest.fn();
        const saving = showSaveAsDialog({ destination: 'browser' }).then(
            outcome
        );
        click('[data-go]');
        await settle();
        click('[data-close]');
        await settle();
        expect(outcome).not.toHaveBeenCalled();
        finish();
        await saving;
        expect(outcome).toHaveBeenCalledWith('saved');
    });
});

describe('contextual positioning nudges', () => {
    /** The real controller, with an arrow-key move waiting for its delay. */
    function nudged(order) {
        const {
            ContextualPositioningController
        } = require('../js/glyph-canvas/contextual-positioning');
        const controller = Object.create(
            ContextualPositioningController.prototype
        );
        const change = {
            ruleId: 'r1',
            slot: 0,
            stationId: 's1',
            written: [0, 0, 0, 0],
            shaped: [0, 0, 0, 0],
            target: [0, 10, 0, 0]
        };
        const edits = [];
        Object.defineProperties(controller, {
            interaction: {
                value: { kind: 'nudging', change, timer: 0 },
                writable: true
            },
            selection: { value: { kind: 'none' } },
            rules: { value: { rules: [] } },
            font: {
                value: {
                    editPositioningRule: (edit) => {
                        order.push('rule');
                        edits.push(edit);
                    }
                }
            },
            scheduleUi: { value: () => {} },
            refreshPanel: { value: () => {} }
        });
        return { controller, edits };
    }

    test.each(['flushPendingEdits', 'commitPendingEditsNow'])(
        'are written by %s, once and after typed feature code',
        async (flush) => {
            const order = [];
            const { controller, edits } = nudged(order);
            window.fontInfoManager = {
                flushPendingFeatureCodeCommit: () => order.push('code')
            };
            window.glyphCanvas = { contextualPositioning: controller };
            await pendingEdits[flush]();
            await pendingEdits[flush]();
            clearTimeout(controller.interaction.timer);
            expect(order).toEqual(['code', 'rule', 'code']);
            expect(edits[0]).toMatchObject({
                op: 'setValue',
                ruleId: 'r1',
                value: { amounts: [null, 10, null, null] }
            });
        }
    );
});
