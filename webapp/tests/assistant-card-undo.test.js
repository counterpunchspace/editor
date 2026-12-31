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
            undoHistoryItem: jest.fn(() => ({}))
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
    });

    test('undoes nothing when the changes have no history item', () => {
        expect(undoCard(null)).toMatchObject({ applied: true, undone: false });
        expect(engine.undoHistoryItem).not.toHaveBeenCalled();
    });
});
