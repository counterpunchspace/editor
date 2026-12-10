import { TextRunEditor } from '../js/glyph-canvas/textrun';
import APP_SETTINGS from '../js/settings';

function createTextRunEditor() {
    const featuresManager = {
        getFeatureString: () => '',
        getEnabledFeatures: () => ({})
    };
    const axesManager = {
        getVariationSettings: () => ({}),
        getVariationCoordinates: () => ({})
    };
    const editor = new TextRunEditor(featuresManager, axesManager);
    editor.textBuffer = 'AB';
    editor.cursorPosition = 2;
    editor.insertText = jest.fn((text) => {
        editor.textBuffer += text;
        editor.cursorPosition += text.length;
    });
    return editor;
}

function makeKeyEvent(code, key, extra = {}) {
    return {
        code,
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        preventDefault: jest.fn(),
        ...extra
    };
}

describe('TextRunEditor explicit state machines & cluster lookup (SY-2, SY-5)', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('orphan Space keyup while idle is a no-op and does not insert a space', () => {
        const editor = createTextRunEditor();
        const deactivate = jest.fn();
        editor.on('deactivatePreviewMode', deactivate);

        editor.handleKeyUp(makeKeyEvent('Space', ' '));

        expect(editor.insertText).not.toHaveBeenCalled();
        expect(deactivate).not.toHaveBeenCalled();
        expect(editor.spaceActivatedPreview).toBe(false);
    });

    test('quick Space tap inserts one space on keyup without activating preview', () => {
        const editor = createTextRunEditor();
        const activate = jest.fn();
        editor.on('activatePreviewMode', activate);

        editor.handleKeyDown(makeKeyEvent('Space', ' '));
        jest.advanceTimersByTime(50);
        editor.handleKeyUp(makeKeyEvent('Space', ' '));

        expect(editor.insertText).toHaveBeenCalledTimes(1);
        expect(editor.insertText).toHaveBeenCalledWith(' ');
        expect(activate).not.toHaveBeenCalled();
        expect(editor.spaceActivatedPreview).toBe(false);
    });

    test('held Space activates preview and releases cleanly without clobbering a rapid next press', () => {
        const editor = createTextRunEditor();
        const activate = jest.fn();
        const deactivate = jest.fn();
        editor.on('activatePreviewMode', activate);
        editor.on('deactivatePreviewMode', deactivate);

        editor.handleKeyDown(makeKeyEvent('Space', ' '));
        jest.advanceTimersByTime(
            APP_SETTINGS.OUTLINE_EDITOR.PREVIEW_MODE_DELAY
        );
        expect(activate).toHaveBeenCalledTimes(1);
        expect(editor.spaceActivatedPreview).toBe(true);

        editor.handleKeyUp(makeKeyEvent('Space', ' '));
        expect(deactivate).toHaveBeenCalledTimes(1);
        expect(editor.spaceActivatedPreview).toBe(false);
        expect(editor.insertText).not.toHaveBeenCalled();

        // Immediate next hold must not be clobbered by any stale 10ms reset timer.
        editor.handleKeyDown(makeKeyEvent('Space', ' '));
        jest.advanceTimersByTime(
            APP_SETTINGS.OUTLINE_EDITOR.PREVIEW_MODE_DELAY
        );
        expect(activate).toHaveBeenCalledTimes(2);
        expect(editor.spaceActivatedPreview).toBe(true);
    });

    test('typing another key while Space is held flushes space once and ignores Space keyup', () => {
        const editor = createTextRunEditor();
        const activate = jest.fn();
        editor.on('activatePreviewMode', activate);

        editor.handleKeyDown(makeKeyEvent('Space', ' '));
        editor.handleKeyDown(makeKeyEvent('KeyC', 'c'));
        expect(editor.insertText).toHaveBeenCalledWith(' ');

        // Repeat Space while still held and final Space keyup must not double-insert.
        editor.handleKeyDown(makeKeyEvent('Space', ' ', { repeat: true }));
        editor.handleKeyUp(makeKeyEvent('Space', ' '));
        jest.advanceTimersByTime(
            APP_SETTINGS.OUTLINE_EDITOR.PREVIEW_MODE_DELAY
        );

        const spaceCalls = editor.insertText.mock.calls.filter(
            ([arg]) => arg === ' '
        );
        expect(spaceCalls).toHaveLength(1);
        expect(activate).not.toHaveBeenCalled();
    });

    test('buildClusterMap and getLogicalPositionForGlyph preserve O(1) index mapping across lines', () => {
        const editor = createTextRunEditor();
        editor.textBuffer = 'AB\nCD';
        editor.embeddingLevels = { levels: [0, 0, 0, 0, 0] };
        editor.shapedGlyphs = [
            { g: 1, cl: 0, ax: 500, ay: 0, dx: 0, dy: 0, lineIndex: 0 },
            { g: 2, cl: 1, ax: 500, ay: 0, dx: 0, dy: 0, lineIndex: 0 },
            { g: 3, cl: 3, ax: 600, ay: 0, dx: 0, dy: 0, lineIndex: 1 },
            { g: 4, cl: 4, ax: 600, ay: 0, dx: 0, dy: 0, lineIndex: 1 }
        ];

        editor.buildClusterMap();

        const glyphEntries = editor.clusterMap.filter((c) => !c.isNewline);
        expect(glyphEntries.map((c) => c.glyphIndex)).toEqual([0, 1, 2, 3]);
        expect(glyphEntries.map((c) => [c.start, c.end])).toEqual([
            [0, 1],
            [1, 2],
            [3, 4],
            [4, 5]
        ]);

        // Multi-glyph cluster lookup matches single-pass calculation.
        editor.textBuffer = 'fi';
        editor.embeddingLevels = { levels: [0, 0] };
        editor.shapedGlyphs = [
            { g: 10, cl: 0, ax: 300, ay: 0, dx: 0, dy: 0, lineIndex: 0 },
            { g: 11, cl: 0, ax: 300, ay: 0, dx: 0, dy: 0, lineIndex: 0 }
        ];
        expect(editor.isGlyphFromTypedCharacter(0).logicalPosition).toBe(0);
        expect(editor.isGlyphFromTypedCharacter(1).logicalPosition).toBe(1);
    });

    test('PM-423: selectGlyphByIndex() awaits outlineEditor.prepareForHistoryUndoRedo() before mutating selectedGlyphIndex or dispatching glyphselected', async () => {
        const editor = createTextRunEditor();
        editor.shapedGlyphs = [
            { g: 1, cl: 0, ax: 500, ay: 0, dx: 0, dy: 0, lineIndex: 0 },
            { g: 2, cl: 1, ax: 500, ay: 0, dx: 0, dy: 0, lineIndex: 0 }
        ];
        editor.selectedGlyphIndex = 0;

        let resolveCommit;
        const order = [];
        const prepareForHistoryUndoRedo = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveCommit = () => {
                        order.push('drag-commit-settled');
                        resolve();
                    };
                })
        );
        const prevGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                isDragCommitInFlight: true,
                prepareForHistoryUndoRedo,
                hasPendingKeyboardPreviewCommit: () => false
            }
        };
        editor.on('glyphselected', () => {
            order.push(`glyphselected:${editor.selectedGlyphIndex}`);
        });

        try {
            const selectPromise = editor.selectGlyphByIndex(1, true);
            await Promise.resolve();

            // Must still be waiting on the in-flight drag commit before changing
            // selectedGlyphIndex or notifying glyphselected listeners.
            expect(prepareForHistoryUndoRedo).toHaveBeenCalledTimes(1);
            expect(editor.selectedGlyphIndex).toBe(0);
            expect(order).toEqual([]);

            resolveCommit();
            await selectPromise;

            expect(editor.selectedGlyphIndex).toBe(1);
            expect(order).toEqual(['drag-commit-settled', 'glyphselected:1']);
        } finally {
            window.glyphCanvas = prevGlyphCanvas;
        }
    });
});
