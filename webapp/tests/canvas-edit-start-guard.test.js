/**
 * CT-89 as a class: whatever writes the canvas copy needs the proof that
 * `beginCanvasEdit()` hands out, and the type checker asks for it. What it
 * cannot see is a made-up proof, so this pins who may do without a real one.
 */
const { readFileSync } = require('fs');
const { join } = require('path');

const read = (file) => readFileSync(join(__dirname, '../js', file), 'utf8');

/** The names of the class methods whose source matches. */
const methodsWith = (source, pattern) => {
    const start =
        /^ {4}(?:(?:public|private|async|static|get|set) )*(\w+)(?:<[^(]*>)?\(/;
    const bodies = new Map();
    let name = null;
    for (const line of source.split('\n')) {
        name = start.exec(line)?.[1] ?? name;
        if (name) bodies.set(name, `${bodies.get(name) ?? ''}${line}\n`);
    }
    return [...bodies]
        .filter(([, body]) => pattern.test(body))
        .map(([method]) => method)
        .sort();
};

const editor = read('glyph-canvas/outline-editor.ts');
const canvas = read('glyph-canvas.ts');

test('only the two begin functions give out the proof', () => {
    expect(methodsWith(editor, /return .*CANVAS_EDIT_BEGUN/)).toEqual([
        'beginCanvasEdit',
        'beginCanvasNudge'
    ]);
    // Its one definition; nobody else casts to it.
    expect(editor.match(/\bas (?:unknown as )?CanvasEdit\b/g)).toHaveLength(1);
    expect(canvas).not.toMatch(
        /\bas (?:unknown as )?(CanvasEdit|SelectionEdit)\b/
    );
});

test('a write inside a drag relies on the proof the drag opened with', () => {
    expect(methodsWith(editor, /(?<!\| )'open-drag'/)).toEqual(
        [
            '_materializePendingAltDuplicateDrag',
            '_updateDraggedGuide',
            'closeOpenPathByMerge',
            'onMouseUp',
            'slideSelectedSmoothPointAlongCurve'
        ].sort()
    );
});

test('only commands that never write the canvas copy call themselves model only', () => {
    expect(methodsWith(editor, /(?<!\| )'model-only'/)).toEqual([
        'createInterpolatedDrawing',
        'deleteDrawingById',
        'undoActivePathDrawingStep'
    ]);
});

test('the property panel has one way around it', () => {
    expect(methodsWith(canvas, /(?<!\| )'edit-under-way'/)).toEqual([
        'beginSelectionPropertyEdit'
    ]);
    expect(methodsWith(canvas, /edit: 'adds-an-item'/)).toEqual([
        'commitAddDrawingItem'
    ]);
});

test('every load and write of the copy goes through one function', () => {
    expect(methodsWith(editor, /this\.replaceCanvasCopy\(/)).toEqual([
        'applyExactSelectedDrawingData',
        'syncCurrentExactDrawingDataFromModel'
    ]);
    const writes =
        /fontManager!?\s*\.saveDrawingData\(|drawingModel\.syncFromEditorDrawingData\(/;
    for (const name of methodsWith(editor, writes))
        expect([
            name,
            methodsWith(editor, /this\.writeFromCanvas\(/).includes(name)
        ]).toEqual([name, true]);
});

test('a command never writes the canvas copy back', () => {
    // Every function that puts the copy into the model.
    const writers = [
        'commitCanvasCopyEdit',
        'syncWorkingDrawingDataToModel',
        'saveDrawingData',
        'syncEditorDrawingIntoModelForRecomposition',
        'applyMetricsKeysToCurrentEditedDrawing',
        'rebuildAutomaticCompositesForCurrentEditedGlyph'
    ];
    const callers = (...names) => {
        const call = new RegExp(`\\.(?:${names.join('|')})\\(`);
        return methodsWith(editor, call);
    };
    // Drags, arrow keys, the smooth toggle, sidebearings and pen settings
    // change the copy. A new name here has to be one of those.
    expect(callers(...writers)).toEqual(
        [
            ...writers.filter((name) => name !== writers[1]),
            '_finalizeMidDragNodeConstraintMove',
            '_handleDrag',
            'applySidebearingDelta',
            'commitPenMutation',
            'commitPendingKeyboardPreviewCommit',
            'commitPendingKeyboardPreviewNow',
            'finalizeSelectedGeometryMove',
            'flushPendingDragMetricsUpdate',
            'mergeRebuiltDrawingIntoDrag',
            'moveSelectedAnchors',
            'onMouseUp',
            'prepareLiveVisibleAnchorDependentRefresh',
            'refreshFinalSidebearingWorkerStateBeforeCommit',
            'runKeyboardAnchorPreview',
            'schedulePenDragLiveCompile',
            'setSidebearingValue',
            'syncKeyboardOutlineDrawingEdit',
            'togglePointSmoothSelection',
            'writeKeyboardPreviewCommit'
        ].sort()
    );
    expect(canvas).not.toMatch(
        /outlineEditor[?!]*\.(commitCanvasCopyEdit|saveDrawingData)\(/
    );

    // Commands commit through the first of these, which must not see the copy.
    // The end of a drag uses it too, for a duplicate and a slide.
    const readers = callers('getCurrentDrawingDataFromStack');
    for (const shared of [
        'commitStructuralOutlineChange',
        '_syncCurrentGlyphToYDoc',
        'resolveEditedDrawing'
    ])
        expect(readers).not.toContain(shared);
    const commands = callers('commitStructuralOutlineChange');
    expect(commands).toContain('deleteSelectedNodes');
    expect(
        callers(...writers).filter((name) => commands.includes(name))
    ).toEqual(['onMouseUp']);
});
