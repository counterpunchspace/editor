jest.mock('tippy.js', () => ({
    __esModule: true,
    default: jest.fn()
}));
jest.mock('tippy.js/dist/tippy.css', () => ({}), { virtual: true });

describe('Undo on the card of applied Assistant changes', () => {
    let assistant;
    let engine;

    beforeEach(() => {
        document.body.innerHTML = `
            <textarea id="assistant-prompt"></textarea>
            <button id="assistant-send-btn"></button>
            <div id="assistant-messages"></div>
            <div id="assistant-chat-container"></div>
            <div id="assistant-login-container"></div>
            <div id="assistant-subscription-container"></div>
        `;
        window.authManager = {
            checkAuthStatus: jest.fn().mockResolvedValue(null),
            subscription: null,
            onAuthStateChanged: null
        };
        engine = {
            canUndo: jest.fn(() => true),
            undo: jest.fn(() => ({})),
            undoHistoryItem: jest.fn(() => ({})),
            whyItemStays: jest.fn(() => null)
        };
        window.patchSyncEngine = engine;
        const AIAssistant = require('../js/ai-assistant').default;
        assistant = new AIAssistant();
        jest.spyOn(
            assistant,
            'refreshLiveEditorAfterFontDiffApply'
        ).mockImplementation(() => {});
    });
    afterEach(() => {
        delete window.patchSyncEngine;
        document
            .querySelectorAll('.font-window-notice')
            .forEach((notice) => notice.remove());
        jest.restoreAllMocks();
    });

    function undoCard(historyItemId) {
        const item = { diff: { glyphs: [] } };
        assistant.attachUndoAndReapplyHandlers(
            { notifyItemUpdated: jest.fn() },
            [{ entry: {}, item }],
            'Assistant changes',
            historyItemId
        );
        item.onUndo();
        expect(engine.undo).not.toHaveBeenCalled();
        return item;
    }
    const notices = () =>
        [
            ...document.querySelectorAll(
                '.font-window-notice > span:first-child'
            )
        ].map(({ textContent }) => textContent);

    test.each([
        [
            'changed-since',
            'Undo didn’t run: you changed the same parts of the font after these changes. Undo your later changes first. Nothing was changed.'
        ],
        [
            'gone',
            'Undo didn’t run: these changes are no longer in the history. Nothing was changed.'
        ],
        ['undone', 'Undo didn’t run: these changes are undone already.']
    ])('says why nothing was undone: %s', (reason, message) => {
        engine.undoHistoryItem.mockReturnValue(null);
        engine.whyItemStays.mockReturnValue(reason);
        const { undone } = undoCard('mine');
        expect(notices()).toEqual([message]);
        expect(undone).toBe(reason === 'undone');
    });

    test('undoes the changes of the card', () => {
        expect(undoCard('mine')).toMatchObject({
            applied: false,
            undone: true
        });
        expect(engine.undoHistoryItem).toHaveBeenCalledWith('mine');
    });

    test('undoes nothing else when those can’t be undone', () => {
        engine.undoHistoryItem.mockReturnValue(null);
        expect(undoCard('mine')).toMatchObject({
            applied: true,
            undone: false
        });
        // The engine told of it.
        expect(notices()).toEqual([]);
    });

    test('undoes nothing when the changes have no history item', () => {
        expect(undoCard(null)).toMatchObject({ applied: true, undone: false });
        expect(engine.undoHistoryItem).not.toHaveBeenCalled();
        expect(notices()).toHaveLength(1);
    });
});
