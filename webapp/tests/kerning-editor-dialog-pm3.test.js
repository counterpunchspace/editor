/**
 * Focused regression tests for KerningEditorDialog inline group rename (PM-3):
 * - Pressing Escape cancels inline rename without committing on blur and
 *   without closing the Kerning Editor modal.
 * - Pressing Enter commits once without double-firing on blur.
 */

jest.mock('../js/glyph-canvas/kerning-group-widget', () => {
    const actual = jest.requireActual(
        '../js/glyph-canvas/kerning-group-widget'
    );
    return {
        ...actual,
        commitKerningGroupRename: jest.fn(() => ({
            changed: true,
            updatedPairCount: 2
        }))
    };
});

const {
    commitKerningGroupRename
} = require('../js/glyph-canvas/kerning-group-widget');
const { KerningEditorDialog } = require('../js/kerning-editor-dialog');

describe('KerningEditorDialog inline rename (PM-3)', () => {
    let dialog;
    let font;

    beforeEach(() => {
        jest.clearAllMocks();
        document.body.innerHTML = `
            <div id="kerning-editor-modal" style="display: none;">
                <div id="kerning-editor-modal-content"></div>
                <button id="kerning-editor-close-btn"></button>
            </div>
        `;
        delete window.__modalEscapeRuntime;

        font = {
            stations: [
                {
                    id: 'M0',
                    name: { dflt: 'Regular' },
                    kerning: {},
                    kerning_rtl: {}
                }
            ],
            glyphs: [{ name: 'A' }, { name: 'Aacute' }],
            first_kern_groups: {},
            second_kern_groups: { A: ['A', 'Aacute'] },
            counterpunchManagesKerningGroups: false,
            planKerningPairCleanup: () => ({
                promotedCount: 0,
                removedRedundantCount: 0
            })
        };
        window.currentFontModel = font;
        window.fontManager = { currentFont: font };

        dialog = new KerningEditorDialog();
        dialog.open();
        // Switch to Groups view.
        const groupsTab = document.querySelector('[data-view="groups"]');
        groupsTab?.click();
    });

    afterEach(() => {
        if (dialog?.isOpen()) {
            dialog.close();
        }
        delete window.currentFontModel;
        delete window.fontManager;
        delete window.__modalEscapeRuntime;
        document.body.innerHTML = '';
    });

    test('Escape cancels inline rename without committing on blur and keeps modal open', () => {
        const renameBtn = document.querySelector(
            '[data-group-action="rename-group"]'
        );
        expect(renameBtn).not.toBeNull();
        renameBtn.click();

        const input = document.querySelector(
            '.kerning-editor-group-title input.kerning-editor-value-input'
        );
        expect(input).not.toBeNull();
        input.value = 'RenamedA';

        // Dispatch Escape with bubbles:true so document capture-phase modal-escape runs first.
        input.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
                cancelable: true
            })
        );
        // Simulate browser firing blur when input is removed/re-rendered.
        input.dispatchEvent(new FocusEvent('blur'));

        expect(commitKerningGroupRename).not.toHaveBeenCalled();
        expect(dialog.isOpen()).toBe(true);
    });

    test('Enter commits inline rename once without double-firing on blur', () => {
        const renameBtn = document.querySelector(
            '[data-group-action="rename-group"]'
        );
        expect(renameBtn).not.toBeNull();
        renameBtn.click();

        const input = document.querySelector(
            '.kerning-editor-group-title input.kerning-editor-value-input'
        );
        expect(input).not.toBeNull();
        input.value = 'NewGroupA';

        input.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Enter',
                bubbles: true,
                cancelable: true
            })
        );
        input.dispatchEvent(new FocusEvent('blur'));

        expect(commitKerningGroupRename).toHaveBeenCalledTimes(1);
        expect(commitKerningGroupRename).toHaveBeenCalledWith(
            font,
            'second',
            'A',
            'NewGroupA',
            expect.any(Function)
        );
        expect(dialog.isOpen()).toBe(true);
    });
});
