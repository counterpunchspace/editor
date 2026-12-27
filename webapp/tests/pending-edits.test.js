// Edits the font doesn’t hold yet are committed before every save, export,
// close and replacement (pending-edits.ts), and a font is replaced only when
// its save really happened.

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
        changeVersion: 0,
        hasUnsavedChanges: true,
        folderSource: {},
        sourcePlugin: { getId: () => 'disk', getIcon: () => '' },
        isCloudBacked: () => false,
        syncJsonFromModel: jest.fn(),
        save: jest.fn(async () => {
            font.hasUnsavedChanges = false;
        }),
        ...overrides
    };
    return font;
}

function useFont(font) {
    window.fontManager = {
        currentFont: font,
        openedFonts: new Map([['f', font]]),
        hasUnsyncedChanges: (f) => f.hasUnsavedChanges,
        shouldShowDirtyState: (f) => f.hasUnsavedChanges,
        hasAnyDirtyState: () => font.hasUnsavedChanges,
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
        const font = dirtyFont({ hasUnsavedChanges: false });
        useFont(font);
        require('../js/save-button');
        typeInto(
            'note',
            (value) => {
                font.note = value;
                font.hasUnsavedChanges = true;
            },
            'textarea'
        );
        font.save.mockImplementation(async () => {
            expect(font.note).toBe('note');
            font.hasUnsavedChanges = false;
        });
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(font.save).toHaveBeenCalledTimes(1);
    });

    test('is asked about when the window closes', () => {
        const font = dirtyFont({ hasUnsavedChanges: false });
        useFont(font);
        require('../js/link-navigation').initLinkNavigationGuard();
        typeInto('note', () => (font.hasUnsavedChanges = true));
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
    });

    test('keeps a window from reloading into an update', () => {
        const font = dirtyFont({ hasUnsavedChanges: false });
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
        typeInto('note', () => (font.hasUnsavedChanges = true));
        activate();
        expect(shouldReloadForUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ hasUnsavedWork: true })
        );
        jest.dontMock('../js/app-update');
    });
});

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
