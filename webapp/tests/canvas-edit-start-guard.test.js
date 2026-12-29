/**
 * CT-89 as a class: whatever starts an edit on the canvas calls
 * `beginCanvasEdit()` first. This reads the source, so a new edit that asks
 * for write permission without it fails here.
 */
const { readFileSync } = require('fs');
const { join } = require('path');

const REACHED_FROM_AN_ENTRY = {
    checkOutlineWriteAllowed: 'the write check itself',
    // Inside a pointer gesture; onSingleClick or onDoubleClick began the edit.
    _materializePendingAltDuplicateDrag: 'first move of a drag',
    _updateDraggedGuide: 'move of a drag',
    slideSelectedSmoothPointAlongCurve: 'move of a drag',
    beginSelectionResize: 'onSingleClick',
    handlePenEditMouseDown: 'onSingleClick',
    commitHoveredAddPointPreview: 'onSingleClick',
    startNewPathDrawingSession: 'onSingleClick',
    appendLineToPathSession: 'onSingleClick',
    appendCurveToPathSession: 'onSingleClick',
    closeActivePathDrawingSession: 'onSingleClick',
    convertLineSegmentToCurve: 'onSingleClick',
    runStructuralPathMutation: 'onSingleClick',
    completeOpenPathEndpointConnection: 'onSingleClick, end of a drag',
    togglePointSmoothSelection: 'onDoubleClick, onKeyDown',
    // Take the indices their caller resolved after beginning the edit.
    runDrawingStructuralMutation: 'its callers',
    decomposeContextMenuComponents: 'handleCanvasContextMenuAction',
    applyPathMutationAcrossLinkedDrawings: 'handleCanvasContextMenuAction',
    // Work on the model by id and never write the canvas copy.
    createInterpolatedDrawing: 'model only',
    deleteDrawingById: 'model only',
    // Writes back steps recorded from the model.
    undoActivePathDrawingStep: 'model only'
};

const methods = () => {
    const source = readFileSync(
        join(__dirname, '../js/glyph-canvas/outline-editor.ts'),
        'utf8'
    );
    const start =
        /^ {4}(?:(?:public|private|async|static|get|set) )*(\w+)(?:<[^(]*>)?\(/;
    const found = new Map();
    let name = null;
    for (const line of source.split('\n')) {
        const match = start.exec(line);
        if (match) name = match[1];
        if (name) found.set(name, `${found.get(name) ?? ''}${line}\n`);
    }
    return found;
};

test('every canvas edit starts with beginCanvasEdit', () => {
    const missing = [];
    const writers = new Set();
    for (const [name, body] of methods()) {
        if (!body.includes('checkOutlineWriteAllowed(')) continue;
        writers.add(name);
        if (
            !/this\.beginCanvas(Edit|Nudge)\(/.test(body) &&
            !(name in REACHED_FROM_AN_ENTRY)
        )
            missing.push(name);
    }
    expect(missing).toEqual([]);
    expect(
        Object.keys(REACHED_FROM_AN_ENTRY).filter((name) => !writers.has(name))
    ).toEqual([]);
});

test.each([
    'onSingleClick',
    'onDoubleClick',
    'onKeyDown',
    'onContextMenu',
    'handleCanvasContextMenuAction',
    'cutSelectionToClipboard',
    'runSelectedPathsMutation',
    'finishPenPointDrag'
])('%s begins a canvas edit', (name) => {
    expect(methods().get(name)).toContain('this.beginCanvasEdit(');
});
