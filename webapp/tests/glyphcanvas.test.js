const fs = require('fs');
const path = require('path');
const {
    Font,
    Drawing,
    DecomposedAffineTransform
} = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { yDocToJson } = require('../js/change-bridge-ydoc');
const { DrawingDataNormalizer } = require('../js/drawing-data-normalizer');
const fontManager = require('../js/font-manager').default;
const { fontInterpolation } = require('../js/font-interpolation');
const {
    open_font_file,
    store_font,
    interpolate_glyph,
    clear_font_cache
} = require('../wasm-dist/babelfont_fontc_web');

function loadFontFixture(fileName) {
    const fixturePath = path.join(__dirname, '..', 'examples', fileName);
    const fileContents = fs.readFileSync(fixturePath, 'utf-8');
    return JSON.parse(open_font_file(fileName, fileContents));
}

function canonicalizeDrawingDataForComparison(drawingData) {
    if (!drawingData || typeof drawingData !== 'object') {
        return drawingData;
    }

    const canonical = { ...drawingData };

    if (Array.isArray(drawingData.anchors)) {
        canonical.anchors = drawingData.anchors
            .map((anchor) => ({
                name: anchor.name,
                x: anchor.x,
                y: anchor.y
            }))
            .sort((left, right) => {
                const leftKey = `${left.name}|${left.x}|${left.y}`;
                const rightKey = `${right.name}|${right.x}|${right.y}`;
                return leftKey.localeCompare(rightKey);
            });
    }

    if (Array.isArray(drawingData.shapes)) {
        canonical.shapes = drawingData.shapes.map((shape) => {
            if (!shape || typeof shape !== 'object') {
                return shape;
            }

            if ('reference' in shape) {
                const canonicalShape = {
                    ...shape,
                    layerData: shape.layerData
                        ? canonicalizeDrawingDataForComparison(shape.layerData)
                        : shape.layerData
                };

                if (shape.transform) {
                    canonicalShape.transform = Array.isArray(shape.transform)
                        ? shape.transform
                        : DecomposedAffineTransform.toAffine(shape.transform);
                }

                return canonicalShape;
            }

            return { ...shape };
        });
    }

    return canonical;
}

function createDefaultInterpolatedDrawing(location = {}) {
    return {
        width: 0,
        shapes: [],
        anchors: [],
        guides: [],
        _verticalMetrics: {},
        _interpolationLocation: { ...location }
    };
}

function createBoxDrawing({ minX, minY, maxX, maxY, width }) {
    return {
        width,
        shapes: [
            {
                nodes: [
                    { x: minX, y: minY, nodetype: 'Line' },
                    { x: maxX, y: minY, nodetype: 'Line' },
                    { x: maxX, y: maxY, nodetype: 'Line' },
                    { x: minX, y: maxY, nodetype: 'Line' }
                ],
                closed: true
            }
        ],
        anchors: [],
        guides: []
    };
}

describe('DrawingDataNormalizer', () => {
    test('preserves complete editable object records', () => {
        const normalized = DrawingDataNormalizer.normalize(
            {
                id: 'layer-1',
                width: 500,
                master: { type: 'AssociatedWithMaster', master: 'master-1' },
                location: { wght: 0 },
                color: 3,
                customDrawingData: { retained: true },
                shapes: [
                    {
                        id: 'component-1',
                        reference: 'acute',
                        transform: [1, 0, 0, 1, 0, 0],
                        location: { wght: 0 },
                        customComponentData: { retained: true },
                        format_specific: { 'com.example.component': 'value' }
                    }
                ],
                anchors: [
                    {
                        id: 'anchor-1',
                        name: 'top',
                        x: 0,
                        y: 0,
                        customAnchorData: { retained: true },
                        format_specific: { 'com.example.anchor': 'value' }
                    }
                ],
                guides: []
            },
            false
        );

        expect(normalized).toMatchObject({
            master: { type: 'AssociatedWithMaster', master: 'master-1' },
            location: { wght: 0 },
            color: 3,
            customDrawingData: { retained: true }
        });
        expect(normalized.shapes[0]).toMatchObject({
            id: 'component-1',
            location: { wght: 0 },
            customComponentData: { retained: true },
            format_specific: { 'com.example.component': 'value' }
        });
        expect(normalized.anchors[0]).toMatchObject({
            id: 'anchor-1',
            x: 0,
            y: 0,
            customAnchorData: { retained: true },
            format_specific: { 'com.example.anchor': 'value' }
        });
    });
});

const GLYPHS_COMPONENT_ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';

function makeAutomaticAnchorCascadeFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { en: 'Automatic Anchor Cascade' } },
        axes: [],
        masters: [
            {
                id: 'layer-1',
                name: { en: 'Regular' },
                location: {},
                guides: [],
                metrics: {},
                kerning: {},
                custom_ot_values: {},
                format_specific: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'a',
                production_name: 'a',
                category: 'Base',
                codepoints: [97],
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'layer-1'
                        },
                        shapes: [
                            {
                                nodes: [
                                    { nodetype: 'Line', x: 100, y: 0 },
                                    { nodetype: 'Line', x: 300, y: 500 },
                                    { nodetype: 'Line', x: 500, y: 0 }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 300, y: 720 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'dieresiscomb',
                production_name: 'dieresiscomb',
                category: 'Mark',
                codepoints: [776],
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        width: 300,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'layer-1'
                        },
                        shapes: [
                            {
                                nodes: [
                                    { nodetype: 'Line', x: 80, y: 0 },
                                    { nodetype: 'Line', x: 150, y: 80 },
                                    { nodetype: 'Line', x: 220, y: 0 }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: '_top', x: 150, y: 0 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'adieresis',
                production_name: 'adieresis',
                category: 'Base',
                codepoints: [228],
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'layer-1'
                        },
                        shapes: [
                            {
                                reference: 'a',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'RestOfTheWorld'
                                },
                                format_specific: {
                                    [GLYPHS_COMPONENT_ALIGNMENT_KEY]: 1
                                }
                            },
                            {
                                reference: 'dieresiscomb',
                                transform: {
                                    translation: [150, 720],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'RestOfTheWorld'
                                },
                                format_specific: {
                                    [GLYPHS_COMPONENT_ALIGNMENT_KEY]: 1
                                }
                            }
                        ],
                        anchors: [],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            }
        ],
        features: { classes: {}, prefixes: {}, features: [] },
        format_specific: {}
    };
}

function getDrawingFromFontJson(fontJson, glyphName, drawingId = 'layer-1') {
    const glyph = fontJson.glyphs.find((entry) => entry.name === glyphName);
    return glyph?.layers.find((drawing) => drawing.id === drawingId);
}

function getComponentTranslation(drawing, reference) {
    const component = drawing.shapes.find(
        (shape) => shape.reference === reference
    );
    const transform = component?.transform;
    return Array.isArray(transform)
        ? [transform[4], transform[5]]
        : transform?.translation;
}

let defaultInterpolateGlyphSpy;

beforeEach(() => {
    defaultInterpolateGlyphSpy = jest
        .spyOn(fontInterpolation, 'interpolateGlyph')
        .mockImplementation(async (_glyphName, location) =>
            createDefaultInterpolatedDrawing(location)
        );
});

afterEach(() => {
    defaultInterpolateGlyphSpy?.mockRestore();
    defaultInterpolateGlyphSpy = null;
});

describe('Outline interpolation bbox anchoring', () => {
    let canvas;

    const getActiveBboxCenterScreen = () =>
        canvas.outlineEditor['getBoundingBoxCenterScreenPosition']();

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.glyphStack = '';
        canvas.outlineEditor.drawingData = createBoxDrawing({
            minX: 100,
            minY: 0,
            maxX: 300,
            maxY: 400,
            width: 400
        });
        canvas.textRunEditor.selectedGlyphIndex = 1;
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 200, dx: 0, dy: 0, g: 0 },
            { ax: 400, dx: 0, dy: 0, g: 1 }
        ];
        canvas.textRunEditor._getGlyphPosition = jest.fn((glyphIndex) => ({
            xPosition: canvas.textRunEditor.shapedGlyphs
                .slice(0, glyphIndex)
                .reduce((position, glyph) => position + glyph.ax, 0),
            xOffset: 0,
            yOffset: 0
        }));
        canvas.textRunEditor.hbFont = {
            setVariations: jest.fn(),
            destroy: jest.fn()
        };
        canvas.axesManager.variationSettings = { wght: 500 };
        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 80;
        canvas.viewportManager.panY = 120;
        jest.spyOn(canvas, 'render').mockImplementation(() => {});
        jest.spyOn(
            canvas.outlineEditor,
            'getAuthoringRootGlyphName'
        ).mockReturnValue('A');
        jest.spyOn(
            canvas.outlineEditor,
            'getRootFeatureVariationDrawingIds'
        ).mockReturnValue(undefined);
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('keeps the bbox center stationary through interpolated bounds and preceding-advance changes', async () => {
        const before = getActiveBboxCenterScreen();
        const interpolatedDrawing = createBoxDrawing({
            minX: 220,
            minY: 80,
            maxX: 620,
            maxY: 680,
            width: 700
        });
        defaultInterpolateGlyphSpy.mockResolvedValue(interpolatedDrawing);
        jest.spyOn(
            canvas.outlineEditor,
            'applyRustDrawingData'
        ).mockImplementation((drawingData) => {
            canvas.outlineEditor.drawingData = {
                ...drawingData,
                isInterpolated: true
            };
        });
        canvas.textRunEditor.shapeText = jest.fn(() => {
            canvas.textRunEditor.shapedGlyphs[0].ax = 340;
        });

        canvas.outlineEditor.onSliderMouseDown();
        await canvas.outlineEditor.interpolateCurrentGlyph();

        expect(getActiveBboxCenterScreen()).toEqual(before);
        expect(canvas.viewportManager.panX).not.toBe(80);
        expect(canvas.textRunEditor.shapeText).toHaveBeenCalledWith(true, {
            wght: 500
        });
    });

    test('shapes HarfBuzz at the response location rather than a newer slider value', async () => {
        defaultInterpolateGlyphSpy.mockResolvedValue(
            createBoxDrawing({
                minX: 160,
                minY: 20,
                maxX: 460,
                maxY: 520,
                width: 600
            })
        );
        jest.spyOn(
            canvas.outlineEditor,
            'applyRustDrawingData'
        ).mockImplementation((drawingData) => {
            canvas.outlineEditor.drawingData = {
                ...drawingData,
                isInterpolated: true
            };
        });
        canvas.textRunEditor.shapeText = jest.fn();

        canvas.outlineEditor.onSliderMouseDown();
        const interpolation = canvas.outlineEditor.interpolateCurrentGlyph();
        canvas.axesManager.variationSettings = { wght: 800 };
        await interpolation;

        expect(canvas.textRunEditor.shapeText).toHaveBeenCalledWith(true, {
            wght: 500
        });
    });

    test('keeps the final between-layer request alive after slider release', async () => {
        canvas.outlineEditor.isInterpolating = true;
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.drawingData.isInterpolated = true;
        canvas.axesManager.isAnimating = true;
        jest.spyOn(
            canvas.outlineEditor,
            'autoSelectMatchingDrawing'
        ).mockResolvedValue();
        const resetTrackingSpy = jest
            .spyOn(fontInterpolation, 'resetRequestTracking')
            .mockImplementation(() => {});

        await canvas.outlineEditor.onSliderMouseUp();

        expect(resetTrackingSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.isInterpolating).toBe(true);
    });

    test('defers HarfBuzz variation changes until an edit interpolation frame arrives', async () => {
        const animationSpy = jest
            .spyOn(canvas.outlineEditor, 'animationInProgress')
            .mockImplementation(() => {});
        const variationSpy = jest.spyOn(
            canvas.textRunEditor.hbFont,
            'setVariations'
        );

        await canvas.axesManager.call('animationInProgress');

        expect(animationSpy).toHaveBeenCalled();
        expect(variationSpy).not.toHaveBeenCalled();
    });

    test('keeps the bbox center stationary when the exact target layer replaces the final interpolation frame', async () => {
        const before = getActiveBboxCenterScreen();
        canvas.outlineEditor['captureInterpolationBboxCenterAnchor']();
        canvas.outlineEditor.targetDrawingData = createBoxDrawing({
            minX: 180,
            minY: 40,
            maxX: 580,
            maxY: 640,
            width: 650
        });
        canvas.outlineEditor.selectedDrawingId = 'target-layer';
        jest.spyOn(
            canvas.outlineEditor,
            'getCurrentDrawingModel'
        ).mockReturnValue(null);
        jest.spyOn(
            canvas.outlineEditor,
            'updateDrawingSelection'
        ).mockImplementation(() => {});
        jest.spyOn(
            canvas.outlineEditor,
            'syncAddDrawingButtonForExplicitSelection'
        ).mockImplementation(() => {});
        jest.spyOn(canvas, 'updatePropertyPanel').mockImplementation(() => {});

        await canvas.outlineEditor.restoreTargetDrawingDataAfterAnimating();

        expect(getActiveBboxCenterScreen()).toEqual(before);
        expect(
            canvas.outlineEditor['interpolationBboxCenterAnchorScreen']
        ).toBeNull();
    });
});

// ==================== Initialization Tests ====================

describe('GlyphCanvas initialization', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
    });

    afterEach(() => {
        if (canvas) {
            canvas.destroy();
        }
    });

    test('should create canvas element in container', () => {
        canvas = new GlyphCanvas('test-container');
        const container = document.getElementById('test-container');
        expect(container.querySelector('canvas')).toBeTruthy();
    });
    test('should create property panel shell in container', () => {
        canvas = new GlyphCanvas('test-container');
        const container = document.getElementById('test-container');
        expect(container.querySelector('.glyph-property-panel')).toBeTruthy();
        expect(
            canvas.canvasHost.compareDocumentPosition(canvas.propertyPanel) &
                Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
    });

    test('getCanvasContentFrame subtracts a visible property panel from the bottom', () => {
        canvas = new GlyphCanvas('test-container');
        canvas.canvas.getBoundingClientRect = () => ({
            width: 800,
            height: 600,
            top: 0,
            left: 0,
            right: 800,
            bottom: 600,
            x: 0,
            y: 0,
            toJSON() {}
        });
        canvas.propertyPanel.classList.remove('hidden');
        canvas.propertyPanel.getBoundingClientRect = () => ({
            width: 800,
            height: 80,
            top: 520,
            left: 0,
            right: 800,
            bottom: 600,
            x: 0,
            y: 520,
            toJSON() {}
        });

        expect(canvas.getCanvasContentFrame()).toEqual({
            left: 0,
            top: 0,
            right: 0,
            bottom: 80,
            width: 800,
            height: 520
        });

        canvas.propertyPanel.classList.add('hidden');
        expect(canvas.getCanvasContentFrame().bottom).toBe(0);
        expect(canvas.getCanvasContentFrame().height).toBe(600);
    });

    test('getCanvasContentFrame subtracts chrome around a full-window canvas cutout', () => {
        canvas = new GlyphCanvas('test-container');
        canvas.canvas.getBoundingClientRect = () => ({
            width: 1200,
            height: 800,
            top: 0,
            left: 0,
            right: 1200,
            bottom: 800,
            x: 0,
            y: 0,
            toJSON() {}
        });
        const containerRect = () => ({
            width: 800,
            height: 600,
            top: 80,
            left: 200,
            right: 1000,
            bottom: 680,
            x: 200,
            y: 80,
            toJSON() {}
        });
        canvas.container.getBoundingClientRect = containerRect;
        if (canvas.primarySlot)
            canvas.primarySlot.getBoundingClientRect = containerRect;
        canvas.propertyPanel.classList.remove('hidden');
        canvas.propertyPanel.getBoundingClientRect = () => ({
            width: 800,
            height: 80,
            top: 600,
            left: 200,
            right: 1000,
            bottom: 680,
            x: 200,
            y: 600,
            toJSON() {}
        });

        expect(canvas.getCanvasContentFrame()).toEqual({
            left: 200,
            top: 80,
            right: 200,
            bottom: 200,
            width: 800,
            height: 520
        });
    });

    test('getPreviewViewportGuide uses the editor view for Small and the drawing slot otherwise', () => {
        const { setPreviewArea } = require('../js/window-ui-state');
        canvas = new GlyphCanvas('test-container');
        canvas.canvas.getBoundingClientRect = () => ({
            width: 1200,
            height: 800,
            top: 0,
            left: 0,
            right: 1200,
            bottom: 800,
            x: 0,
            y: 0,
            toJSON() {}
        });
        const containerRect = () => ({
            width: 800,
            height: 600,
            top: 80,
            left: 200,
            right: 1000,
            bottom: 680,
            x: 200,
            y: 80,
            toJSON() {}
        });
        canvas.container.getBoundingClientRect = containerRect;
        if (canvas.primarySlot)
            canvas.primarySlot.getBoundingClientRect = containerRect;
        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.getBoundingClientRect = () => ({
            width: 900,
            height: 700,
            top: 40,
            left: 150,
            right: 1050,
            bottom: 740,
            x: 150,
            y: 40,
            toJSON() {}
        });
        document.body.appendChild(editorView);

        setPreviewArea('full');
        expect(canvas.getPreviewViewportGuide()).toEqual({
            left: 200,
            top: 80,
            width: 800,
            height: 600
        });

        setPreviewArea('medium');
        expect(canvas.getPreviewViewportGuide()).toEqual({
            left: 200,
            top: 80,
            width: 800,
            height: 600
        });

        canvas.propertyPanel.classList.remove('hidden');
        canvas.propertyPanel.getBoundingClientRect = () => ({
            width: 800,
            height: 80,
            top: 600,
            left: 200,
            right: 1000,
            bottom: 680,
            x: 200,
            y: 600,
            toJSON() {}
        });
        expect(canvas.getPreviewViewportGuide()).toEqual({
            left: 200,
            top: 80,
            width: 800,
            height: 520
        });

        setPreviewArea('small');
        expect(canvas.getPreviewViewportGuide()).toEqual({
            left: 150,
            top: 40,
            width: 900,
            height: 620
        });

        editorView.remove();
        localStorage.clear();
    });

    test('Small Space preview does not hide chrome', () => {
        const { setPreviewArea } = require('../js/window-ui-state');
        setPreviewArea('small');
        canvas = new GlyphCanvas('test-container');
        canvas.setPreviewMode(true);
        expect(document.body.classList.contains('preview-mode-chrome')).toBe(
            false
        );
        expect(canvas.getPreviewFillAlpha()).toBe(1);
        localStorage.clear();
    });

    test('Medium Space preview hides editor chrome', () => {
        const { setPreviewArea } = require('../js/window-ui-state');
        setPreviewArea('medium');
        canvas = new GlyphCanvas('test-container');
        canvas.setPreviewMode(true);
        expect(document.body.classList.contains('preview-mode-chrome')).toBe(
            true
        );
        expect(document.body.classList.contains('preview-area-medium')).toBe(
            true
        );
        localStorage.clear();
    });

    test('Medium Space preview is click-through immediately', () => {
        const { setPreviewArea } = require('../js/window-ui-state');
        setPreviewArea('medium');
        canvas = new GlyphCanvas('test-container');
        canvas.setPreviewMode(true);
        expect(canvas.previewChromeOpacity).toBe(0);
        expect(document.body.classList.contains('preview-mode-chrome')).toBe(
            true
        );
        localStorage.clear();
    });

    test('Space preview restores chrome in one frame', () => {
        canvas = new GlyphCanvas('test-container');
        canvas.setPreviewMode(true);
        expect(canvas.previewChromeOpacity).toBe(0);
        canvas.setPreviewMode(false);
        expect(canvas.previewChromeOpacity).toBe(1);
        expect(document.body.classList.contains('preview-mode-chrome')).toBe(
            false
        );
        localStorage.clear();
    });

    test('restoreCanvasKeyboardFocus focuses the canvas when the editor is focused', () => {
        canvas = new GlyphCanvas('test-container');
        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.className = 'focused';
        document.body.appendChild(editorView);
        const other = document.createElement('button');
        document.body.appendChild(other);
        other.focus();
        expect(document.activeElement).toBe(other);

        canvas.restoreCanvasKeyboardFocus();

        expect(document.activeElement).toBe(canvas.canvas);
        editorView.remove();
        other.remove();
    });

    test('should initialize viewport manager with default values', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.viewportManager).toBeTruthy();
        expect(canvas.viewportManager.scale).toBe(canvas.initialScale);
    });

    test('should initialize axes manager', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.axesManager).toBeTruthy();
        expect(canvas.axesManager.variationSettings).toEqual({});
    });

    test('should initialize features manager', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.featuresManager).toBeTruthy();
    });

    test('should initialize text run editor', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.textRunEditor).toBeTruthy();
    });

    test('should initialize renderer', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.renderer).toBeTruthy();
    });

    test('should match the canvas backing store to the container size', () => {
        canvas = new GlyphCanvas('test-container');
        const dpr = window.devicePixelRatio || 1;
        const container = document.getElementById('test-container');
        expect(canvas.canvas.width).toBe(container.clientWidth * dpr);
        expect(canvas.canvas.height).toBe(container.clientHeight * dpr);
    });

    test('should make canvas focusable', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.canvas.tabIndex).toBe(0);
    });

    test('should set initial state correctly', () => {
        canvas = new GlyphCanvas('test-container');
        expect(canvas.outlineEditor.active).toBe(false);
        expect(canvas.isDraggingCanvas).toBe(false);
        expect(canvas.outlineEditor.isDraggingPoint).toBe(false);
        expect(canvas.outlineEditor.isDraggingAnchor).toBe(false);
        expect(canvas.outlineEditor.isDraggingComponent).toBe(false);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
    });
});

describe('GlyphCanvas renderer anchor-only layers', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'n@layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 578,
            shapes: [],
            anchors: [
                { name: 'apostrophe', x: 27, y: 490 },
                { name: 'bottom', x: 289, y: 0 },
                { name: 'top', x: 289, y: 490 }
            ],
            guides: [],
            isInterpolated: false
        };
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 578, dx: 0, dy: 0, g: 0 }];
        canvas.viewportManager.scale = 100;
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('drawOutlineEditor renders anchors when a selected layer has no shapes', () => {
        canvas.renderer.ctx.fill.mockClear();
        canvas.renderer.ctx.stroke.mockClear();

        canvas.renderer.drawOutlineEditor();

        expect(
            canvas.renderer.ctx.fill.mock.calls.length
        ).toBeGreaterThanOrEqual(3);
        expect(
            canvas.renderer.ctx.stroke.mock.calls.length
        ).toBeGreaterThanOrEqual(3);
    });

    test('limits the background editing tint to the paired glyph metrics box', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.renderVerticalMetrics = {
            Ascender: 800,
            Descender: -200
        };
        canvas.textRunEditor._getGlyphPosition = jest.fn(() => ({
            xPosition: 10,
            xOffset: 5
        }));
        canvas.outlineEditor.isEditingBackgroundDrawing = jest.fn(() => true);
        canvas.outlineEditor.getPairedDrawingModel = jest.fn(() => ({
            width: 640
        }));
        canvas.renderer.ctx.fillRect.mockClear();

        canvas.renderer['drawBackgroundEditingTint']();

        expect(canvas.renderer.ctx.fillRect).toHaveBeenCalledWith(
            15,
            -200,
            640,
            1000
        );
    });

    test('hides and disables sidebearing editing while editing a background', () => {
        const editor = canvas.outlineEditor;
        editor.active = true;
        editor.selectedDrawingId = 'background-layer';
        editor.isEditingBackgroundDrawing = jest.fn(() => true);
        canvas.propertyPanel = document.createElement('div');
        canvas.propertyPanel.innerHTML =
            '<input data-sidebearing-side="left"><input data-sidebearing-side="right">';
        canvas.hasInspectableSelection = jest.fn(() => false);
        canvas.hasComponentOnlySelection = jest.fn(() => false);

        expect(editor.getVisibleSidebearingHandles()).toEqual([]);
        expect(editor['applySidebearingDelta']('left', 20)).toBe(false);
        expect(editor.setSidebearingValue('right', 20)).toBe(false);

        canvas.updatePropertyPanel();

        expect(canvas.propertyPanel.classList.contains('hidden')).toBe(true);
        expect(
            canvas.propertyPanel.querySelector('[data-sidebearing-side]')
        ).toBeNull();
    });

    test('keeps paired foreground vertical metrics while editing a background', () => {
        const editor = canvas.outlineEditor;
        jest.spyOn(editor, 'getCurrentDrawingModel').mockReturnValue({
            is_background: true
        });
        jest.spyOn(editor, 'getPairedDrawingModel').mockReturnValue({
            width: 640
        });
        jest.spyOn(editor, 'getVerticalMetricsForDrawing').mockReturnValue({
            Ascender: 800,
            Descender: -200
        });

        editor['applyExactSelectedDrawingData']({
            width: 640,
            shapes: [],
            anchors: [],
            guides: []
        });

        expect(editor.renderVerticalMetrics).toEqual({
            Ascender: 800,
            Descender: -200
        });
    });

    test('uses the paired foreground width for background metric boundaries', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData.width = 120;
        canvas.outlineEditor.renderVerticalMetrics = {
            Ascender: 800,
            Descender: -200
        };
        canvas.textRunEditor._getGlyphPosition = jest.fn(() => ({
            xPosition: 10,
            xOffset: 5
        }));
        canvas.outlineEditor.isEditingBackgroundDrawing = jest.fn(() => true);
        canvas.outlineEditor.getPairedDrawingModel = jest.fn(() => ({
            width: 640
        }));
        canvas.renderer.ctx.lineTo.mockClear();

        canvas.renderer['drawEditingMetricsUnderlay']();

        expect(canvas.renderer.ctx.lineTo).toHaveBeenCalledWith(655, 800);
    });

    test('uses paired foreground layer guides while editing a background', () => {
        const guide = { pos: { x: 80, y: 120, angle: 0 } };
        const stationGuide = { pos: { x: 0, y: 700, angle: 0 } };
        canvas.outlineEditor.guidelinesVisible = true;
        canvas.outlineEditor.drawingData.isInterpolated = true;
        canvas.outlineEditor.getCurrentDrawingDataFromStack = jest.fn(
            () => canvas.outlineEditor.drawingData
        );
        canvas.outlineEditor.getCurrentDrawingModel = jest.fn(() => ({
            is_background: true,
            backgroundDrawing: { guides: [guide] }
        }));
        canvas.outlineEditor.getAccumulatedTransform = jest.fn(() => [
            1, 0, 0, 1, 0, 0
        ]);
        canvas.outlineEditor.getRootStationModel = jest.fn(() => ({
            guides: [stationGuide]
        }));

        expect(canvas.outlineEditor.getVisibleGuides()).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    scope: 'drawing',
                    guide,
                    rootX: 80,
                    rootY: 120,
                    rootAngle: 0
                }),
                expect.objectContaining({
                    scope: 'station',
                    guide: stationGuide,
                    rootX: 0,
                    rootY: 700,
                    rootAngle: 0
                })
            ])
        );
    });

    test('keeps layer selection in the paired background while background mode is active', () => {
        const foregroundDrawing = {
            id: 'foreground-layer',
            is_background: false
        };
        const backgroundDrawing = {
            id: 'background-layer',
            is_background: true
        };
        foregroundDrawing.backgroundDrawing = backgroundDrawing;
        canvas.outlineEditor.isEditingBackgroundDrawing = jest.fn(() => true);
        canvas.outlineEditor.resolveDrawingModel = jest.fn(
            () => foregroundDrawing
        );

        expect(
            canvas.outlineEditor['resolveDrawingForSelection']({
                id: foregroundDrawing.id
            })
        ).toBe(backgroundDrawing);
    });

    test('uses the paired foreground as the background layer location source', () => {
        const foregroundDrawing = {
            id: 'foreground-layer',
            master: { master: 'master-1' },
            location: { wght: 700 }
        };
        const backgroundDrawing = {
            id: 'foreground-layer.bg',
            is_background: true,
            backgroundDrawing: foregroundDrawing
        };

        expect(
            canvas.outlineEditor['getDrawingLocationSource'](backgroundDrawing)
        ).toBe(foregroundDrawing);
    });

    test('cycles from the paired foreground row while editing a background', async () => {
        const editor = canvas.outlineEditor;
        canvas.getSortedDrawings = jest.fn(() => [
            { id: 'foreground-one' },
            { id: 'foreground-two' }
        ]);
        editor.selectedDrawingId = 'foreground-one.bg';
        editor.isEditingBackgroundDrawing = jest.fn(() => true);
        editor.getPairedDrawingModel = jest.fn(() => ({
            id: 'foreground-one'
        }));
        editor.getFullDrawingData = jest.fn((drawingId) => ({ id: drawingId }));
        editor.selectDrawing = jest.fn().mockResolvedValue(undefined);

        await editor.cycleDrawings(false);

        expect(editor.getFullDrawingData).toHaveBeenCalledWith(
            'foreground-two'
        );
        expect(editor.selectDrawing).toHaveBeenCalledWith({
            id: 'foreground-two'
        });
    });

    test('highlights the paired foreground list row while editing a background', () => {
        const foregroundItem = document.createElement('div');
        foregroundItem.setAttribute('data-station-id', 'master-1');
        foregroundItem.setAttribute('data-drawing-id', 'foreground-layer');
        const otherItem = document.createElement('div');
        otherItem.setAttribute('data-station-id', 'master-2');
        otherItem.setAttribute('data-drawing-id', 'other-layer');
        const propertiesSection = document.createElement('div');
        canvas.propertiesSection = propertiesSection;
        propertiesSection.append(foregroundItem, otherItem);
        canvas.outlineEditor.selectedDrawingId = 'background-layer';
        canvas.outlineEditor.isEditingBackgroundDrawing = jest.fn(() => true);
        canvas.outlineEditor.getPairedDrawingModel = jest.fn(() => ({
            id: 'foreground-layer'
        }));

        canvas.outlineEditor.updateDrawingSelection();

        expect(foregroundItem.classList.contains('selected')).toBe(true);
        expect(otherItem.classList.contains('selected')).toBe(false);
    });

    test('drawOutlineEditor renders a paired ghost from serialized path nodes', () => {
        canvas.outlineEditor.drawingData.shapes = [
            {
                nodes: [
                    { x: 200, y: 0, nodetype: 'Line' },
                    { x: 300, y: 0, nodetype: 'Line' },
                    { x: 300, y: 700, nodetype: 'Line' },
                    { x: 200, y: 700, nodetype: 'Line' }
                ],
                closed: true
            }
        ];
        canvas.outlineEditor.setPairedDrawingVisible(true);
        const getPairedDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getPairedDrawingModel')
            .mockReturnValue({
                toJSON: () => ({
                    shapes: [
                        {
                            nodes: [
                                { x: 100, y: 0, nodetype: 'Line' },
                                { x: 400, y: 0, nodetype: 'Line' },
                                { x: 400, y: 700, nodetype: 'Line' },
                                { x: 100, y: 700, nodetype: 'Line' }
                            ],
                            closed: true
                        }
                    ]
                })
            });
        canvas.renderer.ctx.moveTo.mockClear();
        canvas.renderer.ctx.lineTo.mockClear();
        canvas.renderer.ctx.stroke.mockClear();
        const buildPathSpy = jest.spyOn(canvas.renderer, 'buildPathFromNodes');
        const drawPairedDrawingGhostSpy = jest.spyOn(
            canvas.renderer,
            'drawPairedDrawingGhost'
        );

        canvas.renderer.drawOutlineEditor();

        expect(drawPairedDrawingGhostSpy).toHaveBeenCalled();
        expect(getPairedDrawingModelSpy).toHaveBeenCalled();
        expect(canvas.renderer.ctx.moveTo).toHaveBeenCalledWith(100, 0);
        expect(canvas.renderer.ctx.lineTo).toHaveBeenCalledWith(400, 0);
        expect(canvas.renderer.ctx.stroke).toHaveBeenCalled();
        const activePathIndex = buildPathSpy.mock.calls.findIndex(
            ([nodes]) => nodes[0]?.x === 200
        );
        const pairedGhostPathIndex = buildPathSpy.mock.calls.findIndex(
            ([nodes]) => nodes[0]?.x === 100
        );
        expect(pairedGhostPathIndex).toBeGreaterThan(activePathIndex);
    });

    test('drawOutlineEditor renders a paired ghost for background component outlines', () => {
        canvas.outlineEditor.drawingData.shapes = [];
        canvas.outlineEditor.setPairedDrawingVisible(true);
        const getPairedDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getPairedDrawingModel')
            .mockReturnValue({
                shapes: [
                    {
                        isComponent: () => true,
                        isPath: () => false,
                        asComponent: () => ({
                            getTransformedPaths: () => [
                                {
                                    nodes: [
                                        { x: 50, y: 10, nodetype: 'Line' },
                                        { x: 150, y: 10, nodetype: 'Line' },
                                        { x: 150, y: 80, nodetype: 'Line' },
                                        { x: 50, y: 80, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ]
                        })
                    }
                ]
            });
        canvas.renderer.ctx.moveTo.mockClear();
        canvas.renderer.ctx.lineTo.mockClear();
        const buildPathSpy = jest.spyOn(canvas.renderer, 'buildPathFromNodes');

        canvas.renderer.drawOutlineEditor();

        expect(getPairedDrawingModelSpy).toHaveBeenCalled();
        expect(canvas.renderer.ctx.moveTo).toHaveBeenCalledWith(50, 10);
        expect(canvas.renderer.ctx.lineTo).toHaveBeenCalledWith(150, 10);
        expect(
            buildPathSpy.mock.calls.some(([nodes]) => nodes[0]?.x === 50)
        ).toBe(true);
    });

    test('drawOutlineEditor renders a paired ghost for an otherwise empty selected layer', () => {
        canvas.outlineEditor.drawingData.anchors = [];
        canvas.outlineEditor.drawingData.guides = [];
        canvas.outlineEditor.setPairedDrawingVisible(true);
        const getPairedDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getPairedDrawingModel')
            .mockReturnValue({
                toJSON: () => ({
                    shapes: [
                        {
                            nodes: [
                                { x: 100, y: 0, nodetype: 'Line' },
                                { x: 400, y: 0, nodetype: 'Line' },
                                { x: 400, y: 700, nodetype: 'Line' },
                                { x: 100, y: 700, nodetype: 'Line' }
                            ],
                            closed: true
                        }
                    ]
                })
            });
        const drawPairedDrawingGhostSpy = jest.spyOn(
            canvas.renderer,
            'drawPairedDrawingGhost'
        );
        canvas.renderer.ctx.moveTo.mockClear();
        canvas.renderer.ctx.lineTo.mockClear();

        canvas.renderer.drawOutlineEditor();

        expect(drawPairedDrawingGhostSpy).toHaveBeenCalled();
        expect(getPairedDrawingModelSpy).toHaveBeenCalled();
        expect(canvas.renderer.ctx.moveTo).toHaveBeenCalledWith(100, 0);
        expect(canvas.renderer.ctx.lineTo).toHaveBeenCalledWith(400, 0);
    });

    test('persists paired layer visibility across canvas instances', () => {
        const storageKey = 'editorPairedLayerVisible';
        localStorage.removeItem(storageKey);

        canvas.outlineEditor.setPairedDrawingVisible(true);

        expect(localStorage.getItem(storageKey)).toBe('true');

        canvas.destroy();
        canvas = new GlyphCanvas('test-container');

        expect(canvas.outlineEditor.isPairedDrawingVisible()).toBe(true);

        localStorage.removeItem(storageKey);
    });

    test('anchor-only selection resize does not save during active drag', () => {
        const editor = canvas.outlineEditor;
        const drawingData = {
            width: 600,
            shapes: [],
            anchors: [{ name: 'top', x: 110, y: 220 }]
        };

        editor.canvas = canvas.canvas;
        editor.selectionResizeSnapshot = {
            bounds: {
                minX: 100,
                maxX: 120,
                minY: 200,
                maxY: 240,
                centerX: 110,
                centerY: 220
            },
            handle: {
                x: 120,
                y: 240,
                actualX: 120,
                actualY: 240,
                xRole: 1,
                yRole: 1
            },
            points: [],
            anchors: [{ anchorIndex: 0, x: 110, y: 220 }],
            components: [],
            includesAnchors: true,
            includesGeometry: false
        };
        editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
        editor.getCurrentDrawingModel = jest.fn(() => null);
        editor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 130,
            glyphY: 250
        }));
        editor.saveDrawingData = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.canvas.getBoundingClientRect = jest.fn(() => ({
            left: 0,
            top: 0,
            width: 500,
            height: 500,
            right: 500,
            bottom: 500
        }));
        const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(10);

        try {
            editor.handleSelectionResizeDrag(
                new MouseEvent('mousemove', { clientX: 130, clientY: 250 })
            );
        } finally {
            nowSpy.mockRestore();
        }

        expect(drawingData.anchors[0]).toEqual({ name: 'top', x: 115, y: 225 });
        expect(editor.saveDrawingData).not.toHaveBeenCalled();
    });
});

describe('GlyphCanvas renderer kerning overlays', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = false;
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('draws solid markers for all pairs and a translucent band only for the active pair', () => {
        jest.spyOn(canvas, 'getTextModeKerningOverlayStates').mockReturnValue([
            {
                minX: 10,
                maxX: 50,
                topY: 800,
                bottomY: -200,
                value: -40
            },
            {
                minX: 60,
                maxX: 90,
                topY: 800,
                bottomY: -200,
                value: 30
            }
        ]);
        jest.spyOn(canvas, 'getTextModeKerningOverlayState').mockReturnValue({
            minX: 60,
            maxX: 90,
            topY: 800,
            bottomY: -200,
            value: 30
        });
        canvas.renderer.ctx.fillRect.mockClear();

        canvas.renderer.drawTextModeKerningOverlay();

        expect(canvas.renderer.ctx.fillRect).toHaveBeenCalledTimes(3);
        expect(canvas.renderer.ctx.fillRect).toHaveBeenNthCalledWith(
            1,
            10,
            -200,
            40,
            20
        );
        expect(canvas.renderer.ctx.fillRect).toHaveBeenNthCalledWith(
            2,
            60,
            -200,
            30,
            20
        );
        expect(canvas.renderer.ctx.fillRect).toHaveBeenNthCalledWith(
            3,
            60,
            -200,
            30,
            1000
        );
    });

    test('hides kerning overlays while a feature-change animation is running', () => {
        jest.spyOn(canvas, 'getTextModeKerningOverlayStates').mockReturnValue([
            {
                minX: 10,
                maxX: 50,
                topY: 800,
                bottomY: -200,
                value: -40
            }
        ]);
        jest.spyOn(canvas.featureChangeAnimator, 'isActive').mockReturnValue(
            true
        );
        canvas.renderer.ctx.fillRect.mockClear();

        canvas.renderer.drawTextModeKerningOverlay();

        expect(canvas.renderer.ctx.fillRect).not.toHaveBeenCalled();
    });

    test('hides kerning overlays during Space preview', () => {
        jest.spyOn(canvas, 'getTextModeKerningOverlayStates').mockReturnValue([
            {
                minX: 10,
                maxX: 50,
                topY: 800,
                bottomY: -200,
                value: -40
            }
        ]);
        canvas.outlineEditor.isPreviewMode = true;
        canvas.renderer.ctx.fillRect.mockClear();

        canvas.renderer.drawTextModeKerningOverlay();

        expect(canvas.renderer.ctx.fillRect).not.toHaveBeenCalled();
    });
});

describe('GlyphCanvas renderer snap visualization', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.isPreviewMode = false;
        canvas.outlineEditor.drawingData = {
            width: 578,
            shapes: [],
            anchors: [],
            guides: []
        };
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 578, dx: 0, dy: 0, g: 0 }];
        canvas.viewportManager.scale = 100;
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('drawSnapVisualization draws origin candidates differently from regular snap dots', () => {
        canvas.outlineEditor.getSnapVisualizationState = jest.fn(() => ({
            debugCandidates: [{ x: 10, y: 20, source: 'origin' }],
            snapTarget: null,
            naturalPos: null,
            originPos: { x: 10, y: 20 }
        }));

        canvas.renderer.ctx.stroke.mockClear();
        canvas.renderer.ctx.fill.mockClear();

        canvas.renderer.drawSnapVisualization();

        expect(canvas.renderer.ctx.stroke).toHaveBeenCalled();
        expect(canvas.renderer.ctx.fill).not.toHaveBeenCalled();
    });

    test('detects a snapped return to origin for red snap highlights', () => {
        expect(
            canvas.renderer.isExactOriginSnapReturn({
                debugCandidates: [],
                snapTarget: {
                    xSource: { source: 'origin' },
                    ySource: { source: 'origin' },
                    snappedX: 60,
                    snappedY: 40
                },
                naturalPos: { x: 60, y: 40 },
                originPos: { x: 60, y: 40 }
            })
        ).toBe(true);

        expect(
            canvas.renderer.isExactOriginSnapReturn({
                debugCandidates: [],
                snapTarget: {
                    xSource: { source: 'origin' },
                    ySource: { source: 'origin' },
                    snappedX: 60,
                    snappedY: 40
                },
                naturalPos: { x: 61, y: 40 },
                originPos: { x: 60, y: 40 }
            })
        ).toBe(true);

        expect(
            canvas.renderer.isExactOriginSnapReturn({
                debugCandidates: [],
                snapTarget: {
                    xSource: { source: 'active' },
                    ySource: { source: 'active' },
                    snappedX: 60,
                    snappedY: 40
                },
                naturalPos: { x: 60, y: 40 },
                originPos: { x: 60, y: 40 }
            })
        ).toBe(false);
    });

    test('drawSnapVisualization draws a red bullseye for open-contour close targets', () => {
        canvas.outlineEditor.getSnapVisualizationState = jest.fn(() => ({
            debugCandidates: [],
            snapTarget: null,
            naturalPos: null,
            originPos: null,
            closeTargets: [
                { x: 40, y: 50, role: 'other-end', active: false },
                { x: 80, y: 50, role: 'drawing-start', active: true }
            ]
        }));

        canvas.renderer.ctx.stroke.mockClear();
        canvas.renderer.ctx.fill.mockClear();

        canvas.renderer.drawSnapVisualization();

        expect(canvas.renderer.ctx.stroke).toHaveBeenCalled();
        expect(canvas.renderer.ctx.fill).toHaveBeenCalled();
        const arcRadii = canvas.renderer.ctx.arc.mock.calls.map(
            (call) => call[2]
        );
        expect(arcRadii).toContain(0.1);
        expect(arcRadii).toContain(0.1375);
    });

    test('drawSnapVisualization draws the contour close bullseye when exactly back on origin', () => {
        canvas.outlineEditor.getSnapVisualizationState = jest.fn(() => ({
            debugCandidates: [{ x: 60, y: 40, source: 'origin' }],
            snapTarget: {
                xSource: { source: 'origin' },
                ySource: { source: 'origin' },
                snappedX: 60,
                snappedY: 40
            },
            naturalPos: { x: 60, y: 40 },
            originPos: { x: 60, y: 40 }
        }));

        canvas.renderer.ctx.arc.mockClear();
        canvas.renderer.ctx.fill.mockClear();

        canvas.renderer.drawSnapVisualization();

        const arcRadii = canvas.renderer.ctx.arc.mock.calls.map(
            (call) => call[2]
        );
        expect(arcRadii).toEqual([0.1375, 0.05]);
        expect(canvas.renderer.ctx.fill).toHaveBeenCalled();
    });
});

// ==================== Mouse Interaction Tests ====================

describe('GlyphCanvas onMouseMove', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        // Set up mock state
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 1000, dx: 0, dy: 0, g: 0 }];
        canvas.outlineEditor.drawingData = {
            shapes: [
                { reference: 'A', transform: [1, 0, 0, 1, 0, 0] },
                { nodes: [{ x: 0, y: 0, type: 'l' }] }
            ],
            anchors: [{ x: 0, y: 0 }]
        };
        canvas.outlineEditor.selectedComponents = [0];
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 1, nodeIndex: 0 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.viewportManager = new ViewportManager(1, 0, 0);
        canvas.lastGlyphX = null;
        canvas.lastGlyphY = null;
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('handles component dragging correctly', () => {
        canvas.outlineEditor.isDraggingComponent = true;
        // First move sets the initial position, delta is 0
        canvas.onMouseMove({ clientX: 10, clientY: 20 });
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[4]).toBe(0);
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[5]).toBe(0);

        // Second move performs the drag
        canvas.onMouseMove({ clientX: 25, clientY: 15 });
        // deltaX = 25 - 10 = 15
        // deltaY = -15 - (-20) = 5
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[4]).toBe(
            15
        );
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[5]).toBe(5);
    });

    test('handles anchor dragging correctly', () => {
        canvas.outlineEditor.isDraggingAnchor = true;
        canvas.onMouseMove({ clientX: 10, clientY: 20 });
        canvas.onMouseMove({ clientX: 25, clientY: 15 });
        expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(15);
        expect(canvas.outlineEditor.drawingData.anchors[0].y).toBe(5);
    });

    test('handles point dragging correctly', () => {
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.onMouseMove({ clientX: 10, clientY: 20 });
        canvas.onMouseMove({ clientX: 25, clientY: 15 });
        expect(canvas.outlineEditor.drawingData.shapes[1].nodes[0].x).toBe(15);
        expect(canvas.outlineEditor.drawingData.shapes[1].nodes[0].y).toBe(5);
    });

    test('point dragging cancels stale canvas panning', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.isDraggingCanvas = true;
        canvas.lastMouseX = -1000;
        canvas.lastMouseY = -1000;

        canvas.onMouseMove({ clientX: 10, clientY: 20 });
        canvas.onMouseMove({ clientX: 25, clientY: 15 });

        expect(canvas.outlineEditor.drawingData.shapes[1].nodes[0].x).toBe(15);
        expect(canvas.outlineEditor.drawingData.shapes[1].nodes[0].y).toBe(5);
        expect(canvas.viewportManager.panX).toBe(0);
        expect(canvas.viewportManager.panY).toBe(0);
        expect(canvas.isDraggingCanvas).toBe(false);
    });

    test('handles canvas panning when dragging', () => {
        canvas.isDraggingCanvas = true;
        canvas.lastMouseX = 10;
        canvas.lastMouseY = 20;
        const initialPanX = canvas.viewportManager.panX;
        const initialPanY = canvas.viewportManager.panY;

        canvas.onMouseMove({ clientX: 30, clientY: 40 });

        expect(canvas.viewportManager.panX).toBe(initialPanX + 20);
        expect(canvas.viewportManager.panY).toBe(initialPanY + 20);
    });

    test('does not drag when no drag state is active', () => {
        canvas.outlineEditor.isDraggingComponent = false;
        canvas.outlineEditor.isDraggingAnchor = false;
        canvas.outlineEditor.isDraggingPoint = false;
        canvas.isDraggingCanvas = false;

        const initialTransform = [
            ...canvas.outlineEditor.drawingData.shapes[0].transform
        ];
        canvas.onMouseMove({ clientX: 10, clientY: 20 });

        expect(canvas.outlineEditor.drawingData.shapes[0].transform).toEqual(
            initialTransform
        );
    });
});

describe('GlyphCanvas onMouseDown', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 1000, dx: 0, dy: 0, g: 0 }];
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should focus canvas on mouse down', () => {
        const focusSpy = jest.spyOn(canvas.canvas, 'focus');
        canvas.onMouseDown({ clientX: 10, clientY: 20, detail: 1 });
        expect(focusSpy).toHaveBeenCalled();
    });

    test('should activate the editor view when the canvas is clicked', () => {
        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.className = 'view';
        document.body.appendChild(editorView);
        const focusView = jest.fn();
        window.focusView = focusView;

        canvas.onMouseDown({ clientX: 10, clientY: 20, detail: 1, button: 0 });

        expect(focusView).toHaveBeenCalledWith('view-editor');
        delete window.focusView;
        editorView.remove();
    });

    test('should start canvas panning when Space key is pressed', () => {
        canvas.outlineEditor.spaceKeyPressed = true;
        canvas.onMouseDown({ clientX: 10, clientY: 20, detail: 1 });
        expect(canvas.isDraggingCanvas).toBe(true);
    });

    test('outline drag mouse down clears stale canvas panning', async () => {
        canvas.isDraggingCanvas = true;
        jest.spyOn(canvas.outlineEditor, 'onSingleClick').mockImplementation(
            async () => {
                canvas.outlineEditor.active = true;
                canvas.outlineEditor.isDraggingPoint = true;
            }
        );

        await canvas.onMouseDown({
            clientX: 10,
            clientY: 20,
            detail: 1,
            button: 0,
            shiftKey: false,
            altKey: false,
            ctrlKey: false,
            metaKey: false
        });

        expect(canvas.outlineEditor.isDraggingPoint).toBe(true);
        expect(canvas.isDraggingCanvas).toBe(false);
    });

    test('measurement drag takes precedence over marquee selection', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [],
            anchors: [],
            guides: []
        };
        canvas.measurementKeyPressed = true;
        canvas.measurementTool.visible = true;
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredAnchorIndex = null;
        canvas.outlineEditor.hoveredComponentIndex = null;
        canvas.outlineEditor.hoveredGuideHandle = null;
        canvas.outlineEditor.hoveredSidebearingHandle = null;

        canvas.onMouseDown({
            clientX: 10,
            clientY: 20,
            detail: 1,
            shiftKey: false,
            altKey: false,
            ctrlKey: false,
            metaKey: false
        });

        expect(canvas.measurementTool.isDragging).toBe(true);
        expect(canvas.outlineEditor.isMarqueeSelecting).toBe(false);
    });
});

describe('GlyphCanvas onMouseUp', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should clear all dragging states', () => {
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isDraggingAnchor = true;
        canvas.outlineEditor.isDraggingComponent = true;
        canvas.isDraggingCanvas = true;

        canvas.onMouseUp({ clientX: 10, clientY: 20 });

        expect(canvas.outlineEditor.isDraggingPoint).toBe(false);
        expect(canvas.outlineEditor.isDraggingAnchor).toBe(false);
        expect(canvas.outlineEditor.isDraggingComponent).toBe(false);
        expect(canvas.isDraggingCanvas).toBe(false);
    });

    test('defers the mouse-up paint during a live sidebearing preview', async () => {
        const renderSpy = jest.spyOn(canvas, 'render');
        const activeSpy = jest
            .spyOn(canvas.outlineEditor, 'isLiveSidebearingInteractionActive')
            .mockReturnValue(true);
        const onMouseUpSpy = jest
            .spyOn(canvas.outlineEditor, 'onMouseUp')
            .mockResolvedValue();

        try {
            await canvas.onMouseUp({ clientX: 10, clientY: 20 });

            expect(renderSpy).not.toHaveBeenCalled();
        } finally {
            renderSpy.mockRestore();
            activeSpy.mockRestore();
            onMouseUpSpy.mockRestore();
        }
    });

    test('logs rejected outline mouseup promises from the canvas wrapper', async () => {
        const error = new Error('invalid width');
        const onMouseUpSpy = jest
            .spyOn(canvas.outlineEditor, 'onMouseUp')
            .mockReturnValue(Promise.reject(error));
        const consoleErrorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});

        try {
            canvas.onMouseUp({ clientX: 10, clientY: 20 });
            await Promise.resolve();

            expect(onMouseUpSpy).toHaveBeenCalled();
            expect(consoleErrorSpy).toHaveBeenCalledWith(
                '[GlyphCanvas]',
                'Outline mouseup failed:',
                error
            );
        } finally {
            onMouseUpSpy.mockRestore();
            consoleErrorSpy.mockRestore();
        }
    });

    test('sidebearing drag uses side-specific undo metadata', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.hoveredSidebearingHandle = {
                side: 'left',
                editable: true
            };
            canvas.outlineEditor.drawingData = {
                id: 'layer-1',
                master: { type: 'DefaultForMaster', master: 'layer-1' },
                width: 520,
                shapes: [{ closed: true, nodes: [{ x: 40, y: 0, type: 'l' }] }],
                anchors: []
            };

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1
            });

            expect(window.changeBridge.beginTransaction).toHaveBeenCalledWith(
                'Set LSB',
                null,
                expect.objectContaining({
                    compileChangeSource: 'mouse-drag-sidebearing',
                    compileEditType: null
                })
            );

            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'left',
                editable: true
            };
            canvas.outlineEditor._dragType = 'sidebearing';
            canvas.outlineEditor._hasMoved = true;

            await canvas.outlineEditor.onMouseUp({ clientX: 10, clientY: 20 });

            expect(syncSpy).not.toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
        }
    });

    test('sidebearing mouseup recomputes complete cascade before YDoc target collection', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const targets = [
            { glyphName: 'l', layerId: 'layer-1' },
            { glyphName: 'n', layerId: 'layer-1' },
            { glyphName: 'a', layerId: 'layer-1' }
        ];
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {});
        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const applyMetricsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockReturnValue({
                glyphName: 'l',
                nextWidth: 540,
                glyphAdvances: {},
                advancesRefreshed: false,
                affectedGlyphNames: new Set(['l', 'n', 'a'])
            });
        const refreshFinalSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'refreshFinalSidebearingWorkerStateBeforeCommit'
            )
            .mockReturnValue(undefined);
        const computeClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [
                    { glyphName: 'l', layerId: 'layer-1' },
                    { glyphName: 'n', layerId: 'layer-1' },
                    { glyphName: 'a', layerId: 'layer-1' }
                ],
                recomposeTargets: [
                    { glyphName: 'n', layerId: 'layer-1' },
                    { glyphName: 'a', layerId: 'layer-1' }
                ],
                invalidateTargets: [],
                dependentTargets: [
                    { glyphName: 'n', layerId: 'layer-1' },
                    { glyphName: 'a', layerId: 'layer-1' }
                ],
                affectedGlyphNames: new Set(['l', 'n', 'a']),
                recomposeGlyphNames: new Set(['n', 'a']),
                invalidateGlyphNames: new Set()
            });
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const getSidebearingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDirectSidebearing')
            .mockReturnValue(20);
        const syncDependentsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'syncDependentGlyphsAfterSidebearingEdit'
            )
            .mockImplementation(() => {});
        const glyphModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
            .mockReturnValue({ name: 'l' });

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            canvas.outlineEditor.drawingData = {
                width: 540,
                shapes: [],
                anchors: []
            };
            canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'l' }
            ]);
            canvas.getCurrentGlyphName = jest.fn(() => 'l');
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._dragType = 'sidebearing';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = 'RSB: 10';
            canvas.outlineEditor._metricsKeyEditedSide = 'right';
            canvas.outlineEditor._sidebearingAffectedGlyphNames = new Set([
                'l'
            ]);

            await canvas.outlineEditor.onMouseUp({ clientX: 10, clientY: 20 });

            expect(refreshFinalSpy).toHaveBeenCalled();
            expect(applyMetricsSpy).not.toHaveBeenCalled();
            expect(computeClosureSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    scope: 'all',
                    editKinds: expect.any(Set)
                })
            );
            expect(syncDependentsSpy).not.toHaveBeenCalled();
            expect(syncSpy).toHaveBeenCalledWith(
                'Set RSB',
                'RSB: 10',
                'RIGHT RIGHT 20',
                'right',
                expect.objectContaining({
                    changedDrawingTargets: [
                        { glyphName: 'l', layerId: 'layer-1' },
                        { glyphName: 'n', layerId: 'layer-1' },
                        { glyphName: 'a', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'l', layerId: 'layer-1' },
                        { glyphName: 'n', layerId: 'layer-1' },
                        { glyphName: 'a', layerId: 'layer-1' }
                    ]
                }),
                {
                    editSource: 'mouse-drag-sidebearing',
                    changeSource: 'keyboard-sidebearing',
                    editType: null
                }
            );
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            glyphModelSpy.mockRestore();
            syncDependentsSpy.mockRestore();
            getSidebearingSpy.mockRestore();
            syncSpy.mockRestore();
            applyMetricsSpy.mockRestore();
            refreshFinalSpy.mockRestore();
            computeClosureSpy.mockRestore();
            updatePropertyPanelSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('sidebearing mouseup waits for live dependent refresh before final YDoc sync', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        let resolveLiveRefresh;
        const liveRefresh = new Promise((resolve) => {
            resolveLiveRefresh = resolve;
        });
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {});
        const refreshFinalSidebearingSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'refreshFinalSidebearingWorkerStateBeforeCommit'
            )
            .mockResolvedValue();
        const drainLiveRefreshSpy = jest
            .spyOn(
                canvas.outlineEditor.liveDragEditFunnel,
                'drainAndClearQueued'
            )
            .mockReturnValue(liveRefresh);
        const applyMetricsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockReturnValue({
                glyphName: 'l',
                nextWidth: 540,
                glyphAdvances: {},
                advancesRefreshed: false,
                affectedGlyphNames: new Set(['l', 'n'])
            });
        const collectTargetsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'collectMatchingDrawingWorkerReplayTargets'
            )
            .mockReturnValue([{ glyphName: 'l', layerId: 'layer-1' }]);
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const getSidebearingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDirectSidebearing')
            .mockReturnValue(20);

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            canvas.outlineEditor.drawingData = {
                width: 540,
                shapes: [],
                anchors: []
            };
            canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'l' }
            ]);
            canvas.getCurrentGlyphName = jest.fn(() => 'l');
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._dragType = 'sidebearing';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = 'RSB: 10';

            const mouseUpPromise = canvas.outlineEditor.onMouseUp({
                clientX: 10,
                clientY: 20
            });
            await Promise.resolve();

            expect(saveDrawingDataSpy).not.toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();
            expect(drainLiveRefreshSpy).toHaveBeenCalledTimes(1);

            resolveLiveRefresh();
            await mouseUpPromise;

            expect(
                refreshFinalSidebearingSpy.mock.invocationCallOrder[0]
            ).toBeLessThan(saveDrawingDataSpy.mock.invocationCallOrder[0]);
            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'mouse-drag-sidebearing',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(syncSpy).toHaveBeenCalledWith(
                'Set RSB',
                'RSB: 10',
                'RIGHT 20',
                null,
                expect.objectContaining({
                    changedDrawingTargets: [
                        { glyphName: 'l', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'l', layerId: 'layer-1' }
                    ]
                }),
                {
                    editSource: 'mouse-drag-sidebearing',
                    changeSource: 'keyboard-sidebearing',
                    editType: null
                }
            );
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            drainLiveRefreshSpy.mockRestore();
            refreshFinalSidebearingSpy.mockRestore();
            getSidebearingSpy.mockRestore();
            syncSpy.mockRestore();
            collectTargetsSpy.mockRestore();
            applyMetricsSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('sidebearing mouseup keeps session through drain and clears preview overlay', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const originalClearLiveDragPreview = fontManager.clearLiveDragPreview;
        let sawDraggingDuringDrain = false;
        const clearLiveDragPreviewSpy = jest.fn();
        const drainLiveRefreshSpy = jest
            .spyOn(
                canvas.outlineEditor.liveDragEditFunnel,
                'drainAndClearQueued'
            )
            .mockImplementation(async () => {
                sawDraggingDuringDrain =
                    canvas.outlineEditor.isDraggingSidebearing;
            });
        const refreshFinalSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'refreshFinalSidebearingWorkerStateBeforeCommit'
            )
            .mockReturnValue(undefined);
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {});
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const getSidebearingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDirectSidebearing')
            .mockReturnValue(20);
        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const glyphModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
            .mockReturnValue({ name: 'l' });

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();
            fontManager.clearLiveDragPreview = clearLiveDragPreviewSpy;

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            canvas.outlineEditor.drawingData = {
                width: 540,
                shapes: [],
                anchors: []
            };
            canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'l' }
            ]);
            canvas.getCurrentGlyphName = jest.fn(() => 'l');
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._dragType = 'sidebearing';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = 'RSB: 10';
            canvas.outlineEditor._pendingSidebearingCommitSync = {
                changedDrawingTargets: [{ glyphName: 'l', layerId: 'layer-1' }],
                workerReplayTargets: [{ glyphName: 'l', layerId: 'layer-1' }],
                affectedGlyphNames: new Set(['l']),
                recomposeTargets: []
            };

            await canvas.outlineEditor.onMouseUp({ clientX: 10, clientY: 20 });

            expect(sawDraggingDuringDrain).toBe(true);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalled();
            expect(canvas.outlineEditor.isDraggingSidebearing).toBe(false);
            expect(refreshFinalSpy).toHaveBeenCalled();
            expect(syncSpy).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            fontManager.clearLiveDragPreview = originalClearLiveDragPreview;
            drainLiveRefreshSpy.mockRestore();
            refreshFinalSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            syncSpy.mockRestore();
            getSidebearingSpy.mockRestore();
            updatePropertyPanelSpy.mockRestore();
            glyphModelSpy.mockRestore();
        }
    });

    test('anchor mouseup keeps session through drain and clears preview overlay', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const originalClearLiveDragPreview = fontManager.clearLiveDragPreview;
        let sawDraggingDuringDrain = false;
        const clearLiveDragPreviewSpy = jest.fn();
        const drainLiveRefreshSpy = jest
            .spyOn(
                canvas.outlineEditor.liveDragEditFunnel,
                'drainAndClearQueued'
            )
            .mockImplementation(async () => {
                sawDraggingDuringDrain = canvas.outlineEditor.isDraggingAnchor;
            });
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {});
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const closureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                recomposeTargets: [],
                invalidateTargets: [],
                allTargets: [{ glyphName: 'A', layerId: 'layer-1' }]
            });
        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const glyphModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
            .mockReturnValue({ name: 'A' });
        const buildAnchorDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildAnchorDesc')
            .mockReturnValue('top: 205,805');

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();
            fontManager.clearLiveDragPreview = clearLiveDragPreviewSpy;

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.selectedAnchors = [0];
            canvas.outlineEditor.drawingData = {
                width: 617,
                shapes: [],
                anchors: [{ name: 'top', x: 205, y: 805 }]
            };
            canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'A' }
            ]);
            canvas.getCurrentGlyphName = jest.fn(() => 'A');
            canvas.outlineEditor.isDraggingAnchor = true;
            canvas.outlineEditor._dragType = 'anchor';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = 'top: 200,800';

            await canvas.outlineEditor.onMouseUp({ clientX: 10, clientY: 20 });

            expect(sawDraggingDuringDrain).toBe(true);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalled();
            expect(canvas.outlineEditor.isDraggingAnchor).toBe(false);
            expect(syncSpy).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            fontManager.clearLiveDragPreview = originalClearLiveDragPreview;
            drainLiveRefreshSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            syncSpy.mockRestore();
            closureSpy.mockRestore();
            updatePropertyPanelSpy.mockRestore();
            glyphModelSpy.mockRestore();
            buildAnchorDescSpy.mockRestore();
        }
    });

    test('sidebearing mouseup discards queued live refresh frames before final YDoc sync', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalCurrentFont = fontManager.currentFont;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        let resolveLiveRefresh;
        const liveRefresh = new Promise((resolve) => {
            resolveLiveRefresh = resolve;
        });
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {});
        const applyMetricsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockReturnValue({
                glyphName: 'l',
                nextWidth: 540,
                glyphAdvances: {},
                advancesRefreshed: false,
                affectedGlyphNames: new Set(['l', 'n'])
            });
        const collectTargetsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'collectMatchingDrawingWorkerReplayTargets'
            )
            .mockReturnValue([{ glyphName: 'l', layerId: 'layer-1' }]);
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const syncDependentsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'syncDependentGlyphsAfterSidebearingEdit'
            )
            .mockImplementation(() => liveRefresh);
        const syncEditorDrawingSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'syncEditorDrawingIntoModelForRecomposition'
            )
            .mockImplementation(() => {});
        const previewSpy = jest
            .spyOn(fontManager, 'stageLiveDragPreviewFromModel')
            .mockImplementation(() => liveRefresh);
        const computeClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [{ glyphName: 'l', layerId: 'layer-1' }],
                recomposeTargets: [],
                invalidateTargets: [],
                dependentTargets: [],
                affectedGlyphNames: new Set(['l']),
                recomposeGlyphNames: new Set(),
                invalidateGlyphNames: new Set()
            });
        const refreshFinalSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'refreshFinalSidebearingWorkerStateBeforeCommit'
            )
            .mockImplementation(async () => {
                canvas.outlineEditor._pendingSidebearingCommitSync = {
                    changedDrawingTargets: [
                        { glyphName: 'l', layerId: 'layer-1' }
                    ],
                    workerReplayTargets: [
                        { glyphName: 'l', layerId: 'layer-1' }
                    ],
                    affectedGlyphNames: new Set(['l']),
                    recomposeTargets: []
                };
            });
        const drainLiveRefreshSpy = jest.spyOn(
            canvas.outlineEditor.liveDragEditFunnel,
            'drainAndClearQueued'
        );
        const getSidebearingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDirectSidebearing')
            .mockReturnValue(20);
        const glyphModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
            .mockReturnValue({ name: 'l' });
        const explicitDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentExplicitDrawingCacheInput')
            .mockReturnValue(null);
        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                ...(originalCurrentFont || {}),
                fontModel: {
                    ...(originalCurrentFont?.fontModel || {}),
                    findGlyph: jest.fn(() => ({
                        findDrawingById: jest.fn(() => null)
                    }))
                }
            });

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            canvas.outlineEditor.drawingData = {
                width: 540,
                shapes: [],
                anchors: []
            };
            canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'l' }
            ]);
            canvas.getCurrentGlyphName = jest.fn(() => 'l');
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._dragType = 'sidebearing';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = 'RSB: 10';
            canvas.outlineEditor._lastLiveSidebearingPreviewTargets = [
                { glyphName: 'l', layerId: 'layer-1' }
            ];

            canvas.outlineEditor.queueLiveVisibleSidebearingDependentRefresh();
            await Promise.resolve();
            canvas.outlineEditor.queueLiveVisibleSidebearingDependentRefresh();

            expect(previewSpy).toHaveBeenCalledTimes(1);
            expect(syncDependentsSpy).not.toHaveBeenCalled();
            // Funnel is stage-only — tick owns recomposition.
            expect(computeClosureSpy).not.toHaveBeenCalled();

            const mouseUpPromise = canvas.outlineEditor.onMouseUp({
                clientX: 10,
                clientY: 20
            });
            await Promise.resolve();

            expect(saveDrawingDataSpy).not.toHaveBeenCalled();
            expect(drainLiveRefreshSpy).toHaveBeenCalledTimes(1);

            resolveLiveRefresh();
            await mouseUpPromise;

            expect(previewSpy).toHaveBeenCalledTimes(1);
            expect(refreshFinalSpy).toHaveBeenCalled();
            expect(syncSpy).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            drainLiveRefreshSpy.mockRestore();
            currentFontSpy.mockRestore();
            updatePropertyPanelSpy.mockRestore();
            explicitDrawingSpy.mockRestore();
            glyphModelSpy.mockRestore();
            getSidebearingSpy.mockRestore();
            syncDependentsSpy.mockRestore();
            syncEditorDrawingSpy.mockRestore();
            previewSpy.mockRestore();
            computeClosureSpy.mockRestore();
            refreshFinalSpy.mockRestore();
            syncSpy.mockRestore();
            collectTargetsSpy.mockRestore();
            applyMetricsSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('anchor live drag refresh runs the generic drift check after worker refresh', async () => {
        const originalCurrentFont = fontManager.currentFont;
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                ...(originalCurrentFont || {}),
                fontModel: {
                    ...(originalCurrentFont?.fontModel || {}),
                    findGlyph: jest.fn(() => ({
                        findDrawingById: jest.fn(() => null)
                    }))
                }
            });
        const scopeSpy = jest
            .spyOn(canvas.outlineEditor, 'getCachedAnchorDragScopeGlyphNames')
            .mockReturnValue(new Set(['a', 'adieresis']));
        const rebuildSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'rebuildAutomaticCompositesForCurrentEditedGlyph'
            )
            .mockReturnValue(new Set(['a', 'adieresis']));
        const syncEditorDrawingSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'syncEditorDrawingIntoModelForRecomposition'
            )
            .mockImplementation(() => {});
        const computeClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [
                    { glyphName: 'a', layerId: 'layer-1' },
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                recomposeTargets: [
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                invalidateTargets: [],
                dependentTargets: [
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                affectedGlyphNames: new Set(['a', 'adieresis']),
                recomposeGlyphNames: new Set(['adieresis']),
                invalidateGlyphNames: new Set()
            });
        const previewSpy = jest
            .spyOn(fontManager, 'stageLiveDragPreviewFromModel')
            .mockResolvedValue();
        const glyphModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
            .mockReturnValue({ name: 'a' });

        try {
            canvas.outlineEditor.active = true;
            canvas.outlineEditor.isDraggingAnchor = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.drawingData = {
                width: 500,
                shapes: [],
                anchors: []
            };

            canvas.outlineEditor.queueLiveVisibleAnchorDependentRefresh();
            await canvas.outlineEditor.liveDragEditFunnel.drainAndClearQueued();

            expect(rebuildSpy).not.toHaveBeenCalled();
            // Closure runs once in prepare (before queue), not again in funnel.
            expect(computeClosureSpy).toHaveBeenCalledTimes(1);
            expect(computeClosureSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    scope: 'visible',
                    editKinds: expect.any(Set)
                })
            );
            expect(previewSpy).toHaveBeenCalledWith(
                expect.any(Array),
                'layer-1',
                expect.objectContaining({
                    layerTargets: expect.any(Array)
                })
            );
        } finally {
            currentFontSpy.mockRestore();
            scopeSpy.mockRestore();
            rebuildSpy.mockRestore();
            syncEditorDrawingSpy.mockRestore();
            computeClosureSpy.mockRestore();
            previewSpy.mockRestore();
            glyphModelSpy.mockRestore();
        }
    });

    test('outline live drag stages a transient preview instead of mutating the worker cache', async () => {
        const originalCurrentFont = fontManager.currentFont;
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                ...(originalCurrentFont || {}),
                fontModel: originalCurrentFont?.fontModel || {}
            });
        const previewSpy = jest
            .spyOn(fontManager, 'stageLiveDragPreviewFromModel')
            .mockResolvedValue();
        const explicitDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentExplicitDrawingCacheInput')
            .mockReturnValue({
                glyphName: 'a',
                layerId: 'layer-1',
                layerData: {
                    id: 'layer-1',
                    width: 500,
                    shapes: [],
                    anchors: [],
                    guides: []
                }
            });
        const collectTargetsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'collectMatchingDrawingWorkerReplayTargets'
            )
            .mockReturnValue([
                { glyphName: 'a', layerId: 'layer-1' },
                { glyphName: 'adieresis', layerId: 'layer-1' }
            ]);

        try {
            canvas.outlineEditor.active = true;
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.queueLiveVisibleOutlineDependentRefresh(
                'mouse-drag-outline',
                new Set(['a', 'adieresis'])
            );
            await canvas.outlineEditor.liveDragEditFunnel.drainAndClearQueued();

            expect(previewSpy).toHaveBeenCalledWith(
                [
                    { glyphName: 'a', layerId: 'layer-1' },
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                'layer-1',
                expect.objectContaining({
                    dispatchGlyphChanged: false,
                    layerTargets: [
                        { glyphName: 'a', layerId: 'layer-1' },
                        { glyphName: 'adieresis', layerId: 'layer-1' }
                    ]
                })
            );
        } finally {
            collectTargetsSpy.mockRestore();
            explicitDrawingSpy.mockRestore();
            previewSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('selection resize mirrors component transforms into the model before drag commit', () => {
        const modelComponent = {
            transform: {
                translation: [0, 0],
                scale: [1, 1],
                rotation: 0,
                skew: [0, 0],
                order: 'RestOfTheWorld'
            }
        };
        const drawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingModel')
            .mockReturnValue({
                shapes: [
                    {
                        isComponent: () => true,
                        asComponent: () => modelComponent
                    }
                ]
            });
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 200, glyphY: 200 });
        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const renderSpy = jest
            .spyOn(canvas, 'render')
            .mockImplementation(() => {});
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );

        try {
            canvas.outlineEditor.drawingData = {
                id: 'layer-1',
                width: 500,
                shapes: [
                    {
                        reference: 'acutecomb',
                        transform: {
                            translation: [0, 0],
                            scale: [1, 1],
                            rotation: 0,
                            skew: [0, 0],
                            order: 'RestOfTheWorld'
                        }
                    }
                ],
                anchors: [],
                guides: []
            };
            canvas.outlineEditor.selectionResizeSnapshot = {
                bounds: {
                    minX: 0,
                    minY: 0,
                    maxX: 100,
                    maxY: 100,
                    centerX: 50,
                    centerY: 50
                },
                handle: {
                    x: 100,
                    y: 100,
                    actualX: 100,
                    actualY: 100,
                    xRole: 1,
                    yRole: 1
                },
                points: [],
                anchors: [],
                components: [
                    {
                        componentIndex: 0,
                        transform: [1, 0, 0, 1, 0, 0],
                        usesArrayTransform: false
                    }
                ],
                includesGeometry: true,
                includesAnchors: false
            };
            canvas.outlineEditor._lastPropertyPanelUpdateTime = 0;

            canvas.outlineEditor.handleSelectionResizeDrag({
                clientX: 200,
                clientY: 200
            });

            expect(modelComponent.transform.scale).toEqual([2, 2]);
            expect(
                canvas.outlineEditor.drawingData.shapes[0].transform.scale
            ).toEqual([2, 2]);
            expect(updatePropertyPanelSpy).toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();
        } finally {
            syncSpy.mockRestore();
            renderSpy.mockRestore();
            updatePropertyPanelSpy.mockRestore();
            pointerSpy.mockRestore();
            drawingModelSpy.mockRestore();
        }
    });

    test('point drag that returns to original position does not sync to YDoc', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.drawingData = {
                id: 'layer-1',
                width: 520,
                master: { type: 'DefaultForMaster', master: 'layer-1' },
                shapes: [
                    {
                        nodes: [
                            { x: 80, y: 180, nodetype: 'Line', smooth: false },
                            { x: 105, y: 282, nodetype: 'Line', smooth: false },
                            { x: 160, y: 210, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            };
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 1
            };

            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementationOnce(() => ({ glyphX: 105, glyphY: 282 }))
                .mockImplementationOnce(() => ({ glyphX: 120, glyphY: 300 }))
                .mockImplementationOnce(() => ({ glyphX: 105, glyphY: 282 }));

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            await canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 });

            expect(window.changeBridge.beginTransaction).toHaveBeenCalledWith(
                'Drag point',
                null,
                expect.objectContaining({
                    compileChangeSource: 'mouse-drag-outline',
                    compileEditType: null
                })
            );
            expect(syncSpy).not.toHaveBeenCalled();
            expect(
                window.changeBridge.syncGlyphFromJson
            ).not.toHaveBeenCalled();
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();

            pointerSpy.mockRestore();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
        }
    });

    test('shift-click on an on-curve point still toggles selection instead of starting a drag', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line', smooth: false },
                        { x: 100, y: 0, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        };
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };

        canvas.outlineEditor.onSingleClick({
            clientX: 10,
            clientY: 20,
            detail: 1,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.isDraggingPoint).toBe(false);
    });

    test('cmd-click on a point cuts instead of toggling selection when something is already selected', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line', smooth: false },
                        { x: 100, y: 0, nodetype: 'Line', smooth: false },
                        { x: 200, y: 0, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };
        const beginSpy = jest.spyOn(canvas.outlineEditor, 'beginCanvasEdit');
        const cutSpy = jest
            .spyOn(canvas.outlineEditor, 'cutPathAtNode')
            .mockReturnValue(true);

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(cutSpy).toHaveBeenCalledWith(
                {
                    contourIndex: 0,
                    nodeIndex: 1
                },
                beginSpy.mock.results[0].value
            );
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 0 }
            ]);
        } finally {
            cutSpy.mockRestore();
        }
    });

    test('point drag with metrics-key side change still syncs even if point description matches', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalWindowPatchSyncEngine = window.patchSyncEngine;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );
        const buildNodeDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildNodeDesc')
            .mockReturnValue('(105, 282)');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = "node '(105, 282)'";
            canvas.outlineEditor._metricsKeyEditedSide = 'left';

            await canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 });

            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'mouse-drag-outline',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(syncSpy).toHaveBeenCalledWith(
                'Drag point',
                "node '(105, 282)'",
                'LEFT (105, 282)',
                'left',
                {
                    changedDrawingTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            window.patchSyncEngine = originalWindowPatchSyncEngine;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            buildNodeDescSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('point drag mouseup waits for final layer save before YDoc sync', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalWindowPatchSyncEngine = window.patchSyncEngine;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const buildNodeDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildNodeDesc')
            .mockReturnValue('(105, 282)');
        let resolveSave;
        const savePromise = new Promise((resolve) => {
            resolveSave = resolve;
        });
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockReturnValue(savePromise);

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = "node '(105, 282)'";

            const mouseUpPromise = canvas.outlineEditor.onMouseUp({
                clientX: 13,
                clientY: 23
            });

            expect(syncSpy).not.toHaveBeenCalled();

            resolveSave();
            await mouseUpPromise;

            expect(syncSpy).toHaveBeenCalledWith(
                'Drag point',
                "node '(105, 282)'",
                '(105, 282)',
                null,
                {
                    changedDrawingTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            window.patchSyncEngine = originalWindowPatchSyncEngine;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            syncSpy.mockRestore();
            buildNodeDescSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('point drag mouseup rejection skips YDoc sync and resets drag bookkeeping', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalWindowPatchSyncEngine = window.patchSyncEngine;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const changeBridgeInit = require('../js/change-bridge-init');
        const queueCanvasRefreshSpy = jest.spyOn(
            changeBridgeInit,
            'queueCanvasRefreshFromCommittedModel'
        );
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const saveError = new Error('invalid width');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockRejectedValue(saveError);

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = "node '(105, 282)'";
            canvas.outlineEditor._pointDragDeltaX = -12;
            canvas.outlineEditor._sidebearingAffectedGlyphNames = new Set([
                'A'
            ]);
            canvas.outlineEditor.pendingRemoteRefreshAfterDrag = true;

            await expect(
                canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 })
            ).resolves.toBeUndefined();

            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'mouse-drag-outline',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(syncSpy).not.toHaveBeenCalled();
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();
            expect(canvas.outlineEditor._hasMoved).toBe(false);
            expect(canvas.outlineEditor._preDragDesc).toBe(null);
            expect(canvas.outlineEditor._dragType).toBe(null);
            expect(canvas.outlineEditor._pointDragDeltaX).toBe(0);
            expect(
                canvas.outlineEditor._sidebearingAffectedGlyphNames.size
            ).toBe(0);
            expect(canvas.outlineEditor.pendingRemoteRefreshAfterDrag).toBe(
                false
            );
            expect(queueCanvasRefreshSpy).toHaveBeenCalledTimes(1);
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            window.patchSyncEngine = originalWindowPatchSyncEngine;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            syncSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            queueCanvasRefreshSpy.mockRestore();
        }
    });

    test('point drag with left metrics key syncs when recorded x delta changed', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalWindowPatchSyncEngine = window.patchSyncEngine;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );
        const buildNodeDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildNodeDesc')
            .mockReturnValue('(105, 282)');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);
        const getCurrentDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingModel')
            .mockReturnValue({
                resolveMetricsKey: jest.fn((side) =>
                    side === 'left'
                        ? { input: '=60', value: 60, error: null }
                        : { input: undefined, value: null, error: null }
                )
            });

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = "node '(105, 282)'";
            canvas.outlineEditor._metricsKeyEditedSide = null;
            canvas.outlineEditor._pointDragDeltaX = -18;

            await canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 });

            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'mouse-drag-outline',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(syncSpy).toHaveBeenCalledWith(
                'Drag point',
                "node '(105, 282)'",
                'LEFT (105, 282)',
                'left',
                {
                    changedDrawingTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            window.patchSyncEngine = originalWindowPatchSyncEngine;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            buildNodeDescSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            getCurrentDrawingModelSpy.mockRestore();
        }
    });

    test('syncCurrentExactDrawingDataFromModel preserves working-copy geometry when the exact model snapshot omits it', () => {
        const currentDrawingData = {
            id: 'layer-1',
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, type: 'l' },
                        { x: 100, y: 0, type: 'l' }
                    ],
                    closed: false
                }
            ],
            anchors: [{ name: 'top', x: 50, y: 700 }],
            guides: [],
            format_specific: { test: true }
        };
        const getCurrentDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingDataFromStack')
            .mockReturnValue(currentDrawingData);
        const getCurrentDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingModel')
            .mockReturnValue({
                toJSON: jest.fn(() => ({
                    id: 'layer-1'
                }))
            });

        try {
            canvas.outlineEditor.syncCurrentExactDrawingDataFromModel();

            expect(currentDrawingData.width).toBe(520);
            expect(currentDrawingData.shapes).toEqual([
                {
                    nodes: [
                        { x: 0, y: 0, type: 'l' },
                        { x: 100, y: 0, type: 'l' }
                    ],
                    closed: false
                }
            ]);
            expect(currentDrawingData.anchors).toEqual([
                { name: 'top', x: 50, y: 700 }
            ]);
            expect(currentDrawingData.format_specific).toEqual({ test: true });
        } finally {
            getCurrentDrawingDataSpy.mockRestore();
            getCurrentDrawingModelSpy.mockRestore();
        }
    });

    test('syncCurrentExactDrawingDataFromModel keeps vertical metrics across repeated model merges', () => {
        const verticalMetrics = { Ascender: 800, Descender: -200 };
        const currentDrawingData = {
            id: 'layer-1',
            width: 520,
            shapes: [],
            anchors: [],
            guides: [],
            _verticalMetrics: { ...verticalMetrics }
        };
        canvas.outlineEditor.renderVerticalMetrics = { ...verticalMetrics };
        const getCurrentDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingDataFromStack')
            .mockReturnValue(currentDrawingData);
        const getCurrentDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingModel')
            .mockReturnValue({
                toJSON: jest.fn(() => ({
                    id: 'layer-1',
                    width: 530
                }))
            });

        try {
            canvas.outlineEditor.syncCurrentExactDrawingDataFromModel();
            canvas.outlineEditor.syncCurrentExactDrawingDataFromModel();

            expect(currentDrawingData._verticalMetrics).toEqual(
                verticalMetrics
            );
            expect(canvas.outlineEditor.renderVerticalMetrics).toEqual(
                verticalMetrics
            );
        } finally {
            getCurrentDrawingDataSpy.mockRestore();
            getCurrentDrawingModelSpy.mockRestore();
        }
    });

    test('applyExactSelectedDrawingData preserves existing exact-layer geometry when the incoming exact snapshot omits it', () => {
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, type: 'l' },
                        { x: 100, y: 0, type: 'l' }
                    ],
                    closed: false
                }
            ],
            anchors: [{ name: 'top', x: 50, y: 700 }],
            guides: [],
            format_specific: { test: true },
            isInterpolated: false
        };
        const isEditingComponentSpy = jest
            .spyOn(canvas.outlineEditor, 'isEditingComponent')
            .mockReturnValue(false);

        try {
            canvas.outlineEditor.applyExactSelectedDrawingData(
                { id: 'layer-1' },
                null
            );

            expect(canvas.outlineEditor.drawingData.width).toBe(520);
            expect(canvas.outlineEditor.drawingData.shapes).toEqual([
                {
                    nodes: [
                        { x: 0, y: 0, type: 'l' },
                        { x: 100, y: 0, type: 'l' }
                    ],
                    closed: false
                }
            ]);
            expect(canvas.outlineEditor.drawingData.anchors).toEqual([
                { name: 'top', x: 50, y: 700 }
            ]);
            expect(canvas.outlineEditor.drawingData.format_specific).toEqual({
                test: true
            });
        } finally {
            isEditingComponentSpy.mockRestore();
        }
    });

    test('applyExactSelectedDrawingData keeps a background root when entering a nested component', () => {
        const backgroundShapes = [
            {
                reference: 'a'
            }
        ];
        canvas.outlineEditor.drawingData = {
            id: 'master-layer.bg',
            width: 500,
            shapes: backgroundShapes,
            isInterpolated: false
        };
        canvas.outlineEditor.glyphStack = 'b@master-layer.bg>0:a@master-layer';
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        jest.spyOn(canvas.outlineEditor, 'getRootDrawingModel').mockReturnValue(
            {
                id: 'master-layer.bg',
                is_background: true
            }
        );
        jest.spyOn(
            canvas.outlineEditor,
            'getCurrentDrawingModel'
        ).mockReturnValue({
            id: 'master-layer',
            is_background: false
        });

        canvas.outlineEditor.applyExactSelectedDrawingData(
            {
                id: 'master-layer',
                width: 400,
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Line' },
                            { x: 80, y: 0, nodetype: 'Line' },
                            { x: 80, y: 80, nodetype: 'Line' }
                        ],
                        closed: true
                    }
                ]
            },
            {
                id: 'master-layer',
                width: 500,
                shapes: []
            }
        );

        expect(canvas.outlineEditor.drawingData.id).toBe('master-layer.bg');
        expect(canvas.outlineEditor.drawingData.shapes[0].reference).toBe('a');
        const nestedShapes =
            canvas.outlineEditor.getCurrentDrawingDataFromStack().shapes;
        expect(nestedShapes).toHaveLength(1);
        expect(nestedShapes[0].closed).toBe(true);
        expect(nestedShapes[0].nodes).toEqual([
            { x: 0, y: 0, nodetype: 'Line' },
            { x: 80, y: 0, nodetype: 'Line' },
            { x: 80, y: 80, nodetype: 'Line' }
        ]);
    });

    test('serializeDrawingDataAsInterpolationPayload preserves omitted nested component layer fields', () => {
        const serialized =
            canvas.outlineEditor.serializeDrawingDataAsInterpolationPayload({
                width: 520,
                shapes: [
                    {
                        reference: 'acutecomb',
                        layerData: {
                            format_specific: { nested: true }
                        }
                    }
                ]
            });

        expect(serialized.shapes[0].layerData.width).toBeUndefined();
        expect(serialized.shapes[0].layerData.shapes).toBeUndefined();
        expect(serialized.shapes[0].layerData.anchors).toBeUndefined();
        expect(serialized.shapes[0].layerData.format_specific).toBeUndefined();
    });

    test('preserveMissingDrawingFields strips synthesized nested component layer empties', () => {
        const preserved = canvas.outlineEditor.preserveMissingDrawingFields(
            {
                width: 520,
                shapes: [
                    {
                        reference: 'acutecomb',
                        layerData: {
                            width: 0,
                            shapes: [],
                            anchors: [],
                            format_specific: { nested: true }
                        }
                    }
                ]
            },
            {
                width: 520,
                shapes: [
                    {
                        reference: 'acutecomb',
                        layerData: {
                            format_specific: { nested: true }
                        }
                    }
                ]
            }
        );

        expect(preserved.shapes[0].layerData.width).toBeUndefined();
        expect(preserved.shapes[0].layerData.shapes).toBeUndefined();
        expect(preserved.shapes[0].layerData.anchors).toBeUndefined();
        expect(preserved.shapes[0].layerData.format_specific).toEqual({
            nested: true
        });
    });

    test('point drag with left metrics key keeps cumulative x delta across compensated straight-left moves', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalWindowPatchSyncEngine = window.patchSyncEngine;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );
        const buildNodeDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildNodeDesc')
            .mockReturnValue('(105, 282)');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);
        const getCurrentDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingModel')
            .mockReturnValue({
                resolveMetricsKey: jest.fn((side) =>
                    side === 'left'
                        ? { input: '=60', value: 60, error: null }
                        : { input: undefined, value: null, error: null }
                )
            });
        const applyMetricsKeysSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockImplementation(() => {
                const node =
                    canvas.outlineEditor.drawingData.shapes[0].nodes[1];
                node.x = 105;
                node.y = 282;
                canvas.outlineEditor._metricsKeyEditedSide = null;
                return null;
            });

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.drawingData = {
                id: 'layer-1',
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 80, y: 180, nodetype: 'Line', smooth: false },
                            { x: 105, y: 282, nodetype: 'Line', smooth: false },
                            { x: 160, y: 210, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            };
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 1
            };
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 1 }
            ];
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._preDragDesc = "node '(105, 282)'";
            canvas.outlineEditor.lastGlyphX = null;
            canvas.outlineEditor.lastGlyphY = null;
            canvas.outlineEditor._pointDragDeltaX = 0;

            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementationOnce(() => ({ glyphX: 105, glyphY: 282 }))
                .mockImplementationOnce(() => ({ glyphX: 95, glyphY: 282 }))
                .mockImplementationOnce(() => ({ glyphX: 85, glyphY: 282 }));

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            expect(canvas.outlineEditor._pointDragDeltaX).toBeLessThan(-0.01);

            await canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 });

            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'mouse-drag-outline',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(syncSpy).toHaveBeenCalledWith(
                'Drag point',
                "node '(105, 282)'",
                'LEFT (105, 282)',
                'left',
                {
                    changedDrawingTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();

            pointerSpy.mockRestore();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            window.patchSyncEngine = originalWindowPatchSyncEngine;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            buildNodeDescSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            getCurrentDrawingModelSpy.mockRestore();
            applyMetricsKeysSpy.mockRestore();
        }
    });

    test('point drag throttles metrics-key recompute to live refresh frames and mouseup persistence', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const originalOpenedFonts = fontManager.openedFonts;
        const originalCurrentFontId = fontManager.currentFontId;
        const originalWindowFontManager = window.fontManager;
        const originalStageLiveDragPreviewFromModel =
            fontManager.stageLiveDragPreviewFromModel;
        const originalClearLiveDragPreview = fontManager.clearLiveDragPreview;
        const applyMetricsKeysSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockReturnValue({
                glyphName: 'A',
                nextWidth: 520,
                glyphAdvances: { A: 520 },
                advancesRefreshed: true,
                affectedGlyphNames: new Set(['A'])
            });
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const buildNodeDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildNodeDesc')
            .mockReturnValue('(95, 282)');
        const renderSpy = jest
            .spyOn(canvas, 'render')
            .mockImplementation(() => {});
        const propertySpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementationOnce(() => ({ glyphX: 105, glyphY: 282 }))
            .mockImplementationOnce(() => ({ glyphX: 100, glyphY: 282 }))
            .mockImplementationOnce(() => ({ glyphX: 95, glyphY: 282 }))
            .mockImplementationOnce(() => ({ glyphX: 90, glyphY: 282 }));
        const scheduledFlushes = [];
        const setTimeoutSpy = jest
            .spyOn(window, 'setTimeout')
            .mockImplementation((callback) => {
                scheduledFlushes.push(callback);
                return 1;
            });
        const clearTimeoutSpy = jest
            .spyOn(window, 'clearTimeout')
            .mockImplementation(() => {});
        const nowSpy = jest
            .spyOn(performance, 'now')
            .mockImplementationOnce(() => 10)
            .mockImplementationOnce(() => 20)
            .mockImplementationOnce(() => 60)
            .mockImplementationOnce(() => 60)
            .mockImplementationOnce(() => 110)
            .mockImplementation(() => 110);
        const requestRecompileWithoutDataChange = jest.fn();
        const stageLiveDragPreviewFromModelSpy = jest
            .fn()
            .mockResolvedValue(undefined);
        const clearLiveDragPreviewSpy = jest.fn();

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();
            window.fontManager = fontManager;
            fontManager.openedFonts = new Map([
                [
                    'test-font',
                    {
                        requestRecompileWithoutDataChange
                    }
                ]
            ]);
            fontManager.currentFontId = 'test-font';
            fontManager.stageLiveDragPreviewFromModel =
                stageLiveDragPreviewFromModelSpy;
            fontManager.clearLiveDragPreview = clearLiveDragPreviewSpy;

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.drawingData = {
                id: 'layer-1',
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 80, y: 180, nodetype: 'Line', smooth: false },
                            { x: 105, y: 282, nodetype: 'Line', smooth: false },
                            { x: 160, y: 210, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            };
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 1 }
            ];
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._preDragDesc = "node '(105, 282)'";
            canvas.outlineEditor.lastGlyphX = null;
            canvas.outlineEditor.lastGlyphY = null;
            canvas.outlineEditor._lastDragSaveTime = 0;
            canvas.viewportManager.panX = 100;

            canvas.outlineEditor._handleDrag({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false
            });
            canvas.outlineEditor._handleDrag({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false
            });
            canvas.outlineEditor._handleDrag({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: false
            });

            expect(applyMetricsKeysSpy).toHaveBeenCalledTimes(0);
            expect(saveDrawingDataSpy).toHaveBeenCalledTimes(0);
            expect(scheduledFlushes).toHaveLength(1);
            expect(canvas.viewportManager.panX).toBe(100);

            scheduledFlushes.shift()();
            await Promise.resolve();
            await canvas.outlineEditor.liveDragEditFunnel.drainAndClearQueued();

            expect(applyMetricsKeysSpy).toHaveBeenCalledTimes(1);
            expect(saveDrawingDataSpy).toHaveBeenCalledTimes(0);
            expect(stageLiveDragPreviewFromModelSpy).toHaveBeenCalledTimes(1);
            expect(stageLiveDragPreviewFromModelSpy).toHaveBeenCalledWith(
                [{ glyphName: 'A', layerId: 'layer-1' }],
                'layer-1',
                expect.objectContaining({
                    dispatchGlyphChanged: false
                })
            );
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);

            canvas.outlineEditor._hasMoved = true;
            await canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 });

            expect(applyMetricsKeysSpy).toHaveBeenCalledTimes(1);
            expect(saveDrawingDataSpy).toHaveBeenCalledTimes(1);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(saveDrawingDataSpy).toHaveBeenNthCalledWith(
                1,
                'mouse-drag-outline',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(canvas.viewportManager.panX).toBe(100);
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            fontManager.openedFonts = originalOpenedFonts;
            fontManager.currentFontId = originalCurrentFontId;
            window.fontManager = originalWindowFontManager;
            fontManager.stageLiveDragPreviewFromModel =
                originalStageLiveDragPreviewFromModel;
            fontManager.clearLiveDragPreview = originalClearLiveDragPreview;
            applyMetricsKeysSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            syncSpy.mockRestore();
            buildNodeDescSpy.mockRestore();
            renderSpy.mockRestore();
            propertySpy.mockRestore();
            pointerSpy.mockRestore();
            setTimeoutSpy.mockRestore();
            clearTimeoutSpy.mockRestore();
            nowSpy.mockRestore();
        }
    });

    test('point drag keeps the last non-null interaction side for undo metadata when the final frame clears _metricsKeyEditedSide', async () => {
        const originalWindowChangeBridge = window.changeBridge;
        const originalWindowPatchSyncEngine = window.patchSyncEngine;
        const originalFlushPendingDebugEditingFontSaveAfterDrag =
            fontManager.flushPendingDebugEditingFontSaveAfterDrag;
        const syncSpy = jest.spyOn(
            canvas.outlineEditor,
            '_syncCurrentGlyphToYDoc'
        );
        const buildNodeDescSpy = jest
            .spyOn(canvas.outlineEditor, '_buildNodeDesc')
            .mockReturnValue('(205, 182)');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn(),
                recordChange: jest.fn(),
                recordAdd: jest.fn(),
                recordRemove: jest.fn()
            };
            window.patchSyncEngine = window.changeBridge;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag = jest.fn();

            canvas.outlineEditor.active = true;
            canvas.outlineEditor.currentGlyphName = 'A';
            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor._hasOpenDragTransaction = true;
            canvas.outlineEditor._dragType = 'point';
            canvas.outlineEditor._hasMoved = true;
            canvas.outlineEditor._preDragDesc = "node '(205, 182)'";
            canvas.outlineEditor._metricsKeyEditedSide = null;
            canvas.outlineEditor._metricsKeyInteractionSide = 'right';
            canvas.outlineEditor._pointDragDeltaX = 0;

            await canvas.outlineEditor.onMouseUp({ clientX: 13, clientY: 23 });

            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'mouse-drag-outline',
                'layer-1',
                { skipDirtyIndicator: true, suppressCompile: true }
            );
            expect(syncSpy).toHaveBeenCalledWith(
                'Drag point',
                "node '(205, 182)'",
                'RIGHT (205, 182)',
                'right',
                {
                    changedDrawingTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ],
                    fallbackDrawingId: 'layer-1',
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalled();
        } finally {
            window.changeBridge = originalWindowChangeBridge;
            window.patchSyncEngine = originalWindowPatchSyncEngine;
            fontManager.flushPendingDebugEditingFontSaveAfterDrag =
                originalFlushPendingDebugEditingFontSaveAfterDrag;
            buildNodeDescSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });
});

describe('OutlineEditor marquee selection', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    nodes: [
                        { x: 10, y: 10, nodetype: 'Line' },
                        { x: 40, y: 40, nodetype: 'Line' },
                        { x: 80, y: 80, nodetype: 'Line' }
                    ],
                    closed: false
                },
                {
                    reference: 'acutecomb',
                    transform: [1, 0, 0, 1, 20, 20]
                }
            ],
            anchors: [{ name: 'top', x: 30, y: 90 }],
            guides: []
        };
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredAnchorIndex = null;
        canvas.outlineEditor.hoveredComponentIndex = null;
        canvas.outlineEditor.hoveredGuideHandle = null;
        canvas.outlineEditor.hoveredSidebearingHandle = null;
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('clicking empty canvas clears selection of all object types', async () => {
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'left',
            editable: true
        };

        jest.spyOn(
            canvas.outlineEditor,
            'transformMouseToComponentSpace'
        ).mockReturnValueOnce({ glyphX: 0, glyphY: 0 });

        canvas.outlineEditor.onSingleClick({
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });
        await canvas.outlineEditor.onMouseUp({ clientX: 0, clientY: 0 });

        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
        expect(canvas.outlineEditor.selectedGuideHandle).toBe(null);
        expect(canvas.outlineEditor.selectedSidebearingHandle).toBe(null);
    });

    test('dragging on empty space replaces only node selection inside the rectangle', () => {
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };

        let pointer = { glyphX: 0, glyphY: 0 };
        jest.spyOn(
            canvas.outlineEditor,
            'transformMouseToComponentSpace'
        ).mockImplementation(() => ({ ...pointer }));

        canvas.outlineEditor.onSingleClick({
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });
        pointer = { glyphX: 50, glyphY: 50 };
        canvas.outlineEditor.onMouseMove({ clientX: 50, clientY: 50 });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
        expect(canvas.outlineEditor.selectedGuideHandle).toEqual({
            scope: 'drawing',
            index: 0
        });
    });

    test('shift-drag toggles nodes inside the rectangle and keeps unaffected nodes selected', () => {
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 2 }
        ];

        let pointer = { glyphX: 0, glyphY: 0 };
        jest.spyOn(
            canvas.outlineEditor,
            'transformMouseToComponentSpace'
        ).mockImplementation(() => ({ ...pointer }));

        canvas.outlineEditor.onSingleClick({
            shiftKey: true,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });
        pointer = { glyphX: 50, glyphY: 50 };
        canvas.outlineEditor.onMouseMove({ clientX: 50, clientY: 50 });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 2 },
            { contourIndex: 0, nodeIndex: 1 }
        ]);
    });
});

describe('GlyphCanvas property panel metrics edits', () => {
    let canvas;
    let originalLastChangeSource;
    let originalLastEditType;
    let originalRefreshGlyphsAfterModelBatch;
    let originalScheduleFullCompileDebounce;
    let originalOpenedFonts;
    let originalCurrentFontId;
    let originalWindowFontManager;
    let originalWindowGlyphCanvas;
    let originalAutoCompileManager;

    beforeEach(() => {
        document.body.innerHTML =
            '<div id="view-editor" class="focused"></div><div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        originalLastChangeSource = fontManager.lastChangeSource;
        originalLastEditType = fontManager.lastEditType;
        originalRefreshGlyphsAfterModelBatch =
            fontManager.refreshGlyphsAfterModelBatch;
        originalScheduleFullCompileDebounce =
            fontManager.scheduleFullCompileDebounce;
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        originalWindowFontManager = window.fontManager;
        originalWindowGlyphCanvas = window.glyphCanvas;
        originalAutoCompileManager = window.autoCompileManager;
        window.fontManager = fontManager;
        window.glyphCanvas = canvas;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };
    });

    afterEach(() => {
        fontManager.lastChangeSource = originalLastChangeSource;
        fontManager.lastEditType = originalLastEditType;
        fontManager.refreshGlyphsAfterModelBatch =
            originalRefreshGlyphsAfterModelBatch;
        fontManager.scheduleFullCompileDebounce =
            originalScheduleFullCompileDebounce;
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
        window.fontManager = originalWindowFontManager;
        window.glyphCanvas = originalWindowGlyphCanvas;
        window.autoCompileManager = originalAutoCompileManager;
        canvas.destroy();
    });

    test('commitPropertyPanelValue keeps layer-local sidebearing keys on the incremental layer path', async () => {
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 640;
                return {
                    affectedGlyphNames: ['a'],
                    error: null,
                    updateScope: 'layer'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.lastChangeSource = 'previous-source';
        fontManager.lastEditType = null;
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([['a', 500]]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn();

        await canvas.commitPropertyPanelValue('left', '==50');

        expect(fontManager.lastChangeSource).toBe('keyboard-sidebearing');
        expect(fontManager.lastEditType).toBeNull();
        expect(fontManager.scheduleFullCompileDebounce).not.toHaveBeenCalled();
        expect(
            window.autoCompileManager.checkAndSchedule
        ).toHaveBeenCalledTimes(1);
        expect(
            canvas.textRunEditor.refreshGlyphAdvanceDeltasLive
        ).toHaveBeenCalledWith({ a: 140 }, { render: false });
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).toHaveBeenCalledWith(['a'], 'layer-1');
        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        expect(
            requestRecompileWithoutDataChange.mock.invocationCallOrder[0]
        ).toBeGreaterThan(
            window.fontManager.refreshGlyphsAfterModelBatch.mock
                .invocationCallOrder[0]
        );
        expect(
            window.autoCompileManager.checkAndSchedule
        ).toHaveBeenCalledTimes(1);
        expect(canvas.outlineEditor.fetchDrawingData).toHaveBeenCalledWith(
            true
        );
    });

    test('commitPropertyPanelValue leaves sidebearing-key compile wakeup to the bridge funnel', async () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 640;
                return {
                    affectedGlyphNames: ['a'],
                    error: null,
                    updateScope: 'layer'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['baseComponent', 500]
        ]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn();

        try {
            await canvas.commitPropertyPanelValue('left', '==50');
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
        }

        expect(fontManager.lastChangeSource).toBe('keyboard-sidebearing');
        expect(fontManager.lastEditType).toBeNull();
        expect(fontManager.scheduleFullCompileDebounce).not.toHaveBeenCalled();
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).not.toHaveBeenCalled();
        expect(requestRecompileWithoutDataChange).not.toHaveBeenCalled();
        expect(
            window.autoCompileManager.checkAndSchedule
        ).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.fetchDrawingData).toHaveBeenCalledWith(
            true
        );
    });

    test('commitPropertyPanelValue does not schedule compile for invalid sidebearing-key input', async () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => ({
                affectedGlyphNames: ['a'],
                error: 'Invalid metrics-key calculation',
                updateScope: 'layer'
            }))
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.lastChangeSource = 'previous-source';
        fontManager.lastEditType = null;
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['baseComponent', 500]
        ]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn();

        try {
            await canvas.commitPropertyPanelValue('left', '=missing+10');
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
        }

        expect(fontManager.lastChangeSource).toBe('previous-source');
        expect(fontManager.lastEditType).toBeNull();
        expect(fontManager.scheduleFullCompileDebounce).not.toHaveBeenCalled();
        expect(requestRecompileWithoutDataChange).not.toHaveBeenCalled();
        expect(
            window.autoCompileManager.checkAndSchedule
        ).not.toHaveBeenCalled();
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).not.toHaveBeenCalled();
    });

    test('text-mode kerning commits do not directly wake auto-compile when PatchSyncEngine is present', async () => {
        const markDirty = jest.fn();
        const requestRecompileWithoutDataChange = jest.fn();
        const originalPatchSyncEngine = window.patchSyncEngine;

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    markDirty,
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.scheduleFullCompileDebounce = jest.fn();
        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };

        try {
            await canvas.commitTextModeKerningValue(
                '-90',
                {
                    station: {
                        id: 'master-1',
                        kerning: {}
                    },
                    selectedFirstKey: 'A',
                    selectedSecondKey: 'V',
                    selectedValue: null,
                    hasSelectedValue: false,
                    isRTL: false
                },
                false,
                { flushImmediately: true }
            );

            expect(markDirty).not.toHaveBeenCalled();
            expect(
                fontManager.scheduleFullCompileDebounce
            ).not.toHaveBeenCalled();
            expect(requestRecompileWithoutDataChange).not.toHaveBeenCalled();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
        }
    });

    test('commitPropertyPanelValue uses full-font refresh for glyph-wide sidebearing keys', async () => {
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 640;
                return {
                    affectedGlyphNames: ['a', 'adieresis'],
                    error: null,
                    updateScope: 'font'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.lastChangeSource = 'previous-source';
        fontManager.lastEditType = 'outline';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['baseComponent', 500]
        ]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn();

        await canvas.commitPropertyPanelValue('left', '=50');

        expect(fontManager.lastChangeSource).toBe('keyboard-sidebearing');
        expect(fontManager.lastEditType).toBeNull();
        expect(fontManager.scheduleFullCompileDebounce).not.toHaveBeenCalled();
        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        expect(
            requestRecompileWithoutDataChange.mock.invocationCallOrder[0]
        ).toBeGreaterThan(
            window.fontManager.refreshGlyphsAfterModelBatch.mock
                .invocationCallOrder[0]
        );
        expect(
            window.autoCompileManager.checkAndSchedule
        ).toHaveBeenCalledTimes(1);
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).toHaveBeenCalledWith(['a', 'adieresis'], undefined);
        expect(canvas.outlineEditor.fetchDrawingData).not.toHaveBeenCalled();
    });

    test('commitPropertyPanelValue refreshes the active nested glyph instead of the root glyph', async () => {
        const drawing = {
            width: 500,
            parent: jest.fn(() => ({ name: 'baseComponent' })),
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 640;
                return {
                    affectedGlyphNames: [],
                    error: null,
                    updateScope: 'font'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 }
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.lastChangeSource = 'previous-source';
        fontManager.lastEditType = 'outline';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'panelGlyph');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['baseComponent', 500]
        ]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn();

        await canvas.commitPropertyPanelValue('left', '=50');

        expect(drawing.applySidebearingInput).toHaveBeenCalledWith(
            'left',
            '=50'
        );
        expect(
            canvas.textRunEditor.refreshGlyphAdvanceDeltasLive
        ).toHaveBeenCalledWith({ baseComponent: 140 }, { render: false });
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).toHaveBeenCalledWith(['baseComponent'], undefined);
    });

    test('commitPropertyPanelValue allows deleting automatic sidebearing override keys', async () => {
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => true),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                return {
                    affectedGlyphNames: ['a'],
                    error: null,
                    input: '',
                    value: 50,
                    updateScope: 'font'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.lastChangeSource = 'previous-source';
        fontManager.lastEditType = 'outline';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn();

        await canvas.commitPropertyPanelValue('left', '');

        expect(drawing.applySidebearingInput).toHaveBeenCalledWith('left', '');
        expect(fontManager.lastChangeSource).toBe('keyboard-sidebearing');
        expect(fontManager.lastEditType).toBe(null);
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).toHaveBeenCalledWith(['a'], undefined);
        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        expect(fontManager.scheduleFullCompileDebounce).not.toHaveBeenCalled();
        expect(
            requestRecompileWithoutDataChange.mock.invocationCallOrder[0]
        ).toBeGreaterThan(
            window.fontManager.refreshGlyphsAfterModelBatch.mock
                .invocationCallOrder[0]
        );
        expect(
            window.autoCompileManager.checkAndSchedule
        ).toHaveBeenCalledTimes(1);
        expect(canvas.outlineEditor.fetchDrawingData).toHaveBeenCalledWith(
            true
        );
    });

    test('commitPropertyPanelValue skips selected-layer refetch for non-automatic glyph-wide sidebearing keys', async () => {
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 640;
                return {
                    affectedGlyphNames: ['o', 'odieresis', 'oslashacute'],
                    error: null,
                    updateScope: 'font'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'o');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn();

        await canvas.commitPropertyPanelValue('left', '=50');

        expect(canvas.outlineEditor.fetchDrawingData).not.toHaveBeenCalled();
        expect(canvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(canvas.render).toHaveBeenCalledTimes(1);
        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
    });

    test('commitPropertyPanelValue waits for glyph-wide sidebearing key refresh before recompiling the editing font', async () => {
        let resolveRefresh;
        const refreshPromise = new Promise((resolve) => {
            resolveRefresh = resolve;
        });
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                return {
                    affectedGlyphNames: ['a', 'adieresis'],
                    error: null,
                    updateScope: 'font'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockReturnValue(refreshPromise);
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn();

        const commitPromise = canvas.commitPropertyPanelValue('left', '=50');

        expect(requestRecompileWithoutDataChange).not.toHaveBeenCalled();
        expect(
            window.autoCompileManager.checkAndSchedule
        ).not.toHaveBeenCalled();

        resolveRefresh();
        await commitPromise;

        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        expect(
            window.autoCompileManager.checkAndSchedule
        ).toHaveBeenCalledTimes(1);
    });

    test('commitPropertyPanelValue recompiles automatic sidebearing-key edits even when changeVersion does not advance', async () => {
        let resolveRefresh;
        const refreshPromise = new Promise((resolve) => {
            resolveRefresh = resolve;
        });
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            id: 'layer-1',
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => true),
            applySidebearingInput: jest.fn(() => ({
                affectedGlyphNames: ['adieresis'],
                error: null,
                value: 70,
                updateScope: 'font'
            }))
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        fontManager.lastChangeSource = 'previous-source';
        fontManager.lastEditType = 'outline';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockReturnValue(refreshPromise);
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'adieresis');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn(() => false);

        const commitPromise = canvas.commitPropertyPanelValue('left', '=+20');

        expect(requestRecompileWithoutDataChange).not.toHaveBeenCalled();

        resolveRefresh();
        await commitPromise;

        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        expect(fontManager.lastChangeSource).toBe('keyboard-sidebearing');
        expect(fontManager.lastEditType).toBe(null);
        expect(fontManager.scheduleFullCompileDebounce).not.toHaveBeenCalled();
        expect(
            requestRecompileWithoutDataChange.mock.invocationCallOrder[0]
        ).toBeGreaterThan(
            window.fontManager.refreshGlyphsAfterModelBatch.mock
                .invocationCallOrder[0]
        );
        expect(
            window.autoCompileManager.checkAndSchedule
        ).toHaveBeenCalledTimes(1);
    });

    test('commitPropertyPanelValue leaves the viewport unchanged for left sidebearing edits', async () => {
        const drawing = {
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 520;
                return {
                    affectedGlyphNames: ['a'],
                    error: null,
                    updateScope: 'layer'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 }
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 100;
        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn();

        await canvas.commitPropertyPanelValue('left', '20');

        expect(canvas.viewportManager.panX).toBe(100);
    });

    test('commitPropertyPanelValue updates the visible outline before async refresh resolves', async () => {
        let resolveRefresh;
        const refreshPromise = new Promise((resolve) => {
            resolveRefresh = resolve;
        });
        const drawing = {
            id: 'layer-1',
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => false),
            toJSON: jest.fn(() => ({
                id: 'layer-1',
                width: 520,
                shapes: [],
                anchors: [],
                guides: []
            })),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                drawing.width = 520;
                return {
                    affectedGlyphNames: ['a'],
                    error: null,
                    updateScope: 'layer'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 }
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockReturnValue(refreshPromise);
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 100;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn(() => false);

        const commitPromise = canvas.commitPropertyPanelValue('left', '==20');

        expect(canvas.viewportManager.panX).toBe(100);
        expect(canvas.outlineEditor.drawingData.width).toBe(520);
        expect(canvas.render).toHaveBeenCalled();

        resolveRefresh();
        await commitPromise;
    });

    test('commitPropertyPanelValue rerenders after async refresh applies automatic sidebearing-key composition changes', async () => {
        let resolveRefresh;
        const refreshPromise = new Promise((resolve) => {
            resolveRefresh = resolve;
        });
        const requestRecompileWithoutDataChange = jest.fn();
        const drawing = {
            id: 'layer-1',
            width: 500,
            isAutomaticAlignedDrawing: jest.fn(() => true),
            toJSON: jest.fn(() => ({
                id: 'layer-1',
                width: 500,
                shapes: [
                    {
                        reference: 'baseComponent',
                        transform: [1, 0, 0, 1, 0, 0]
                    }
                ],
                anchors: [],
                guides: []
            })),
            applySidebearingInput: jest.fn(() => {
                fontManager.currentFont.documentState.changeVersion = 2;
                return {
                    affectedGlyphNames: ['adieresis'],
                    error: null,
                    value: 70,
                    updateScope: 'font'
                };
            })
        };

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    documentState: { changeVersion: 1 },
                    requestRecompileWithoutDataChange
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockReturnValue(refreshPromise);
        fontManager.scheduleFullCompileDebounce = jest.fn();

        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [
                {
                    reference: 'baseComponent',
                    transform: [1, 0, 0, 1, 0, 0]
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);
        canvas.getCurrentGlyphName = jest.fn(() => 'adieresis');
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            canvas.outlineEditor.drawingData = {
                id: 'layer-1',
                width: 520,
                shapes: [
                    {
                        reference: 'baseComponent',
                        transform: [1, 0, 0, 1, 20, 0]
                    }
                ],
                anchors: [],
                guides: [],
                isInterpolated: false
            };
        });
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn(() => false);

        const commitPromise = canvas.commitPropertyPanelValue('left', '=+20');

        expect(canvas.outlineEditor.drawingData.width).toBe(500);
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[4]).toBe(0);
        expect(canvas.render).toHaveBeenCalledTimes(1);

        resolveRefresh();
        await commitPromise;

        expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
        expect(canvas.outlineEditor.drawingData.width).toBe(520);
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[4]).toBe(
            20
        );
        expect(canvas.render).toHaveBeenCalledTimes(2);
    });

    test('commitPropertyPanelValue reuses the direct outline-editor path for plain numeric sidebearings', async () => {
        const setSidebearingValueSpy = jest
            .spyOn(canvas.outlineEditor, 'setSidebearingValue')
            .mockReturnValue(true);

        canvas.getCurrentEditingDrawingModel = jest.fn(() => ({
            isAutomaticAlignedDrawing: jest.fn(() => false)
        }));
        window.fontManager.refreshGlyphsAfterModelBatch = jest
            .fn()
            .mockResolvedValue();
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        await canvas.commitPropertyPanelValue('left', '20');

        expect(setSidebearingValueSpy).toHaveBeenCalledWith('left', 20);
        expect(
            window.fontManager.refreshGlyphsAfterModelBatch
        ).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.fetchDrawingData).not.toHaveBeenCalled();
        expect(canvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(canvas.render).toHaveBeenCalledTimes(1);

        setSidebearingValueSpy.mockRestore();
    });

    test('commitPropertyPanelValue defers plain numeric sidebearing rendering to the bridge compile', async () => {
        const setSidebearingValueSpy = jest
            .spyOn(canvas.outlineEditor, 'setSidebearingValue')
            .mockReturnValue(true);
        const originalPatchSyncEngine = window.patchSyncEngine;
        window.patchSyncEngine = {};

        canvas.getCurrentEditingDrawingModel = jest.fn(() => ({
            isAutomaticAlignedDrawing: jest.fn(() => false)
        }));
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        try {
            await canvas.commitPropertyPanelValue('left', '20');

            expect(setSidebearingValueSpy).toHaveBeenCalledWith('left', 20);
            expect(canvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
            expect(canvas.render).not.toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            setSidebearingValueSpy.mockRestore();
        }
    });

    test('setSidebearingValue syncs affected sidebearing layers through the YDoc funnel', () => {
        const targets = [
            { glyphName: 'l', layerId: 'master-layer' },
            { glyphName: 'n', layerId: 'master-layer' }
        ];
        const originalChangeBridge = window.changeBridge;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const callOrder = [];
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {
                callOrder.push('save');
            });
        const getCurrentDirectSidebearingSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDirectSidebearing')
            .mockReturnValue(10);
        const clearEffectiveSidebearingKeySpy = jest.fn(() => {
            callOrder.push('clear-key');
        });
        const getSelectionScopeDrawingModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getSelectionScopeDrawingModel')
            .mockReturnValue({
                clearEffectiveSidebearingKey: clearEffectiveSidebearingKeySpy
            });
        const applySidebearingDeltaSpy = jest
            .spyOn(canvas.outlineEditor, 'applySidebearingDelta')
            .mockImplementation(() => {
                callOrder.push('apply-delta');
                canvas.outlineEditor._sidebearingAffectedGlyphNames = new Set([
                    'l',
                    'n'
                ]);
                canvas.outlineEditor._lastLiveSidebearingPreviewTargets = [
                    ...targets,
                    targets[1]
                ];
                canvas.outlineEditor._lastLiveSidebearingRecomposeTargets = [
                    { glyphName: 'l', layerId: 'master-layer' },
                    { glyphName: 'n', layerId: 'master-layer' },
                    { glyphName: 'n', layerId: 'master-layer' }
                ];
                return true;
            });
        const syncDependentsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'syncDependentGlyphsAfterSidebearingEdit'
            )
            .mockImplementation(() => {});
        const glyphModelSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
            .mockReturnValue({ name: 'l' });
        const currentDrawingIdSpy = jest
            .spyOn(canvas.outlineEditor, 'getCurrentDrawingId')
            .mockReturnValue('master-layer');
        const parseGlyphStackSpy = jest
            .spyOn(canvas.outlineEditor, 'parseGlyphStack')
            .mockReturnValue([{ glyphName: 'l' }]);
        const collectTargetsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'collectMatchingDrawingWorkerReplayTargets'
            )
            .mockReturnValue(targets);
        const syncCurrentGlyphToYDocSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {
                callOrder.push('sync-ydoc');
            });

        const patchSyncEngine = {
            beginTransaction: jest.fn(() => {
                callOrder.push('begin');
            }),
            endTransaction: jest.fn(() => {
                callOrder.push('end');
            }),
            syncDrawingsFromJson: jest.fn(() => {
                callOrder.push('sync-layers');
            }),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        window.changeBridge = patchSyncEngine;
        window.patchSyncEngine = patchSyncEngine;

        try {
            expect(canvas.outlineEditor.setSidebearingValue('left', 20)).toBe(
                true
            );
            expect(syncCurrentGlyphToYDocSpy).toHaveBeenCalledWith(
                'Set sidebearing',
                expect.any(String),
                expect.any(String),
                'left',
                {
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'format_specific'
                    ],
                    changedDrawingTargets: [
                        { glyphName: 'l', layerId: 'master-layer' },
                        { glyphName: 'n', layerId: 'master-layer' }
                    ],
                    sourceDrawingIsRecomposed: true,
                    workerReplayTargets: targets
                },
                {
                    editSource: 'keyboard-sidebearing',
                    changeSource: 'keyboard-sidebearing',
                    editType: null
                }
            );
            expect(clearEffectiveSidebearingKeySpy).toHaveBeenCalledWith(
                'left'
            );
            expect(window.changeBridge.beginTransaction).toHaveBeenCalledWith(
                'Set sidebearing',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-sidebearing',
                    compileEditType: null
                })
            );
            expect(callOrder).toEqual([
                'begin',
                'clear-key',
                'apply-delta',
                'save',
                'sync-ydoc',
                'end'
            ]);
            expect(
                window.changeBridge.syncGlyphFromJson
            ).not.toHaveBeenCalled();
        } finally {
            window.changeBridge = originalChangeBridge;
            window.patchSyncEngine = originalPatchSyncEngine;
            syncCurrentGlyphToYDocSpy.mockRestore();
            collectTargetsSpy.mockRestore();
            parseGlyphStackSpy.mockRestore();
            currentDrawingIdSpy.mockRestore();
            glyphModelSpy.mockRestore();
            syncDependentsSpy.mockRestore();
            applySidebearingDeltaSpy.mockRestore();
            getSelectionScopeDrawingModelSpy.mockRestore();
            getCurrentDirectSidebearingSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('keyboard sidebearing nudges stay preview-only until the debounce flush commits once', async () => {
        jest.useFakeTimers();
        const originalChangeBridge = window.changeBridge;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const syncCurrentGlyphToYDocSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue();
        const moveSelectedSidebearingSpy = jest
            .spyOn(canvas.outlineEditor, 'moveSelectedSidebearing')
            .mockImplementation(() => {
                canvas.outlineEditor._sidebearingAffectedGlyphNames = new Set([
                    'l',
                    'n'
                ]);
                return true;
            });
        const queueKeyboardPreviewMovementSpy = jest.spyOn(
            canvas.outlineEditor,
            'queueKeyboardPreviewMovement'
        );
        const syncDependentGlyphsAfterSidebearingEditSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'syncDependentGlyphsAfterSidebearingEdit'
            )
            .mockResolvedValue();
        const computeClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [
                    { glyphName: 'l', layerId: 'master-layer' },
                    { glyphName: 'n', layerId: 'master-layer' }
                ],
                recomposeTargets: [{ glyphName: 'n', layerId: 'master-layer' }],
                invalidateTargets: [],
                dependentTargets: [{ glyphName: 'n', layerId: 'master-layer' }],
                affectedGlyphNames: new Set(['l', 'n']),
                recomposeGlyphNames: new Set(['n']),
                invalidateGlyphNames: new Set()
            });

        const patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncDrawingsFromJson: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        window.changeBridge = patchSyncEngine;
        window.patchSyncEngine = patchSyncEngine;
        canvas.outlineEditor.active = true;
        canvas.getCurrentGlyphName = jest.fn(() => 'l');
        canvas.outlineEditor.currentGlyphName = 'l';
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'right',
            editable: true
        };
        global.requestAnimationFrame = jest.fn((callback) => {
            callback(0);
            return 1;
        });

        try {
            await canvas.outlineEditor.onKeyDown({
                key: 'ArrowRight',
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn()
            });
            await canvas.outlineEditor.onKeyDown({
                key: 'ArrowRight',
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn()
            });

            expect(queueKeyboardPreviewMovementSpy).toHaveBeenCalledTimes(2);
            expect(syncCurrentGlyphToYDocSpy).not.toHaveBeenCalled();

            await canvas.outlineEditor.keyboardPreviewEditFunnel.flushPendingCommit();

            expect(moveSelectedSidebearingSpy).toHaveBeenCalledTimes(2);

            await jest.advanceTimersByTimeAsync(1000);

            expect(syncCurrentGlyphToYDocSpy).toHaveBeenCalledTimes(1);
            expect(syncCurrentGlyphToYDocSpy).toHaveBeenCalledWith(
                'Arrow key',
                'RIGHT',
                'RIGHT',
                'right',
                {
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'format_specific'
                    ],
                    changedDrawingTargets: [
                        { glyphName: 'l', layerId: 'master-layer' },
                        { glyphName: 'n', layerId: 'master-layer' }
                    ],
                    sourceDrawingIsRecomposed: false,
                    workerReplayTargets: [
                        { glyphName: 'l', layerId: 'master-layer' },
                        { glyphName: 'n', layerId: 'master-layer' }
                    ]
                },
                {
                    changeSource: 'keyboard-sidebearing',
                    editSource: 'keyboard-sidebearing',
                    editType: null
                }
            );
            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'keyboard-sidebearing'
            );
        } finally {
            jest.useRealTimers();
            global.requestAnimationFrame = originalRequestAnimationFrame;
            canvas.outlineEditor.selectedSidebearingHandle = null;
            window.changeBridge = originalChangeBridge;
            window.patchSyncEngine = originalPatchSyncEngine;
            computeClosureSpy.mockRestore();
            queueKeyboardPreviewMovementSpy.mockRestore();
            syncDependentGlyphsAfterSidebearingEditSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
            syncCurrentGlyphToYDocSpy.mockRestore();
            moveSelectedSidebearingSpy.mockRestore();
        }
    });

    test('keyboard sidebearing nudges wait for an in-flight keyboard commit before starting a new burst', async () => {
        const queueKeyboardPreviewMovementSpy = jest.spyOn(
            canvas.outlineEditor,
            'queueKeyboardPreviewMovement'
        );
        let resolveCommitInFlight;
        const commitInFlight = new Promise((resolve) => {
            resolveCommitInFlight = resolve;
        });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'right',
            editable: true
        };
        canvas.outlineEditor._keyboardPreviewCommitState = {
            kind: 'committing',
            commit: {},
            guard: null,
            sidebearingActive: false,
            refreshAfterCommit: false,
            inFlight: commitInFlight
        };

        try {
            const keydownPromise = canvas.outlineEditor.onKeyDown({
                key: 'ArrowRight',
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn()
            });

            await Promise.resolve();
            await Promise.resolve();

            expect(queueKeyboardPreviewMovementSpy).not.toHaveBeenCalled();

            resolveCommitInFlight();
            await keydownPromise;

            expect(queueKeyboardPreviewMovementSpy).toHaveBeenCalledTimes(1);
        } finally {
            canvas.outlineEditor._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
            canvas.outlineEditor.selectedSidebearingHandle = null;
            queueKeyboardPreviewMovementSpy.mockRestore();
        }
    });

    test('shift keydown during a keyboard nudge burst does not flush the pending commit', async () => {
        const flushSpy = jest.spyOn(
            canvas.outlineEditor,
            'flushPendingKeyboardPreviewCommit'
        );

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor._keyboardPreviewCommitState = {
            kind: 'pending',
            commit: { preMoveDesc: 'Point' },
            guard: null,
            sidebearingActive: false,
            refreshAfterCommit: false
        };

        try {
            await canvas.outlineEditor.onKeyDown({
                key: 'Shift',
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn()
            });

            expect(flushSpy).not.toHaveBeenCalled();
            expect(canvas.outlineEditor.keyboardPreviewCommitState).toEqual(
                expect.objectContaining({
                    kind: 'pending',
                    commit: { preMoveDesc: 'Point' }
                })
            );
        } finally {
            canvas.outlineEditor._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
            canvas.outlineEditor.selectedPoints = [];
            flushSpy.mockRestore();
        }
    });

    test('mixed shift-multiplier nudges apply locally before overlay preview finishes', async () => {
        let resolvePreview;
        const previewGate = new Promise((resolve) => {
            resolvePreview = resolve;
        });
        const stageSpy = jest
            .spyOn(fontManager, 'stageLiveDragPreviewFromModel')
            .mockImplementation(() => previewGate);
        const moveSpy = jest
            .spyOn(canvas.outlineEditor, 'moveSelectedPoints')
            .mockImplementation(() => new Set(['a']));

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];

        try {
            await canvas.outlineEditor.onKeyDown({
                key: 'ArrowRight',
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn()
            });
            await canvas.outlineEditor.onKeyDown({
                key: 'ArrowRight',
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false,
                preventDefault: jest.fn()
            });

            expect(
                moveSpy.mock.calls.map((call) => [call[0], call[1]])
            ).toEqual([
                [1, 0],
                [10, 0]
            ]);
        } finally {
            resolvePreview();
            canvas.outlineEditor.selectedPoints = [];
            canvas.outlineEditor._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
            canvas.outlineEditor.keyboardPreviewEditFunnel.reset();
            moveSpy.mockRestore();
            stageSpy.mockRestore();
        }
    });

    test('releasing an arrow key clears queued keyboard preview moves', () => {
        const clearQueuedSpy = jest.spyOn(
            canvas.outlineEditor.keyboardPreviewEditFunnel,
            'clearQueued'
        );

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'right',
            editable: true
        };

        try {
            canvas.canvas.dispatchEvent(
                new KeyboardEvent('keyup', {
                    key: 'ArrowRight',
                    bubbles: true
                })
            );

            expect(clearQueuedSpy).toHaveBeenCalledTimes(1);
        } finally {
            canvas.outlineEditor.selectedSidebearingHandle = null;
            clearQueuedSpy.mockRestore();
        }
    });

    test('canvas blur clears queued keyboard preview moves', () => {
        const cancelQueuedKeyboardPreviewMovesSpy = jest.spyOn(
            canvas.outlineEditor,
            'cancelQueuedKeyboardPreviewMoves'
        );

        try {
            canvas.canvas.dispatchEvent(new Event('blur'));

            expect(cancelQueuedKeyboardPreviewMovesSpy).toHaveBeenCalledTimes(
                1
            );
        } finally {
            cancelQueuedKeyboardPreviewMovesSpy.mockRestore();
        }
    });

    test('feature toggles in edit mode fetch layer data for the reshaped active glyph', async () => {
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: {
                    glyphs: [{ name: 'f' }, { name: 'fi' }]
                }
            });
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.currentGlyphName = 'f';
        canvas.outlineEditor.glyphStack = 'f@layer-1';
        canvas.outlineEditor.drawingData = { width: 400, shapes: [] };
        canvas.outlineEditor.onGlyphSelected = jest.fn();
        canvas.outlineEditor.performHitDetection = jest.fn();
        const prepareForGlyphSwitchSpy = jest.spyOn(
            canvas.outlineEditor,
            'prepareForGlyphSwitch'
        );
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue(undefined);
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ explicitGlyphName: 'f', g: 1 }];
        canvas.textRunEditor.shapeStage2WithBiDiRuns = jest.fn(() => {
            canvas.textRunEditor.shapedGlyphs = [
                { explicitGlyphName: 'fi', g: 2 }
            ];
        });
        canvas.textRunEditor.buildClusterMap = jest.fn();
        canvas.textRunEditor.updateCursorVisualPosition = jest.fn();

        try {
            await canvas.featuresManager.call('change');

            expect(prepareForGlyphSwitchSpy).toHaveBeenCalledWith('fi');
            expect(canvas.outlineEditor.currentGlyphName).toBe('fi');
            expect(canvas.outlineEditor.glyphStack).toBe('');
            expect(canvas.outlineEditor.drawingData).toBeNull();
            expect(canvas.updatePropertiesUI).toHaveBeenCalled();
        } finally {
            prepareForGlyphSwitchSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('feature toggles in edit mode keep the stack when shaping does not substitute the glyph', async () => {
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: {
                    glyphs: [{ name: 'a' }]
                }
            });
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.currentGlyphName = 'a';
        canvas.outlineEditor.glyphStack = 'a@layer-1';
        canvas.outlineEditor.drawingData = { width: 500, shapes: [] };
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue(undefined);
        canvas.render = jest.fn();
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ explicitGlyphName: 'a', g: 1 }];
        canvas.textRunEditor.shapeStage2WithBiDiRuns = jest.fn(() => {
            canvas.textRunEditor.shapedGlyphs = [
                { explicitGlyphName: 'a', g: 1, ax: 480 }
            ];
        });
        canvas.textRunEditor.buildClusterMap = jest.fn();
        canvas.textRunEditor.updateCursorVisualPosition = jest.fn();

        try {
            await canvas.featuresManager.call('change');

            expect(canvas.outlineEditor.currentGlyphName).toBe('a');
            expect(canvas.outlineEditor.glyphStack).toBe('a@layer-1');
            expect(canvas.updatePropertiesUI).not.toHaveBeenCalled();
            expect(canvas.render).toHaveBeenCalled();
        } finally {
            currentFontSpy.mockRestore();
        }
    });

    test('editingFontCompiled skips superseded full-compile revisions', async () => {
        const setFontSpy = jest
            .spyOn(canvas, 'setFont')
            .mockResolvedValue(undefined);

        fontManager.openedFonts = new Map([
            [
                'test-font',
                {
                    compileRequestVersion: 5
                }
            ]
        ]);
        fontManager.currentFontId = 'test-font';
        canvas.featuresManager.updateFeaturesUI = jest.fn().mockResolvedValue();
        canvas.requestRepaintAfterCompile = jest.fn();

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([1, 2, 3]),
                    fontRevisionKey: '4',
                    compilationMode: 'full',
                    dragActive: false
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(setFontSpy).not.toHaveBeenCalled();
        expect(canvas.requestRepaintAfterCompile).not.toHaveBeenCalled();
    });

    test('a compile that ends an idle view lock paints before it updates the property panel', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();
        const order = [];
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);
        jest.spyOn(canvas, 'setFont').mockResolvedValue(undefined);
        jest.spyOn(canvas, 'hasPendingIdleViewLock').mockReturnValue(true);
        canvas.initialFontLoaded = true;
        canvas.consumeIdleViewLockAfterReshape = jest.fn();
        canvas.reapplyIdleViewLock = jest.fn();
        canvas.featuresManager.updateFeaturesUI = jest.fn().mockResolvedValue();
        canvas.textRunEditor.shapeText = jest.fn(() => {
            order.push('shape');
            canvas.textRunEditor.call('cursormoved');
        });
        canvas.render = jest.fn(() => order.push('paint'));
        canvas.updatePropertyPanel = jest.fn(() => order.push('panel'));
        canvas.updatePropertiesUI = jest.fn(async () => {
            order.push('panel');
        });

        try {
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: new Uint8Array([1, 2, 3]),
                        compilationMode: 'full',
                        dragActive: false,
                        editType: 'outline'
                    }
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }

        expect(order.slice(0, 2)).toEqual(['shape', 'paint']);
        expect(order).toContain('panel');
        expect(canvas._suppressCursorMovedPropertyPanelUpdate).toBe(false);
    });

    test('PM-48: editingFontCompiled defers updateFeaturesUI to post-paint rAF after initial load except on feature edits', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });

        const order = [];
        const setFontSpy = jest
            .spyOn(canvas, 'setFont')
            .mockImplementation(async () => {
                order.push('setFont');
            });
        canvas.initialFontLoaded = true;
        canvas.textRunEditor.shapeText = jest.fn(() => {
            order.push('shapeText');
        });
        canvas.requestRepaintAfterCompile = jest.fn(() => {
            order.push('repaint');
        });
        canvas.featuresManager.updateFeaturesUI = jest.fn(async () => {
            order.push('updateFeaturesUI');
        });

        try {
            // Non-feature edit after initial load: updateFeaturesUI is deferred to rAF
            const bytes1 = new Uint8Array([1, 2, 3]);
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: bytes1,
                        compilationMode: 'full',
                        dragActive: false,
                        editType: 'outline'
                    }
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(canvas.featuresManager.editingFontBytes).toBe(bytes1);
            expect(order).toEqual(['setFont', 'shapeText', 'repaint']);
            expect(
                canvas.featuresManager.updateFeaturesUI
            ).not.toHaveBeenCalled();
            expect(pendingFrames.length).toBeGreaterThan(0);

            // Multiple deferred compiles before rAF fires coalesce to one updateFeaturesUI call (PM-49)
            const bytes1b = new Uint8Array([1, 2, 4]);
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: bytes1b,
                        compilationMode: 'full',
                        dragActive: false,
                        editType: 'outline'
                    }
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            while (pendingFrames.length) {
                pendingFrames.shift()();
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(
                canvas.featuresManager.updateFeaturesUI
            ).toHaveBeenCalledTimes(1);

            // Feature edit: updateFeaturesUI runs before setFont
            order.length = 0;
            const bytes2 = new Uint8Array([4, 5, 6]);
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: bytes2,
                        compilationMode: 'full',
                        dragActive: false,
                        editType: 'feature'
                    }
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(order).toEqual([
                'updateFeaturesUI',
                'setFont',
                'shapeText',
                'repaint'
            ]);

            // PM-49: changeSource === 'feature-code' with editType: null also runs updateFeaturesUI synchronously before setFont
            order.length = 0;
            const bytes3 = new Uint8Array([7, 8, 9]);
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: bytes3,
                        compilationMode: 'full',
                        dragActive: false,
                        editType: null,
                        changeSource: 'feature-code'
                    }
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(order).toEqual([
                'updateFeaturesUI',
                'setFont',
                'shapeText',
                'repaint'
            ]);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
            setFontSpy.mockRestore();
        }
    });

    test('PM-50: editingFontCompiled defers updatePropertiesUI to coalesced post-paint rAF after initial load', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });

        const order = [];
        const setFontSpy = jest
            .spyOn(canvas, 'setFont')
            .mockImplementation(async (_bytes, options) => {
                order.push({ step: 'setFont', options });
            });
        const updatePropsSpy = jest
            .spyOn(canvas, 'updatePropertiesUI')
            .mockImplementation(async (options) => {
                order.push({ step: 'updatePropertiesUI', options });
            });
        canvas.initialFontLoaded = true;
        canvas.textRunEditor.shapeText = jest.fn(() => {
            order.push({ step: 'shapeText' });
        });
        canvas.requestRepaintAfterCompile = jest.fn(() => {
            order.push({ step: 'repaint' });
        });
        canvas.featuresManager.updateFeaturesUI = jest.fn(async () => {});

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'drawing-1';
        canvas.outlineEditor.drawingData = { shapes: [] };
        canvas.outlineEditor.findMatchingDrawingForActiveEdit = jest.fn(() => ({
            id: 'drawing-1'
        }));

        try {
            // Two full compiles in the same frame coalesce to one post-paint updatePropertiesUI
            for (const bytes of [
                new Uint8Array([1, 2, 3]),
                new Uint8Array([4, 5, 6])
            ]) {
                window.dispatchEvent(
                    new CustomEvent('editingFontCompiled', {
                        detail: {
                            fontBytes: bytes,
                            compilationMode: 'full',
                            dragActive: false,
                            editType: 'outline'
                        }
                    })
                );
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(setFontSpy).toHaveBeenCalledTimes(2);
            expect(setFontSpy.mock.calls[0][1]).toEqual(
                expect.objectContaining({ skipPropertiesUIUpdate: true })
            );
            expect(updatePropsSpy).not.toHaveBeenCalled();

            while (pendingFrames.length) {
                pendingFrames.shift()();
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(updatePropsSpy).toHaveBeenCalledTimes(1);
            expect(updatePropsSpy).toHaveBeenCalledWith({
                skipAutoSelectMatchingDrawing: true
            });

            // When selectedDrawingId no longer matches active edit, fall back to false
            updatePropsSpy.mockClear();
            canvas.outlineEditor.findMatchingDrawingForActiveEdit = jest.fn(
                () => ({ id: 'drawing-2' })
            );
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontBytes: new Uint8Array([7, 8, 9]),
                        compilationMode: 'full',
                        dragActive: false,
                        editType: 'outline'
                    }
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            while (pendingFrames.length) {
                pendingFrames.shift()();
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(updatePropsSpy).toHaveBeenCalledTimes(1);
            expect(updatePropsSpy).toHaveBeenCalledWith({
                skipAutoSelectMatchingDrawing: false
            });
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
            setFontSpy.mockRestore();
            updatePropsSpy.mockRestore();
        }
    });

    test('PM-52: updatePropertiesUI refreshes property panel on skipAutoSelectMatchingDrawing unless mid-drag', async () => {
        const container = document.createElement('div');
        const propsSection = document.createElement('div');
        container.appendChild(propsSection);
        canvas.propertiesSection = propsSection;

        canvas.outlineEditor.active = true;
        canvas.outlineEditor._interactionState = { kind: 'idle' };
        canvas.outlineEditor._activeDragCommitPromise = null;
        canvas.outlineEditor.updateEditorTitleBar = jest.fn();
        canvas.outlineEditor.updateDrawingSelection = jest.fn();
        canvas.outlineEditor.autoSelectMatchingDrawing = jest.fn();
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [
            { g: 1, cl: 0, ax: 600, ay: 0, dx: 0, dy: 0 }
        ];

        const displaySpy = jest
            .spyOn(canvas, 'displayStationsList')
            .mockResolvedValue(undefined);
        const panelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});

        try {
            // Not mid-drag: updatePropertyPanel runs on skipAutoSelectMatchingDrawing: true
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            expect(
                canvas.outlineEditor.updateDrawingSelection
            ).toHaveBeenCalledTimes(1);
            expect(panelSpy).toHaveBeenCalledTimes(1);
            expect(
                canvas.outlineEditor.autoSelectMatchingDrawing
            ).not.toHaveBeenCalled();

            // Mid-drag (draggingSomething): updatePropertyPanel is skipped
            panelSpy.mockClear();
            canvas.outlineEditor.updateDrawingSelection.mockClear();
            canvas.outlineEditor._interactionState = { kind: 'dragging-point' };
            expect(canvas.outlineEditor.draggingSomething).toBe(true);
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            expect(
                canvas.outlineEditor.updateDrawingSelection
            ).toHaveBeenCalledTimes(1);
            expect(panelSpy).not.toHaveBeenCalled();

            // Mid-drag commit (isDragCommitInFlight): updatePropertyPanel is skipped
            panelSpy.mockClear();
            canvas.outlineEditor.updateDrawingSelection.mockClear();
            canvas.outlineEditor._interactionState = { kind: 'idle' };
            canvas.outlineEditor._activeDragCommitPromise = Promise.resolve();
            expect(canvas.outlineEditor.isDragCommitInFlight).toBe(true);
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            expect(
                canvas.outlineEditor.updateDrawingSelection
            ).toHaveBeenCalledTimes(1);
            expect(panelSpy).not.toHaveBeenCalled();
        } finally {
            displaySpy.mockRestore();
            panelSpy.mockRestore();
        }
    });

    test('PM-53: overlapping updatePropertiesUI calls coalesce and run on completion with skipAutoSelectMatchingDrawing=false winning', async () => {
        const container = document.createElement('div');
        const propsSection = document.createElement('div');
        container.appendChild(propsSection);
        canvas.propertiesSection = propsSection;

        canvas.outlineEditor.active = true;
        canvas.outlineEditor._interactionState = { kind: 'idle' };
        canvas.outlineEditor._activeDragCommitPromise = null;
        canvas.outlineEditor.updateEditorTitleBar = jest.fn();
        canvas.outlineEditor.updateDrawingSelection = jest.fn();
        canvas.outlineEditor.autoSelectMatchingDrawing = jest
            .fn()
            .mockResolvedValue(undefined);
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [
            { g: 1, cl: 0, ax: 600, ay: 0, dx: 0, dy: 0 }
        ];

        const renderSpy = jest
            .spyOn(canvas, 'render')
            .mockImplementation(() => {});
        const panelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});

        let resolveFirst;
        let callCount = 0;
        const displaySpy = jest
            .spyOn(canvas, 'displayStationsList')
            .mockImplementation(() => {
                callCount++;
                if (callCount === 1) {
                    return new Promise((resolve) => {
                        resolveFirst = resolve;
                    });
                }
                return Promise.resolve();
            });

        try {
            // Start first update (skip=true), paused on displayStationsList
            const firstRun = canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            expect(canvas.isUpdatingPropertiesUI).toBe(true);
            expect(displaySpy).toHaveBeenCalledTimes(1);

            // Queue overlapping calls: true, then false, then true -> false must win
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: false
            });
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            expect(displaySpy).toHaveBeenCalledTimes(1);

            // Finish first run; coalesced follow-up should run once with skip=false
            resolveFirst();
            await firstRun;
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(displaySpy).toHaveBeenCalledTimes(2);
            expect(
                canvas.outlineEditor.updateDrawingSelection
            ).toHaveBeenCalledTimes(1);
            expect(panelSpy).toHaveBeenCalledTimes(1);
            expect(
                canvas.outlineEditor.autoSelectMatchingDrawing
            ).toHaveBeenCalledTimes(1);
            expect(canvas.isUpdatingPropertiesUI).toBe(false);

            // Second scenario: overlapping skip=true only preserves skip=true
            callCount = 0;
            displaySpy.mockClear();
            panelSpy.mockClear();
            canvas.outlineEditor.updateDrawingSelection.mockClear();
            canvas.outlineEditor.autoSelectMatchingDrawing.mockClear();

            const secondRun = canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            await canvas.updatePropertiesUI({
                skipAutoSelectMatchingDrawing: true
            });
            resolveFirst();
            await secondRun;
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(displaySpy).toHaveBeenCalledTimes(2);
            expect(
                canvas.outlineEditor.updateDrawingSelection
            ).toHaveBeenCalledTimes(2);
            expect(panelSpy).toHaveBeenCalledTimes(2);
            expect(
                canvas.outlineEditor.autoSelectMatchingDrawing
            ).not.toHaveBeenCalled();
        } finally {
            displaySpy.mockRestore();
            panelSpy.mockRestore();
            renderSpy.mockRestore();
        }
    });

    test('PM-54: AxesManager._setupAnimation and createAxesSection cancel stale variation animation loops', () => {
        const { AxesManager } = require('../js/glyph-canvas/variations');
        const axesManager = new AxesManager();
        axesManager.variationSettings = { wght: 400 };
        axesManager.animationFrames = 4;
        axesManager.updateAxisSliders = jest.fn();

        const queued = new Map();
        let nextId = 1;
        const origRaf = global.requestAnimationFrame;
        const origCancelRaf = global.cancelAnimationFrame;
        global.requestAnimationFrame = jest.fn((cb) => {
            const id = nextId++;
            queued.set(id, cb);
            return id;
        });
        global.cancelAnimationFrame = jest.fn((id) => {
            queued.delete(id);
        });

        try {
            axesManager._setupAnimation({ wght: 700 });
            expect(queued.size).toBe(1);
            const firstCb = queued.get(1);

            // Second animation cancels the first rAF and invalidates its generation
            axesManager._setupAnimation({ wght: 900 });
            expect(global.cancelAnimationFrame).toHaveBeenCalledWith(1);
            expect(queued.size).toBe(1);
            expect(axesManager.animationCurrentFrame).toBe(1);

            // Even if the stale first callback runs, it must be ignored
            firstCb();
            expect(axesManager.animationCurrentFrame).toBe(1);

            // Valid second callback advances once
            const secondCb = queued.get(2);
            queued.delete(2);
            secondCb();
            expect(axesManager.animationCurrentFrame).toBe(2);

            // Rebuilding axes section invalidates and cancels the active loop
            const thirdId = Array.from(queued.keys())[0];
            const thirdCb = queued.get(thirdId);
            axesManager.createAxesSection();
            expect(global.cancelAnimationFrame).toHaveBeenCalledWith(thirdId);
            thirdCb();
            expect(axesManager.animationCurrentFrame).toBe(2);
        } finally {
            global.requestAnimationFrame = origRaf;
            global.cancelAnimationFrame = origCancelRaf;
        }
    });

    test('PM-55: GlyphOverviewView.refreshChangedGlyphTiles bails after invalidateSharedOutlines even when outlinePaintAllowed is false', async () => {
        const { GlyphOverviewView } = require('../js/glyph-overview-view');
        const view = Object.create(GlyphOverviewView.prototype);
        view.container = document.createElement('div');
        view.outlinePaintAllowed = false;
        view.outlineRenderGeneration = 0;
        view.tileCacheReleaseGeneration = 0;
        view.tileRefreshGeneration = 0;
        view.latestGlyphRefreshGeneration = new Map();
        view.tiles = new Map();
        view.pendingGlyphIds = new Set();
        view.currentLocation = { wght: 400 };
        view.markViewportFullRepaint = jest.fn();
        view.overviewFontIdentityKey = jest.fn(() => 'font-1');
        const tile = { glyphName: 'A', cachedData: null };
        view.getTileByGlyphName = jest.fn((name) =>
            name === 'A' ? tile : undefined
        );
        view.renderTile = jest.fn();
        view.getTileDimensions = jest.fn(() => ({ width: 100, height: 100 }));

        let resolveCache;
        const origFontManager = window.fontManager;
        const origFontCompilation = window.fontCompilation;
        window.fontManager = {
            awaitWorkerCacheUpdate: jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveCache = resolve;
                    })
            )
        };
        window.fontCompilation = {
            awaitWorkerDocumentReadyForCompile: jest
                .fn()
                .mockResolvedValue(undefined),
            getGlyphOutlinesBatch: jest.fn().mockResolvedValue({
                outlines: [{ name: 'A', paths: [] }]
            })
        };

        try {
            const refreshPromise = view.refreshChangedGlyphTiles(['A']);
            expect(view.outlineRenderGeneration).toBe(0);

            await view.renderGlyphOutlines(
                {},
                { invalidateSharedOutlines: true }
            );
            expect(view.outlineRenderGeneration).toBe(1);

            resolveCache();
            await refreshPromise;

            expect(
                window.fontCompilation.getGlyphOutlinesBatch
            ).not.toHaveBeenCalled();
            expect(view.renderTile).not.toHaveBeenCalled();
        } finally {
            window.fontManager = origFontManager;
            window.fontCompilation = origFontCompilation;
        }
    });

    test('PM-56: FeaturesManager.createFeaturesSection invalidates stale rAF and updateFeaturesUI syncs button enabled classes', async () => {
        const { FeaturesManager } = require('../js/glyph-canvas/features');
        const fm = new FeaturesManager();
        const section1 = fm.createFeaturesSection();
        fm.editingFontBytes = new Uint8Array([1, 2, 3]);
        fm.getDiscretionaryFeatures = jest.fn().mockResolvedValue([
            {
                tag: 'liga',
                description: 'Standard Ligatures',
                tables: ['GSUB'],
                defaultOn: false,
                availableInEditingFont: true,
                hasCustomName: false
            }
        ]);

        const queued = [];
        const origRaf = global.requestAnimationFrame;
        global.requestAnimationFrame = jest.fn((cb) => {
            queued.push(cb);
            return queued.length;
        });

        try {
            // Queue populate rAF on section1, then replace section before rAF fires
            await fm.updateFeaturesUI();
            expect(queued.length).toBe(1);
            const staleRaf = queued.shift();

            const section2 = fm.createFeaturesSection();
            expect(fm.featureResetButton).toBeNull();
            staleRaf();
            expect(section1.children.length).toBe(0);
            expect(section2.children.length).toBe(0);

            // Queue populate rAF on section2, toggle feature before rAF runs
            await fm.updateFeaturesUI();
            expect(queued.length).toBe(1);
            fm.applyEnabledFeatureTags(['liga']);
            const freshRaf = queued.shift();
            freshRaf();

            const ligaBtn = section2.querySelector(
                'button[data-feature-tag="liga"]'
            );
            expect(ligaBtn).not.toBeNull();
            expect(ligaBtn.classList.contains('enabled')).toBe(true);
        } finally {
            global.requestAnimationFrame = origRaf;
        }
    });

    test('committed sidebearing undo defers properties UI until its final anchored render', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        const setFontSpy = jest
            .spyOn(canvas, 'setFont')
            .mockResolvedValue(undefined);
        canvas.featuresManager.updateFeaturesUI = jest.fn().mockResolvedValue();
        canvas.textRunEditor.shapeText = jest.fn();
        canvas.outlineEditor.hasPendingSidebearingBboxCenterAnchor = jest.fn(
            () => true
        );
        canvas.outlineEditor.reapplyPendingSidebearingBboxCenterAnchor =
            jest.fn();
        canvas.outlineEditor.clearPendingSidebearingBboxCenterAnchor =
            jest.fn();
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue();
        canvas.render = jest.fn();

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([1, 2, 3]),
                    compilationMode: 'full',
                    dragActive: false
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(setFontSpy).toHaveBeenCalledWith(
            expect.any(ArrayBuffer),
            expect.objectContaining({
                skipInitialShapeRender: true,
                skipPropertiesUIUpdate: true
            })
        );
        expect(
            canvas.outlineEditor.reapplyPendingSidebearingBboxCenterAnchor
        ).toHaveBeenCalledTimes(1);
        expect(canvas.updatePropertiesUI).toHaveBeenCalledWith({
            skipAutoSelectMatchingDrawing: true
        });
        expect(canvas.render).toHaveBeenCalledTimes(1);

        setFontSpy.mockRestore();
    });

    test('live sidebearing preview swaps without reshape or independent compile repaint', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });

        canvas.axesManager = { fontBytes: null };
        canvas.textRunEditor.swapFontBlob = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn();
        canvas.requestRepaintAfterCompile = jest.fn();
        canvas.outlineEditor.isDraggingSidebearing = true;
        const advancesSpy = jest
            .spyOn(canvas.outlineEditor, 'reapplyLastLiveSidebearingAdvances')
            .mockReturnValue(true);
        const anchorSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'reapplyPendingSidebearingBboxCenterAnchor'
            )
            .mockReturnValue(true);
        const ownedSpy = jest.spyOn(
            canvas.outlineEditor,
            'scheduleSidebearingOwnedRepaint'
        );

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([9, 8, 7]),
                    fontRevisionKey: '9',
                    compilationMode: 'outline-only',
                    dataFreshnessMode: 'live-drag-worker-preview',
                    dragActive: true
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(canvas.textRunEditor.swapFontBlob).toHaveBeenCalled();
        expect(canvas.textRunEditor.shapeText).not.toHaveBeenCalled();
        expect(canvas.requestRepaintAfterCompile).not.toHaveBeenCalled();
        expect(advancesSpy).toHaveBeenCalled();
        expect(anchorSpy).toHaveBeenCalled();
        expect(ownedSpy).toHaveBeenCalled();

        advancesSpy.mockRestore();
        anchorSpy.mockRestore();
        ownedSpy.mockRestore();
        global.requestAnimationFrame = originalRequestAnimationFrame;
    });

    test('live outline preview swaps without reshape to preserve kerning', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        canvas.axesManager = { fontBytes: null };
        canvas.textRunEditor.swapFontBlob = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn();
        canvas.requestRepaintAfterCompile = jest.fn();
        canvas.outlineEditor.isDraggingSidebearing = false;
        canvas.outlineEditor.isDraggingPoint = true;

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([4, 5, 6]),
                    fontRevisionKey: '11',
                    compilationMode: 'outline-only',
                    dataFreshnessMode: 'live-drag-worker-preview',
                    dragActive: true
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(canvas.textRunEditor.swapFontBlob).toHaveBeenCalled();
        expect(canvas.textRunEditor.shapeText).not.toHaveBeenCalled();
        expect(canvas.requestRepaintAfterCompile).toHaveBeenCalled();
    });

    test('authoritative outline-only result reshapes after a drag commit', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        canvas.axesManager = { fontBytes: null };
        canvas.textRunEditor.swapFontBlob = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn();
        canvas.requestRepaintAfterCompile = jest.fn();

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([7, 8, 9]),
                    fontRevisionKey: '12',
                    compilationMode: 'outline-only',
                    dataFreshnessMode: 'authoritative-worker-yjs',
                    dragActive: true
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(canvas.textRunEditor.swapFontBlob).toHaveBeenCalled();
        expect(canvas.textRunEditor.shapeText).toHaveBeenCalledWith(true);
        expect(canvas.requestRepaintAfterCompile).toHaveBeenCalled();
    });

    test('authoritative outline-only consume keeps the text-mode caret locked', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        canvas.outlineEditor.active = false;
        canvas.axesManager = { fontBytes: null };
        canvas.textRunEditor.swapFontBlob = jest.fn();
        canvas.textRunEditor.cursorX = 100;
        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 40;
        canvas.requestRepaintAfterCompile = jest.fn();

        expect(canvas.captureIdleViewLock({ kerningPair: false })).toBe(true);
        const lockedScreenX = canvas.viewportManager.fontToScreenCoordinates(
            100,
            0
        ).x;

        canvas.textRunEditor.shapeText = jest.fn(() => {
            canvas.textRunEditor.cursorX = 175;
        });

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([7, 8, 9]),
                    fontRevisionKey: '100',
                    compilationMode: 'outline-only',
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            canvas.viewportManager.fontToScreenCoordinates(
                canvas.textRunEditor.cursorX,
                0
            ).x
        ).toBeCloseTo(lockedScreenX, 5);
        expect(canvas.hasPendingIdleViewLock()).toBe(false);
    });

    test('applyLiveSidebearingVisualSync refreshes dependent glyph advances even when edited glyph widthDelta is 0', () => {
        const {
            applyLiveSidebearingVisualSync
        } = require('../js/sidebearing-utils');
        const refreshGlyphAdvanceDeltasLive = jest.fn(() => true);
        const target = {
            viewportManager: { scale: 1, panX: 0 },
            textRunEditor: {
                getPrecedingGlyphAdvanceDeltaForSelectedGlyph: () => 0,
                refreshGlyphAdvanceDeltasLive
            }
        };

        const result = applyLiveSidebearingVisualSync(target, {
            glyphName: 'l',
            glyphAdvanceDeltas: { n: -19, a: -19 },
            side: 'left',
            previousWidth: 225,
            nextWidth: 225,
            render: false
        });

        expect(result).toEqual({ widthDelta: 0, advancesRefreshed: true });
        expect(refreshGlyphAdvanceDeltasLive).toHaveBeenCalledWith(
            { n: -19, a: -19 },
            { render: false }
        );
    });

    test('live outline-only preview swaps font blob and applies deferred dependent advance deltas atomically before painting', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        const callOrder = [];
        canvas.axesManager = { fontBytes: null };
        canvas.textRunEditor.swapFontBlob = jest.fn(() => {
            callOrder.push('swapFontBlob');
        });
        canvas.outlineEditor.isLiveSidebearingInteractionActive = jest.fn(
            () => false
        );
        canvas.outlineEditor.applyPendingLiveOutlineAdvanceSync = jest.fn(
            () => {
                callOrder.push('applyPendingLiveOutlineAdvanceSync');
                return true;
            }
        );
        canvas.outlineEditor.markLiveOutlinePreviewPresented = jest.fn(() => {
            callOrder.push('markLiveOutlinePreviewPresented');
        });
        canvas.requestRepaintAfterCompile = jest.fn(() => {
            callOrder.push('requestRepaintAfterCompile');
        });

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([1, 2, 3]),
                    fontRevisionKey: '100',
                    compilationMode: 'outline-only',
                    dataFreshnessMode: 'live-drag-worker-preview'
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(callOrder).toEqual([
            'swapFontBlob',
            'applyPendingLiveOutlineAdvanceSync',
            'requestRepaintAfterCompile',
            'markLiveOutlinePreviewPresented'
        ]);
        expect(
            canvas.outlineEditor.applyPendingLiveOutlineAdvanceSync
        ).toHaveBeenCalledWith(100);
    });

    test('deferred outline advance sync is revision-scoped so lagging previews never steal newer deltas', () => {
        const appliedDeltas = [];
        canvas.textRunEditor.computePrecedingAdvanceDelta = jest.fn(
            (advances) => {
                const intrinsic =
                    canvas.textRunEditor.intrinsicGlyphAdvances.get('h');
                return Number.isFinite(advances.h) ? advances.h - intrinsic : 0;
            }
        );
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([['h', 576]]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn(
            (deltas) => {
                appliedDeltas.push({ ...deltas });
                if (typeof deltas.h === 'number') {
                    canvas.textRunEditor.intrinsicGlyphAdvances.set(
                        'h',
                        canvas.textRunEditor.intrinsicGlyphAdvances.get('h') +
                            deltas.h
                    );
                }
                return true;
            }
        );
        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panX = 100;

        const oe = canvas.outlineEditor;
        oe.clearPendingLiveOutlineAdvanceSync();

        // Two revisions in flight: rev 101 (-12) and rev 102 (-109).
        oe.queuePendingLiveOutlineAdvanceSync({
            targetRevision: 101,
            glyphName: 'l',
            glyphAdvanceDeltas: { h: -12 },
            editedSide: null,
            previousWidth: 225,
            nextWidth: 225,
            rightEdgeAnchorScreen: null
        });
        oe.queuePendingLiveOutlineAdvanceSync({
            targetRevision: 102,
            glyphName: 'l',
            glyphAdvanceDeltas: { h: -109 },
            editedSide: null,
            previousWidth: 225,
            nextWidth: 225,
            rightEdgeAnchorScreen: null
        });

        // A stale compile (rev 100) must not consume either queued revision.
        expect(oe.applyPendingLiveOutlineAdvanceSync(100)).toBe(false);
        expect(appliedDeltas).toEqual([]);
        expect(canvas.viewportManager.panX).toBe(100);

        // Rev 101 applies only its own -12 delta and leaves rev 102 queued.
        expect(oe.applyPendingLiveOutlineAdvanceSync(101)).toBe(true);
        expect(appliedDeltas).toEqual([{ h: -12 }]);
        expect(canvas.viewportManager.panX).toBe(112);

        // Rev 102 applies its -109 delta and drains the queue to null.
        expect(oe.applyPendingLiveOutlineAdvanceSync(102)).toBe(true);
        expect(appliedDeltas).toEqual([{ h: -12 }, { h: -109 }]);
        expect(canvas.viewportManager.panX).toBe(221);
        expect(oe._pendingLiveOutlineAdvanceSync).toBeNull();

        // If an intermediate revision is dropped/coalesced, the newer revision
        // merges all deltas up to its revision atomically.
        oe.queuePendingLiveOutlineAdvanceSync({
            targetRevision: 103,
            glyphName: 'l',
            glyphAdvanceDeltas: { h: -10 },
            editedSide: null,
            previousWidth: 225,
            nextWidth: 225,
            rightEdgeAnchorScreen: null
        });
        oe.queuePendingLiveOutlineAdvanceSync({
            targetRevision: 104,
            glyphName: 'l',
            glyphAdvanceDeltas: { h: -15 },
            editedSide: null,
            previousWidth: 225,
            nextWidth: 225,
            rightEdgeAnchorScreen: null
        });
        expect(oe.applyPendingLiveOutlineAdvanceSync(104)).toBe(true);
        expect(appliedDeltas[2]).toEqual({ h: -25 });
        expect(canvas.viewportManager.panX).toBe(246);
        expect(oe._pendingLiveOutlineAdvanceSync).toBeNull();
    });

    test('deferred outline advance sync reads exact compiled advances from swapped hbFont when available', () => {
        const appliedDeltas = [];
        let compiledHAdvance = 576;
        canvas.textRunEditor.hbFont = {
            glyphHAdvance: jest.fn((gid) =>
                gid === 4 ? compiledHAdvance : 225
            ),
            destroy: jest.fn()
        };
        canvas.textRunEditor.shapedGlyphs = [
            { g: 4, ax: 576 },
            { g: 5, ax: 225 }
        ];
        canvas.textRunEditor.glyphNameBuffer = ['h', 'l'];
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['h', 576],
            ['l', 225]
        ]);
        canvas.textRunEditor.computePrecedingAdvanceDelta = jest.fn(
            (advances) => {
                const intrinsic =
                    canvas.textRunEditor.intrinsicGlyphAdvances.get('h');
                return Number.isFinite(advances.h) ? advances.h - intrinsic : 0;
            }
        );
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn(
            (deltas) => {
                appliedDeltas.push({ ...deltas });
                if (typeof deltas.h === 'number') {
                    canvas.textRunEditor.intrinsicGlyphAdvances.set(
                        'h',
                        canvas.textRunEditor.intrinsicGlyphAdvances.get('h') +
                            deltas.h
                    );
                }
                return true;
            }
        );
        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panX = 100;

        const oe = canvas.outlineEditor;
        oe.clearPendingLiveOutlineAdvanceSync();

        // Simulate SharedArrayBuffer overlap: rev 101 was queued with -12 and
        // rev 102 with -109, but the worker compiling rev 101 already read the
        // newer snapshot (advance 455 = 576 - 121).
        oe.queuePendingLiveOutlineAdvanceSync({
            targetRevision: 101,
            glyphName: 'l',
            glyphAdvanceDeltas: { h: -12 },
            editedSide: null,
            previousWidth: 225,
            nextWidth: 225,
            rightEdgeAnchorScreen: null
        });
        oe.queuePendingLiveOutlineAdvanceSync({
            targetRevision: 102,
            glyphName: 'l',
            glyphAdvanceDeltas: { h: -109 },
            editedSide: null,
            previousWidth: 225,
            nextWidth: 225,
            rightEdgeAnchorScreen: null
        });

        compiledHAdvance = 455;
        expect(oe.applyPendingLiveOutlineAdvanceSync(101)).toBe(true);
        expect(appliedDeltas).toEqual([{ h: -121 }]);
        expect(canvas.viewportManager.panX).toBe(221);

        // When rev 102 lands with the same compiled advance 455, no duplicate
        // shift is applied.
        expect(oe.applyPendingLiveOutlineAdvanceSync(102)).toBe(false);
        expect(appliedDeltas).toEqual([{ h: -121 }]);
        expect(canvas.viewportManager.panX).toBe(221);
        expect(oe._pendingLiveOutlineAdvanceSync).toBeNull();
    });

    test('live outline drag refresh keeps previously affected dependents staged across vertical/no-change frames', async () => {
        const fontManager = require('../js/font-manager').default;
        const oe = canvas.outlineEditor;
        oe.resetLiveOutlineRefreshState();
        const draggingSpy = jest
            .spyOn(oe, 'draggingSomething', 'get')
            .mockReturnValue(true);
        oe.getCurrentDrawingId = jest.fn(() => 'M1');
        const stagedBatches = [];
        oe.stageLivePreviewTargets = jest.fn(async (targets) => {
            stagedBatches.push(targets.map((t) => t.glyphName));
        });
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                requestRecompileWithoutDataChange: jest.fn()
            });

        try {
            // Frame 1: l and h both changed.
            oe.queueLiveVisibleOutlineDependentRefresh(
                'mouse-drag-outline',
                new Set(['l', 'h'])
            );
            await oe.liveDragEditFunnel.drainAndClearQueued();

            // Frame 2: only l changed (e.g. vertical move or h unchanged on this tick).
            oe.queueLiveVisibleOutlineDependentRefresh(
                'mouse-drag-outline',
                new Set(['l'])
            );
            await oe.liveDragEditFunnel.drainAndClearQueued();

            expect(stagedBatches).toEqual([
                ['l', 'h'],
                ['l', 'h']
            ]);
            expect(oe._liveOutlineRefreshGlyphNames).toEqual(
                new Set(['l', 'h'])
            );

            oe.resetLiveOutlineRefreshState();
            expect(oe._liveOutlineRefreshGlyphNames).toEqual(new Set());
        } finally {
            draggingSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('anchor-only consume keeps the text-mode caret locked', async () => {
        const { setupFontLoadingListener } = require('../js/glyph-canvas');
        setupFontLoadingListener();

        canvas.outlineEditor.active = false;
        canvas.axesManager = { fontBytes: null };
        canvas.textRunEditor.swapFontBlob = jest.fn();
        canvas.textRunEditor.cursorX = 100;
        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 40;
        canvas.requestRepaintAfterCompile = jest.fn();

        expect(canvas.captureIdleViewLock({ kerningPair: false })).toBe(true);
        const lockedScreenX = canvas.viewportManager.fontToScreenCoordinates(
            100,
            0
        ).x;

        canvas.textRunEditor.shapeText = jest.fn(() => {
            canvas.textRunEditor.cursorX = 175;
        });

        window.dispatchEvent(
            new CustomEvent('editingFontCompiled', {
                detail: {
                    fontBytes: new Uint8Array([4, 5, 6]),
                    fontRevisionKey: '101',
                    compilationMode: 'anchor-only',
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            canvas.viewportManager.fontToScreenCoordinates(
                canvas.textRunEditor.cursorX,
                0
            ).x
        ).toBeCloseTo(lockedScreenX, 5);
        expect(canvas.hasPendingIdleViewLock()).toBe(false);
    });

    test('requestRepaintAfterCompile refreshes hit detection in outline mode', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const renderSpy = jest
            .spyOn(canvas, 'render')
            .mockImplementation(() => {
                canvas.hasDeferredRenderRequest = false;
            });

        try {
            canvas.outlineEditor.active = true;
            canvas.outlineEditor.performHitDetection = jest.fn();
            global.requestAnimationFrame = jest.fn((callback) => {
                callback(0);
                return 1;
            });

            canvas.requestRepaintAfterCompile();

            expect(renderSpy).toHaveBeenCalledTimes(1);
            expect(
                canvas.outlineEditor.performHitDetection
            ).toHaveBeenCalledWith(null);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
            renderSpy.mockRestore();
        }
    });

    test('render defers while an idle view lock is pending', () => {
        window.isTest = () => true;
        delete window.__liveTextDiagnostics;
        const rendererRender = jest.spyOn(canvas.renderer, 'render');
        canvas.outlineEditor.active = false;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 10;
        canvas.viewportManager.scale = 2;
        canvas.textRunEditor.cursorX = 100;

        expect(canvas.captureIdleViewLock({ kerningPair: false })).toBe(true);
        rendererRender.mockClear();
        canvas.render();

        expect(rendererRender).not.toHaveBeenCalled();
        expect(canvas.hasDeferredRenderRequest).toBe(true);
        expect(window.__liveTextDiagnostics.entries.at(-1)).toEqual(
            expect.objectContaining({
                source: 'canvas.render.deferred',
                detail: expect.objectContaining({
                    reason: 'pendingIdleViewLock',
                    pendingIdleViewLock: true,
                    viewport: expect.objectContaining({ panX: 40 })
                })
            })
        );

        canvas.consumeIdleViewLockAfterReshape();
        rendererRender.mockClear();
        canvas.render();
        expect(rendererRender).toHaveBeenCalledTimes(1);
        expect(window.__liveTextDiagnostics.entries.at(-1).source).toBe(
            'canvas.render'
        );
        rendererRender.mockRestore();
    });

    test('requestRepaintAfterCompile waits for a pending idle view lock', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const renderSpy = jest.spyOn(canvas, 'render');
        const rafCallbacks = [];

        try {
            canvas.outlineEditor.active = false;
            canvas.outlineEditor.performHitDetection = jest.fn();
            canvas.viewportManager.panX = 40;
            canvas.viewportManager.scale = 2;
            canvas.textRunEditor.cursorX = 100;
            expect(canvas.captureIdleViewLock({ kerningPair: false })).toBe(
                true
            );
            global.requestAnimationFrame = jest.fn((callback) => {
                rafCallbacks.push(callback);
                return rafCallbacks.length;
            });

            canvas.requestRepaintAfterCompile();
            expect(rafCallbacks).toHaveLength(1);
            rafCallbacks[0](0);
            expect(renderSpy).not.toHaveBeenCalled();
            expect(
                canvas.outlineEditor.performHitDetection
            ).not.toHaveBeenCalled();
            expect(rafCallbacks).toHaveLength(2);

            canvas.consumeIdleViewLockAfterReshape();
            rafCallbacks[1](0);
            expect(renderSpy).toHaveBeenCalledTimes(1);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
            renderSpy.mockRestore();
            canvas.clearIdleViewLock();
        }
    });

    test('releaseDeferredPaintAfterFailedCompile clears a pending idle lock and paints', () => {
        const rendererRender = jest.spyOn(canvas.renderer, 'render');
        canvas.outlineEditor.active = false;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.scale = 2;
        canvas.textRunEditor.cursorX = 100;

        expect(canvas.captureIdleViewLock({ kerningPair: false })).toBe(true);
        rendererRender.mockClear();
        canvas.releaseDeferredPaintAfterFailedCompile();

        expect(canvas.hasPendingIdleViewLock()).toBe(false);
        expect(rendererRender).toHaveBeenCalled();
        rendererRender.mockRestore();
    });

    test('setFont skips properties UI refresh when requested', async () => {
        canvas.initialFontLoaded = true;
        canvas.textRunEditor.setFont = jest.fn().mockResolvedValue({});
        canvas.textRunEditor.rebuildEditingFontNameToGid = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn();
        canvas.axesManager.updateAxesUI = jest.fn().mockResolvedValue();
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue();

        await canvas.setFont(new Uint8Array([1, 2, 3]).buffer, {
            skipInitialShapeRender: true,
            skipPropertiesUIUpdate: true
        });

        expect(canvas.textRunEditor.setFont).toHaveBeenCalledTimes(1);
        expect(canvas.axesManager.updateAxesUI).toHaveBeenCalledTimes(1);
        expect(canvas.textRunEditor.shapeText).toHaveBeenCalledWith(true);
        expect(canvas.updatePropertiesUI).not.toHaveBeenCalled();
    });

    test('setFont dispatches canvasInitialReady after shaping without zooming', async () => {
        const readyEvents = [];
        const onCanvasInitialReady = (event) => readyEvents.push(event.detail);
        window.addEventListener('canvasInitialReady', onCanvasInitialReady);

        canvas.initialFontLoaded = false;
        canvas.textRunEditor.setFont = jest.fn().mockResolvedValue({});
        canvas.textRunEditor.rebuildEditingFontNameToGid = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn(() => {
            canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0 }];
        });
        canvas.axesManager.updateAxesUI = jest.fn().mockResolvedValue();
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue();
        canvas.selectStation = jest.fn().mockResolvedValue();
        canvas.viewportManager.zoomToFitText = jest.fn(() => 0.4);

        try {
            await canvas.setFont(new Uint8Array([1, 2, 3]).buffer);

            expect(canvas.viewportManager.zoomToFitText).not.toHaveBeenCalled();
            expect(readyEvents).toHaveLength(1);
            expect(readyEvents[0]).toEqual(
                expect.objectContaining({
                    source: 'initial-shape-complete'
                })
            );
        } finally {
            window.removeEventListener(
                'canvasInitialReady',
                onCanvasInitialReady
            );
        }
    });

    test('setFont tags canvasInitialReady with the current open-session id from fontOpenLifecycle', async () => {
        const readyEvents = [];
        const onCanvasInitialReady = (event) => readyEvents.push(event.detail);
        window.addEventListener('canvasInitialReady', onCanvasInitialReady);

        canvas.initialFontLoaded = false;
        canvas.textRunEditor.setFont = jest.fn().mockResolvedValue({});
        canvas.textRunEditor.rebuildEditingFontNameToGid = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn(() => {
            canvas.textRunEditor.shapedGlyphs = [];
        });
        canvas.axesManager.updateAxesUI = jest.fn().mockResolvedValue();
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue();
        canvas.selectStation = jest.fn().mockResolvedValue();
        canvas.viewportManager.zoomToFitText = jest.fn(() => undefined);

        window.dispatchEvent(
            new CustomEvent('fontOpenLifecycle', {
                detail: {
                    phase: 'fontLoaded',
                    openSessionId: 'open-session-new-font'
                }
            })
        );

        try {
            await canvas.setFont(new Uint8Array([1, 2, 3]).buffer);

            expect(readyEvents).toHaveLength(1);
            expect(readyEvents[0]).toEqual(
                expect.objectContaining({
                    openSessionId: 'open-session-new-font',
                    source: 'initial-shape-complete'
                })
            );
        } finally {
            window.removeEventListener(
                'canvasInitialReady',
                onCanvasInitialReady
            );
        }
    });

    test('setFont sends canvasInitialReady once per open session', async () => {
        const readyEvents = [];
        const onCanvasInitialReady = (event) => readyEvents.push(event.detail);
        window.addEventListener('canvasInitialReady', onCanvasInitialReady);

        canvas.initialFontLoaded = false;
        canvas.textRunEditor.setFont = jest.fn().mockResolvedValue({});
        canvas.textRunEditor.rebuildEditingFontNameToGid = jest.fn();
        canvas.textRunEditor.shapeText = jest.fn(() => {
            canvas.textRunEditor.shapedGlyphs = [];
        });
        canvas.axesManager.updateAxesUI = jest.fn().mockResolvedValue();
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue();
        canvas.selectStation = jest.fn().mockResolvedValue();
        const openSession = (openSessionId) =>
            window.dispatchEvent(
                new CustomEvent('fontOpenLifecycle', {
                    detail: { phase: 'fontLoaded', openSessionId }
                })
            );
        const fontBytes = new Uint8Array([1, 2, 3]).buffer;

        try {
            openSession('open-session-first');
            await canvas.setFont(fontBytes);
            await canvas.setFont(fontBytes);
            openSession('open-session-second');
            await canvas.setFont(fontBytes);

            expect(readyEvents.map((detail) => detail.openSessionId)).toEqual([
                'open-session-first',
                'open-session-second'
            ]);
        } finally {
            window.removeEventListener(
                'canvasInitialReady',
                onCanvasInitialReady
            );
        }
    });

    test('applyInitialViewportFit zooms to shaped text using metric bounds', async () => {
        canvas.textRunEditor.shapedGlyphs = [{ ax: 800, dx: 0, dy: 0 }];
        canvas.textRunEditor.updateCursorVisualPosition = jest.fn();
        canvas.getTextModeVerticalMetricsBand = jest.fn(() => ({
            lowest: -200,
            highest: 800
        }));
        canvas.canvas.getBoundingClientRect = jest.fn(() => ({
            width: 1000,
            height: 800,
            top: 0,
            left: 0,
            bottom: 800,
            right: 1000
        }));
        canvas.viewportManager.zoomToFitText = jest.fn(
            (_glyphs, _rect, _render, _margin, onComplete) => {
                onComplete?.();
                return 0.5;
            }
        );
        canvas.viewportManager.zoomToFitCursor = jest.fn();

        await canvas.applyInitialViewportFit();

        expect(canvas.viewportManager.zoomToFitText).toHaveBeenCalledTimes(1);
        expect(canvas.viewportManager.zoomToFitCursor).not.toHaveBeenCalled();
        expect(canvas.viewportManager.zoomToFitText.mock.calls[0][5]).toEqual({
            minY: -200,
            maxY: 800
        });
    });

    test('applyInitialViewportFit centers the caret when no glyphs are shaped', async () => {
        canvas.textRunEditor.shapedGlyphs = [];
        canvas.textRunEditor.cursorX = 0;
        canvas.textRunEditor.updateCursorVisualPosition = jest.fn();
        canvas.getTextModeVerticalMetricsBand = jest.fn(() => ({
            lowest: -400,
            highest: 1600
        }));
        canvas.canvas.getBoundingClientRect = jest.fn(() => ({
            width: 1000,
            height: 800,
            top: 0,
            left: 0,
            bottom: 800,
            right: 1000
        }));
        canvas.viewportManager.zoomToFitText = jest.fn();
        canvas.viewportManager.zoomToFitCursor = jest.fn(
            (_x, _rect, _render, _bounds, _margin, onComplete) => {
                onComplete?.();
                return 0.4;
            }
        );

        await canvas.applyInitialViewportFit();

        expect(canvas.viewportManager.zoomToFitText).not.toHaveBeenCalled();
        expect(canvas.viewportManager.zoomToFitCursor).toHaveBeenCalledTimes(1);
        expect(canvas.viewportManager.zoomToFitCursor.mock.calls[0][0]).toBe(0);
        expect(canvas.viewportManager.zoomToFitCursor.mock.calls[0][3]).toEqual(
            {
                minY: -400,
                maxY: 1600
            }
        );
    });
});

// ==================== Hit Testing Tests ====================

describe('GlyphCanvas hit testing', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 1000, dx: 0, dy: 0, g: 0 }];
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    Component: {
                        reference: 'A',
                        transform: [1, 0, 0, 1, 100, 100]
                    }
                },
                {
                    Path: {
                        nodes: [{ x: 200, y: 200, type: 'l' }],
                        closed: true
                    }
                }
            ],
            anchors: [{ x: 300, y: 300 }]
        };
        canvas.viewportManager = new ViewportManager(1, 0, 0);
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should correctly identify hovered component', () => {
        canvas.mouseX = 100;
        canvas.mouseY = -100;
        canvas.outlineEditor.updateHoveredComponent();
        expect(canvas.outlineEditor.hoveredComponentIndex).toBe(0);
    });

    test('should correctly identify hovered anchor', () => {
        canvas.mouseX = 300;
        canvas.mouseY = -300;
        canvas.outlineEditor.updateHoveredAnchor();
        expect(canvas.outlineEditor.hoveredAnchorIndex).toBe(0);
    });

    test('should correctly identify hovered point', () => {
        canvas.mouseX = 200;
        canvas.mouseY = -200;
        canvas.outlineEditor.updateHoveredPoint();
        expect(canvas.outlineEditor.hoveredPointIndex).toEqual({
            contourIndex: 1,
            nodeIndex: 0
        });
    });

    test('should clear hovered component when mouse moves away', () => {
        canvas.mouseX = 100;
        canvas.mouseY = -100;
        canvas.outlineEditor.updateHoveredComponent();
        expect(canvas.outlineEditor.hoveredComponentIndex).toBe(0);

        canvas.mouseX = 1000;
        canvas.mouseY = -1000;
        canvas.outlineEditor.updateHoveredComponent();
        expect(canvas.outlineEditor.hoveredComponentIndex).toBe(null);
    });

    test('should clear hovered anchor when mouse moves away', () => {
        canvas.mouseX = 300;
        canvas.mouseY = -300;
        canvas.outlineEditor.updateHoveredAnchor();
        expect(canvas.outlineEditor.hoveredAnchorIndex).toBe(0);

        canvas.mouseX = 1000;
        canvas.mouseY = -1000;
        canvas.outlineEditor.updateHoveredAnchor();
        expect(canvas.outlineEditor.hoveredAnchorIndex).toBe(null);
    });

    test('should clear hovered point when mouse moves away', () => {
        canvas.mouseX = 200;
        canvas.mouseY = -200;
        canvas.outlineEditor.updateHoveredPoint();
        expect(canvas.outlineEditor.hoveredPointIndex).toEqual({
            contourIndex: 1,
            nodeIndex: 0
        });

        canvas.mouseX = 1000;
        canvas.mouseY = -1000;
        canvas.outlineEditor.updateHoveredPoint();
        expect(canvas.outlineEditor.hoveredPointIndex).toBe(null);
    });

    test('should not mark neighboring glyphs hovered while cmd drawing is active in edit mode', () => {
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 100, dx: 0, dy: 0, g: 0 },
            { ax: 100, dx: 0, dy: 0, g: 1 }
        ];
        canvas.textRunEditor.hbFont = {
            glyphToPath: jest.fn(() => 'M0 0 L80 0 L80 80 L0 80 Z'),
            destroy: jest.fn()
        };
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.cmdKeyPressed = true;
        canvas.outlineEditor.hoveredGlyphIndex = 1;
        canvas.mouseX = 150;
        canvas.mouseY = 50;

        canvas.updateHoveredGlyph();

        expect(canvas.outlineEditor.hoveredGlyphIndex).toBe(-1);
    });

    test('should not mark neighboring glyphs hovered when an active-glyph anchor is hovered', () => {
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 100, dx: 0, dy: 0, g: 0 },
            { ax: 100, dx: 0, dy: 0, g: 1 }
        ];
        canvas.textRunEditor.hbFont = {
            glyphToPath: jest.fn(() => 'M0 0 L80 0 L80 80 L0 80 Z'),
            destroy: jest.fn()
        };
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.hoveredAnchorIndex = 0;
        canvas.outlineEditor.hoveredGlyphIndex = 1;
        canvas.mouseX = 150;
        canvas.mouseY = 50;

        canvas.updateHoveredGlyph();

        expect(canvas.outlineEditor.hoveredGlyphIndex).toBe(-1);
    });

    test('getCachedHbGlyphOutline computes SVG bounds and isShapedGlyphVisuallyEmpty distinguishes ink from empty glyphs', () => {
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 100, dx: 0, dy: 0, g: 1 },
            { ax: 100, dx: 0, dy: 0, g: 2 }
        ];
        canvas.textRunEditor.hbFont = {
            glyphToPath: jest.fn((gid) =>
                gid === 1 ? 'M10 20 L90 20 L90 120 L10 120 Z' : ''
            ),
            destroy: jest.fn()
        };

        const inked = canvas.textRunEditor.getCachedHbGlyphOutline(1);
        expect(inked?.bounds).toEqual({
            minX: 10,
            minY: 20,
            maxX: 90,
            maxY: 120,
            width: 80,
            height: 100
        });
        expect(canvas.isShapedGlyphVisuallyEmpty(0)).toBe(false);
        expect(canvas.isShapedGlyphVisuallyEmpty(1)).toBe(true);
    });

    test('performHitDetection clears component hover when an anchor is hovered', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.isPreviewMode = false;
        canvas.mouseX = 300;
        canvas.mouseY = -300;
        canvas.outlineEditor.hoveredComponentIndex = 0;

        canvas.outlineEditor.performHitDetection(null);

        expect(canvas.outlineEditor.hoveredAnchorIndex).toBe(0);
        expect(canvas.outlineEditor.hoveredComponentIndex).toBe(null);
    });

    test('onSingleClick selects a hovered anchor even if a component is also hovered', async () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.isPreviewMode = false;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.hoveredComponentIndex = 0;
        canvas.outlineEditor.hoveredAnchorIndex = 0;
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredPathSegment = null;
        jest.spyOn(canvas, 'updatePropertyPanel').mockImplementation(() => {});
        jest.spyOn(canvas, 'render').mockImplementation(() => {});

        await canvas.outlineEditor.onSingleClick({
            shiftKey: false,
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            clientX: 0,
            clientY: 0
        });

        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
        expect(canvas.outlineEditor.isDraggingAnchor).toBe(true);
        expect(canvas.outlineEditor.isDraggingComponent).toBe(false);
    });

    test('updateHoveredPointAndAnchor prefers a stacked anchor just outside the node pick radius', () => {
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    Path: {
                        nodes: [{ x: 50, y: 50, type: 'l' }],
                        closed: true
                    }
                }
            ],
            anchors: [{ x: 50, y: 50 }]
        };
        // Node pick is ~9px at this zoom; coincident extra is 12px, so 11px
        // out is only the stacked-anchor ring.
        canvas.mouseX = 61;
        canvas.mouseY = -50;

        canvas.outlineEditor.updateHoveredPointAndAnchor();

        expect(canvas.outlineEditor.hoveredAnchorIndex).toBe(0);
        expect(canvas.outlineEditor.hoveredPointIndex).toBe(null);
    });
});

describe('GlyphCanvas sidebearing handle movement', () => {
    let canvas;
    let currentFontSpy;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');

        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Sidebearing Test' }
            },
            note: '',
            date: '2026-03-21',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {
                'com.schriftgestalt.Glyphs.kerningRTL': {
                    'master-1': {
                        '@MMK_R_AFirst': {
                            '@MMK_L_VSecond': -120
                        }
                    }
                }
            }
        });

        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.renderVerticalMetrics = { Descender: -200 };
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 400, y: 0, nodetype: 'Line' },
                        { x: 400, y: 700, nodetype: 'Line' },
                        { x: 100, y: 700, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.saveDrawingData = jest.fn();
    });

    afterEach(() => {
        currentFontSpy.mockRestore();
        canvas.destroy();
    });

    test('normalizes legacy format_specific RTL kerning into master kerning_rtl on load', () => {
        const fontModel = fontManager.currentFont.fontModel;

        expect(fontModel.stations[0].kerning_rtl['@AFirst:@VSecond']).toBe(
            -120
        );
        // The flat map is the only truth: the Glyphs-style copy is gone for
        // every master the font has.
        expect(
            fontModel.format_specific?.['com.schriftgestalt.Glyphs.kerningRTL']
        ).toBeUndefined();
    });

    test('detects hovered editable sidebearing handles', () => {
        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: handle.x,
            glyphY: handle.y
        }));

        canvas.outlineEditor.updateHoveredSidebearingHandle();

        expect(canvas.outlineEditor.hoveredSidebearingHandle).toEqual({
            side: 'left',
            editable: true
        });
    });

    test('keeps the handle on the lowest metric line at different zoom levels', () => {
        const originalScale = canvas.viewportManager.scale;
        const originalPanY = canvas.viewportManager.panY;
        const metricY = -200;

        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panY = 0;
        const handleAtScale1 =
            canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        const screenYAtScale1 = -handleAtScale1.y * 1 + 0;

        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panY = 0;
        const handleAtScale2 =
            canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        const screenYAtScale2 = -handleAtScale2.y * 2 + 0;

        canvas.viewportManager.scale = originalScale;
        canvas.viewportManager.panY = originalPanY;

        expect(handleAtScale1.metricY).toBeCloseTo(metricY, 5);
        expect(handleAtScale2.metricY).toBeCloseTo(metricY, 5);
        expect(screenYAtScale1).toBeCloseTo(-metricY * 1, 5);
        expect(screenYAtScale2).toBeCloseTo(-metricY * 2, 5);
    });

    test('uses the lowest drawn vertical metric line instead of unrelated metric keys', () => {
        canvas.outlineEditor.renderVerticalMetrics = {
            Descender: -200,
            NonRenderedMetric: -450
        };

        const originalScale = canvas.viewportManager.scale;
        const originalPanY = canvas.viewportManager.panY;
        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panY = 0;

        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        canvas.viewportManager.scale = originalScale;
        canvas.viewportManager.panY = originalPanY;

        expect(handle.y).toBeCloseTo(-200, 5);
        expect(handle.metricY).toBeCloseTo(-200, 5);
    });

    test('keeps handles between the highest and lowest visible metric lines when bottom snapping kicks in', () => {
        canvas.outlineEditor.renderVerticalMetrics = {
            Ascender: 700,
            Descender: -200
        };
        canvas.outlineEditor.canvas = canvas.canvas;
        canvas.canvas.height = 600 * (window.devicePixelRatio || 1);

        const originalScale = canvas.viewportManager.scale;
        const originalPanY = canvas.viewportManager.panY;

        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panY = 2000;

        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];

        canvas.viewportManager.scale = originalScale;
        canvas.viewportManager.panY = originalPanY;

        expect(handle.y).toBeCloseTo(700, 5);
        expect(handle.metricY).toBeCloseTo(-200, 5);
    });

    test('snaps the handle to 10 screen pixels from the viewport edge', () => {
        canvas.outlineEditor.renderVerticalMetrics = {
            Ascender: 700,
            Descender: -200
        };
        canvas.outlineEditor.canvas = canvas.canvas;
        canvas.canvas.height = 600 * (window.devicePixelRatio || 1);

        const originalScale = canvas.viewportManager.scale;
        const originalPanY = canvas.viewportManager.panY;

        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panY = 1000;

        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        const handleScreenY = -handle.y + canvas.viewportManager.panY;

        canvas.viewportManager.scale = originalScale;
        canvas.viewportManager.panY = originalPanY;

        expect(handleScreenY).toBeCloseTo(590, 5);
        expect(handle.metricY).toBeCloseTo(-200, 5);
    });

    test('snaps the handle to the viewport on a lower text-run line', () => {
        canvas.outlineEditor.renderVerticalMetrics = {
            Ascender: 700,
            Descender: -200
        };
        canvas.outlineEditor.canvas = canvas.canvas;
        canvas.canvas.height = 600 * (window.devicePixelRatio || 1);
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0, baselineY: 0, lineIndex: 0 },
            { ax: 500, dx: 0, dy: 0, g: 0, baselineY: -1200, lineIndex: 1 }
        ];
        canvas.textRunEditor.selectedGlyphIndex = 1;

        const originalScale = canvas.viewportManager.scale;
        const originalPanY = canvas.viewportManager.panY;

        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panY = 0;

        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        const originY = -1200;
        const handleScreenY = -(handle.y + originY);

        canvas.viewportManager.scale = originalScale;
        canvas.viewportManager.panY = originalPanY;

        expect(handleScreenY).toBeCloseTo(590, 5);
        expect(handle.metricY).toBeCloseTo(-200, 5);
        expect(handle.y).toBeGreaterThan(-200);
    });

    test('snaps the handle above the overlay property panel', () => {
        canvas.outlineEditor.renderVerticalMetrics = {
            Ascender: 700,
            Descender: -200
        };
        canvas.outlineEditor.canvas = canvas.canvas;
        canvas.canvas.getBoundingClientRect = () => ({
            width: 800,
            height: 600,
            top: 0,
            left: 0,
            right: 800,
            bottom: 600,
            x: 0,
            y: 0,
            toJSON() {}
        });
        canvas.propertyPanel.classList.remove('hidden');
        canvas.propertyPanel.getBoundingClientRect = () => ({
            width: 800,
            height: 80,
            top: 520,
            left: 0,
            right: 800,
            bottom: 600,
            x: 0,
            y: 520,
            toJSON() {}
        });

        const originalScale = canvas.viewportManager.scale;
        const originalPanY = canvas.viewportManager.panY;
        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panY = 1000;

        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        const handleScreenY = -handle.y + canvas.viewportManager.panY;

        canvas.viewportManager.scale = originalScale;
        canvas.viewportManager.panY = originalPanY;

        expect(handleScreenY).toBeCloseTo(510, 5);
    });

    test('ignores inactive sidebearing handles for hover interaction', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    format_specific: {
                        metric_left: '=20'
                    },
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Sidebearing Test' }
            },
            note: '',
            date: '2026-03-21',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });

        const handle = canvas.outlineEditor.getVisibleSidebearingHandles()[0];
        expect(handle.editable).toBe(false);

        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: handle.x,
            glyphY: handle.y
        }));

        canvas.outlineEditor.updateHoveredSidebearingHandle();

        expect(canvas.outlineEditor.hoveredSidebearingHandle).toBe(null);
    });

    test('Fustat glyph a manual LSB handle stays selectable for dragging', () => {
        const font = Font.fromData(loadFontFixture('Fustat.glyphs'));
        const glyph = font.findGlyph('a');
        const drawing = glyph.drawings[0];

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });

        canvas.outlineEditor.drawingData = {
            ...drawing.toJSON(),
            isInterpolated: false
        };
        canvas.outlineEditor.selectedDrawingId = drawing.id;
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: glyph.name }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => glyph.name);

        const handles = canvas.outlineEditor.getVisibleSidebearingHandles();
        const leftHandle = handles.find((handle) => handle.side === 'left');
        const rightHandle = handles.find((handle) => handle.side === 'right');

        expect(leftHandle).toBeTruthy();
        expect(leftHandle.editable).toBe(true);
        expect(rightHandle).toBeTruthy();
        expect(rightHandle.editable).toBe(false);

        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: leftHandle.x,
            glyphY: leftHandle.y
        }));

        canvas.outlineEditor.updateHoveredSidebearingHandle();

        expect(canvas.outlineEditor.hoveredSidebearingHandle).toEqual({
            side: 'left',
            editable: true
        });

        canvas.outlineEditor.onSingleClick({
            clientX: 10,
            clientY: 20,
            detail: 1
        });

        expect(canvas.outlineEditor.selectedSidebearingHandle).toEqual({
            side: 'left',
            editable: true
        });
        expect(canvas.outlineEditor.isDraggingSidebearing).toBe(true);
    });

    test('moving the left sidebearing handle right decreases the sidebearing', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });

        try {
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'left',
                editable: true
            };
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._sidebearingPointerBaselineReady = false;
            canvas.viewportManager.scale = 2;
            canvas.viewportManager.panX = 100;
            canvas.outlineEditor.transformMouseToComponentSpace = jest
                .fn()
                .mockReturnValueOnce({ glyphX: 10, glyphY: 0 })
                .mockReturnValue({ glyphX: 25, glyphY: -5 });

            canvas.onMouseMove({ clientX: 10, clientY: 20 });
            canvas.onMouseMove({ clientX: 25, clientY: 15 });
            expect(pendingFrames).toHaveLength(1);
            pendingFrames.splice(0).forEach((callback) => callback());

            expect(canvas.outlineEditor.drawingData.width).toBe(485);
            expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(
                85
            );
            expect(canvas.viewportManager.panX).toBe(130);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('fixed-pointer LSB after pan produces zero next-frame delta', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });

        try {
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'left',
                editable: true
            };
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._sidebearingPointerBaselineReady = false;
            canvas.viewportManager.scale = 2;
            canvas.viewportManager.panX = 100;

            let pointerX = 10;
            canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(
                () => ({
                    glyphX: pointerX,
                    glyphY: 0
                })
            );

            canvas.onMouseMove({ clientX: 10, clientY: 20 });
            pointerX = 30;
            canvas.onMouseMove({ clientX: 30, clientY: 20 });
            pendingFrames.splice(0).forEach((callback) => callback());

            const widthAfterFirst = canvas.outlineEditor.drawingData.width;
            const lastGlyphX = canvas.outlineEditor.lastGlyphX;

            // Stationary pointer: next coalesced frame must apply zero delta.
            canvas.onMouseMove({ clientX: 30, clientY: 20 });
            expect(pendingFrames).toHaveLength(1);
            pendingFrames.splice(0).forEach((callback) => callback());

            expect(canvas.outlineEditor.drawingData.width).toBe(
                widthAfterFirst
            );
            expect(canvas.outlineEditor.lastGlyphX).toBe(lastGlyphX);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('sidebearing drag coalesces multiple moves into one mutation while preview is pending', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });
        const renderSpy = jest.spyOn(canvas, 'render');
        const applySpy = jest.spyOn(
            canvas.outlineEditor,
            'adjustSelectedSidebearing'
        );

        try {
            canvas.outlineEditor.selectedSidebearingHandle = {
                side: 'right',
                editable: true
            };
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor._sidebearingPointerBaselineReady = false;
            canvas.outlineEditor.transformMouseToComponentSpace = jest
                .fn()
                .mockReturnValueOnce({ glyphX: 0, glyphY: 0 })
                .mockReturnValue({ glyphX: 30, glyphY: 0 });

            canvas.onMouseMove({ clientX: 1, clientY: 1 });
            canvas.onMouseMove({ clientX: 2, clientY: 1 });
            canvas.onMouseMove({ clientX: 3, clientY: 1 });
            expect(pendingFrames).toHaveLength(1);
            expect(applySpy).not.toHaveBeenCalled();
            expect(renderSpy).not.toHaveBeenCalled();

            pendingFrames.splice(0).forEach((callback) => callback());
            expect(applySpy).toHaveBeenCalledTimes(1);
            expect(renderSpy).not.toHaveBeenCalled();
        } finally {
            applySpy.mockRestore();
            renderSpy.mockRestore();
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('live sidebearing session reports interaction active for preview gating', () => {
        expect(canvas.outlineEditor.isLiveSidebearingInteractionActive()).toBe(
            false
        );
        canvas.outlineEditor.isDraggingSidebearing = true;
        expect(canvas.outlineEditor.isLiveSidebearingInteractionActive()).toBe(
            true
        );
        canvas.outlineEditor.isDraggingSidebearing = false;
        canvas.outlineEditor._keyboardPreviewCommitState.sidebearingActive = true;
        expect(canvas.outlineEditor.isLiveSidebearingInteractionActive()).toBe(
            true
        );
    });

    test('sidebearing owned repaint re-applies advances and bbox anchor once', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });
        const renderSpy = jest.spyOn(canvas, 'render');
        const advancesSpy = jest
            .spyOn(canvas.outlineEditor, 'reapplyLastLiveSidebearingAdvances')
            .mockReturnValue(true);
        const anchorSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'reapplyPendingSidebearingBboxCenterAnchor'
            )
            .mockReturnValue(true);

        try {
            canvas.outlineEditor._keyboardPreviewCommitState.sidebearingActive = true;
            canvas.outlineEditor.scheduleSidebearingOwnedRepaint();
            canvas.outlineEditor.scheduleSidebearingOwnedRepaint();
            expect(pendingFrames).toHaveLength(1);
            pendingFrames.splice(0).forEach((callback) => callback());
            expect(advancesSpy).toHaveBeenCalledTimes(1);
            expect(anchorSpy).toHaveBeenCalledTimes(1);
            expect(renderSpy).toHaveBeenCalledTimes(1);
        } finally {
            advancesSpy.mockRestore();
            anchorSpy.mockRestore();
            renderSpy.mockRestore();
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('sidebearing preview paints after the blob swap while dragging', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });
        const renderSpy = jest.spyOn(canvas, 'render');

        try {
            canvas.outlineEditor.isDraggingSidebearing = true;
            canvas.outlineEditor.scheduleSidebearingOwnedRepaint();

            expect(pendingFrames).toHaveLength(1);
            pendingFrames.splice(0).forEach((callback) => callback());
            expect(renderSpy).toHaveBeenCalledTimes(1);
        } finally {
            renderSpy.mockRestore();
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('sidebearing preview paints after it arrives following mouse-up', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const pendingFrames = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            pendingFrames.push(callback);
            return pendingFrames.length;
        });
        const renderSpy = jest.spyOn(canvas, 'render');

        try {
            canvas.outlineEditor.isDraggingSidebearing = false;
            canvas.outlineEditor.scheduleSidebearingOwnedRepaint();

            expect(pendingFrames).toHaveLength(1);
            pendingFrames.splice(0).forEach((callback) => callback());
            expect(renderSpy).toHaveBeenCalledTimes(1);
        } finally {
            renderSpy.mockRestore();
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('sidebearing drags refresh live advances for keyed dependent glyphs', () => {
        const font = Font.fromData(loadFontFixture('metricskeys.glyphs'));
        const glyphName = 'l';
        const drawing = font.findGlyph(glyphName).drawings[0];
        const stationId = drawing.station.master;
        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });

        canvas.outlineEditor.drawingData = {
            ...drawing.toJSON(),
            isInterpolated: false
        };
        canvas.outlineEditor.selectedDrawingId = drawing.id;
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [{ glyphName }]);
        canvas.getCurrentGlyphName = jest.fn(() => glyphName);
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.glyphNameBuffer = [
            'l',
            'n',
            'a',
            'adieresis',
            'aring'
        ];
        canvas.textRunEditor.shapedGlyphs =
            canvas.textRunEditor.glyphNameBuffer.map(
                (visibleGlyphName, index) => ({
                    ax: font
                        .findGlyph(visibleGlyphName)
                        .findDrawingByStationId(stationId).width,
                    dx: 0,
                    dy: 0,
                    g: index,
                    cl: index
                })
            );
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map(
            canvas.textRunEditor.glyphNameBuffer.map((visibleGlyphName) => [
                visibleGlyphName,
                font
                    .findGlyph(visibleGlyphName)
                    .findDrawingByStationId(stationId).width
            ])
        );
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn(
            () => true
        );
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'right',
            editable: true
        };
        canvas.outlineEditor.isDraggingSidebearing = true;
        window.changeBridge = null;

        canvas.outlineEditor._updateDraggedSidebearing(17);

        expect(
            canvas.textRunEditor.refreshGlyphAdvanceDeltasLive
        ).toHaveBeenCalledWith(expect.any(Object), { render: false });
    });

    test('sidebearing drag resolves visible dependent advances through matching layer ids', () => {
        const dependentDrawing = {
            width: 777
        };
        const sourceDrawing = {
            width: 520,
            master: { master: 'master-1' },
            toJSON: jest.fn(() => ({
                width: 520,
                height: 0,
                vertWidth: 0,
                shapes: [],
                anchors: [],
                guides: []
            })),
            invalidateShapeCache: jest.fn(),
            syncFromEditorDrawingData: jest.fn((data) => {
                if (typeof data?.width === 'number') {
                    sourceDrawing.width = data.width;
                }
            }),
            getMatchingDrawingOnGlyph: jest.fn((glyphName) =>
                glyphName === 'dependent' ? dependentDrawing : undefined
            )
        };
        const sourceGlyph = {
            name: 'active',
            findDrawingById: jest.fn((drawingId) =>
                drawingId === 'active-brace-layer' ? sourceDrawing : undefined
            )
        };
        const dependentGlyph = {
            name: 'dependent',
            findDrawingById: jest.fn(() => undefined),
            findDrawingByStationId: jest.fn(() => undefined)
        };
        const fontModel = {
            glyphs: [sourceGlyph, dependentGlyph],
            findGlyph: jest.fn((glyphName) => {
                if (glyphName === 'active') {
                    return sourceGlyph;
                }
                if (glyphName === 'dependent') {
                    return dependentGlyph;
                }
                return undefined;
            }),
            recomputeMetricsKeys: jest.fn(() => new Set(['dependent']))
        };

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel });

        canvas.outlineEditor.drawingData = {
            width: 520,
            height: 0,
            vertWidth: 0,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.selectedDrawingId = 'active-brace-layer';
        canvas.outlineEditor.isEditingBackgroundDrawing = jest.fn(() => false);
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'active' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'active');
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['active', 500],
            ['dependent', 600]
        ]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn(
            () => true
        );
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.glyphNameBuffer = ['active', 'dependent'];
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0, cl: 0 },
            { ax: 600, dx: 0, dy: 0, g: 1, cl: 1 }
        ];
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'right',
            editable: true
        };
        canvas.outlineEditor.isDraggingSidebearing = true;
        window.changeBridge = null;

        const computeClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [
                    { glyphName: 'active', layerId: 'active-brace-layer' },
                    { glyphName: 'dependent', layerId: 'dependent-layer' }
                ],
                recomposeTargets: [
                    { glyphName: 'dependent', layerId: 'dependent-layer' }
                ],
                invalidateTargets: [],
                dependentTargets: [
                    { glyphName: 'dependent', layerId: 'dependent-layer' }
                ],
                affectedGlyphNames: new Set(['active', 'dependent']),
                recomposeGlyphNames: new Set(['dependent']),
                invalidateGlyphNames: new Set()
            });

        try {
            canvas.outlineEditor._updateDraggedSidebearing(20);

            expect(
                sourceDrawing.getMatchingDrawingOnGlyph
            ).toHaveBeenCalledWith('dependent');
            expect(
                canvas.textRunEditor.refreshGlyphAdvanceDeltasLive
            ).toHaveBeenCalledWith(
                {
                    active: 20
                },
                { render: false }
            );
        } finally {
            computeClosureSpy.mockRestore();
        }
    });

    test('point drags schedule keyed sidebearing recompute before mouseup', () => {
        const applyMetricsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockReturnValue(null);
        const scheduledFlushes = [];
        const setTimeoutSpy = jest
            .spyOn(window, 'setTimeout')
            .mockImplementation((callback) => {
                scheduledFlushes.push(callback);
                return 1;
            });
        const clearTimeoutSpy = jest
            .spyOn(window, 'clearTimeout')
            .mockImplementation(() => {});

        try {
            canvas.outlineEditor.isDraggingPoint = true;
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 0 }
            ];

            canvas.onMouseMove({ clientX: 10, clientY: 20 });
            canvas.onMouseMove({ clientX: 25, clientY: 15 });

            expect(applyMetricsSpy).not.toHaveBeenCalled();
            expect(scheduledFlushes).toHaveLength(1);

            scheduledFlushes[0]();

            expect(applyMetricsSpy).toHaveBeenCalled();
        } finally {
            applyMetricsSpy.mockRestore();
            setTimeoutSpy.mockRestore();
            clearTimeoutSpy.mockRestore();
        }
    });

    test('finalizing a closed command-path edit recomputes keyed sidebearings on sibling layers', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                },
                {
                    id: 'master-2',
                    name: { en: 'Bold' },
                    location: { wght: 1 },
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 500, nodetype: 'Line' },
                                        { x: 100, y: 500, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 520,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-2'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 120, y: 0, nodetype: 'Line' },
                                        { x: 420, y: 0, nodetype: 'Line' },
                                        { x: 420, y: 500, nodetype: 'Line' },
                                        { x: 120, y: 500, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ],
                    format_specific: {
                        metric_left: '=50'
                    }
                }
            ],
            names: {
                family_name: { en: 'Command Path Metrics Test' }
            },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const updateDirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();

        const getDrawingBoundingBoxCenterScreen = () => {
            const bbox = Drawing.calculateBoundingBox(
                canvas.outlineEditor.drawingData,
                true
            );
            if (!bbox) {
                return null;
            }

            const glyphPosition = canvas.textRunEditor._getGlyphPosition(
                canvas.textRunEditor.selectedGlyphIndex
            );
            const localCenterX = bbox.minX + bbox.width / 2;
            const localCenterY = bbox.minY + bbox.height / 2;

            return canvas.viewportManager.fontToScreenCoordinates(
                glyphPosition.xPosition + glyphPosition.xOffset + localCenterX,
                glyphPosition.yOffset + localCenterY
            );
        };

        try {
            currentFontSpy.mockRestore();
            currentFontSpy = jest
                .spyOn(fontManager, 'currentFont', 'get')
                .mockReturnValue(currentFont);

            const glyph = font.findGlyph('A');
            const activeDrawing = glyph.findDrawingById('layer-1');
            const siblingDrawing = glyph.findDrawingById('layer-2');
            const addedPath = activeDrawing.addPath(false);
            addedPath._appendLine({ x: 70, y: 0 });
            addedPath._appendLine({ x: 90, y: 0 });
            addedPath._appendLine({ x: 90, y: 120 });
            addedPath._closeOpenPath();

            canvas.outlineEditor.selectedDrawingId = 'layer-1';
            canvas.outlineEditor.glyphStack = 'A@layer-1';
            canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'A' }
            ]);
            canvas.getCurrentGlyphName = jest.fn(() => 'A');
            canvas.viewportManager.scale = 2;
            canvas.viewportManager.panX = 100;
            canvas.textRunEditor.selectedGlyphIndex = 0;
            canvas.textRunEditor.shapedGlyphs = [
                { ax: 400, dx: 0, dy: 0, g: 0, cl: 0 }
            ];
            canvas.textRunEditor.glyphNameBuffer = ['A'];
            canvas.textRunEditor.refreshGlyphAdvancesLive = jest.fn(
                (glyphAdvances) => {
                    const width = glyphAdvances.A;
                    if (typeof width === 'number') {
                        canvas.textRunEditor.shapedGlyphs[0].ax = width;
                    }
                    return true;
                }
            );
            canvas.outlineEditor.drawingData = {
                ...glyph.findDrawingById('layer-1').toJSON(),
                isInterpolated: false
            };
            const beforePanX = canvas.viewportManager.panX;
            canvas.outlineEditor.pendingCommandPathEdit = {
                didDraw: true,
                didConvertLine: false
            };
            window.changeBridge = null;

            canvas.outlineEditor.finalizePendingCommandPathEdit();

            expect(activeDrawing.lsb).toBe(50);
            expect(siblingDrawing.lsb).toBe(50);
            expect(canvas.outlineEditor.drawingData.width).toBe(
                activeDrawing.width
            );
            expect(canvas.viewportManager.panX).toBe(beforePanX + 40);
        } finally {
            updateDirtyIndicatorSpy.mockRestore();
        }
    });

    test('deleting a full contour recomputes keyed widths and downstream dependents in one history item', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 80, nodetype: 'Line' },
                                        { x: 50, y: 80, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    nodes: [
                                        { x: 300, y: 0, nodetype: 'Line' },
                                        { x: 340, y: 0, nodetype: 'Line' },
                                        { x: 340, y: 80, nodetype: 'Line' },
                                        { x: 300, y: 80, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ],
                    format_specific: {
                        metric_right: '=60'
                    }
                },
                {
                    name: 'B',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-2',
                            width: 150,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 0, nodetype: 'Line' },
                                        { x: 80, y: 0, nodetype: 'Line' },
                                        { x: 80, y: 80, nodetype: 'Line' },
                                        { x: 20, y: 80, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ],
                    format_specific: {
                        metric_right: '=A'
                    }
                }
            ],
            names: {
                family_name: { en: 'Delete Path Metrics Test' }
            },
            note: '',
            date: '2026-04-01',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const updateDirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const refreshMetricsSpy = jest.spyOn(
            canvas.outlineEditor,
            'refreshKeyedMetricsAfterStructuralEdit'
        );
        const previousChangeBridge = window.changeBridge;
        window.changeBridge = {
            beginTransaction: jest.fn(),
            recordChange: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            syncGlyphsFromJson: jest.fn(),
            endTransaction: jest.fn(),
            runWithoutRecording: (fn) => fn()
        };
        window.currentFontModel = font;

        const currentDrawing = font.findGlyph('A').findDrawingById('layer-1');
        const dependentDrawing = font.findGlyph('B').findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.viewportManager.panX = 100;
        canvas.outlineEditor.drawingData = {
            ...JSON.parse(JSON.stringify(currentDrawing.toJSON())),
            isInterpolated: false
        };
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 400, dx: 0, dy: 0, g: 0 },
            { ax: 150, dx: 0, dy: 0, g: 1 }
        ];
        canvas.textRunEditor.intrinsicGlyphAdvances = new Map([
            ['A', 400],
            ['B', 150]
        ]);
        canvas.textRunEditor.refreshGlyphAdvanceDeltasLive = jest.fn(
            () => true
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 1, nodeIndex: 0 },
            { contourIndex: 1, nodeIndex: 1 },
            { contourIndex: 1, nodeIndex: 2 },
            { contourIndex: 1, nodeIndex: 3 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(currentDrawing.shapes).toHaveLength(1);
            expect(currentDrawing.width).toBe(160);
            expect(dependentDrawing.width).toBe(140);
            expect(refreshMetricsSpy).toHaveBeenCalledWith(
                expect.any(Set),
                expect.objectContaining({
                    x: expect.any(Number),
                    y: expect.any(Number)
                })
            );
            expect(canvas.viewportManager.panX).toBe(100);
            // Structural commits queue a full reshape; do not live-patch
            // advances here (that stripped pair kerning until reshape).
            expect(
                canvas.textRunEditor.refreshGlyphAdvanceDeltasLive
            ).not.toHaveBeenCalled();
            expect(window.changeBridge.beginTransaction).toHaveBeenCalledTimes(
                1
            );
            expect(
                window.changeBridge.syncGlyphsFromJson
            ).not.toHaveBeenCalled();
            expect(window.changeBridge.syncGlyphFromJson).toHaveBeenCalledTimes(
                1
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalledTimes(1);
        } finally {
            window.changeBridge = previousChangeBridge;
            refreshMetricsSpy.mockRestore();
            updateDirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('pressing ArrowRight on the left sidebearing handle decreases the sidebearing', () => {
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'left',
            editable: true
        };
        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 100;

        const event = {
            key: 'ArrowRight',
            shiftKey: false,
            metaKey: false,
            ctrlKey: false,
            preventDefault: jest.fn()
        };

        canvas.outlineEditor.onKeyDown(event);

        expect(event.preventDefault).toHaveBeenCalled();
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(99);
        expect(canvas.outlineEditor.drawingData.width).toBe(499);
        expect(canvas.viewportManager.panX).toBe(102);
    });

    test('Cmd+A selects all points, anchors, and components in the active layer', () => {
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 400, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                },
                {
                    reference: 'acutecomb',
                    transform: [1, 0, 0, 1, 0, 0]
                }
            ],
            anchors: [{ name: 'top', x: 250, y: 700 }],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };
        canvas.outlineEditor.selectedSidebearingHandle = {
            side: 'left',
            editable: true
        };

        const event = {
            key: 'a',
            shiftKey: false,
            altKey: false,
            metaKey: true,
            ctrlKey: false,
            code: 'KeyA',
            preventDefault: jest.fn()
        };

        canvas.outlineEditor.onKeyDown(event);

        expect(event.preventDefault).toHaveBeenCalled();
        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
        expect(canvas.outlineEditor.selectedGuideHandle).toBe(null);
        expect(canvas.outlineEditor.selectedSidebearingHandle).toBe(null);
    });

    test('setSidebearingValue shifts component-backed layers through transform translation', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'base-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 700, nodetype: 'Line' },
                                        { x: 0, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'Aacute',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'A',
                                    transform: [1, 0, 0, 1, 100, 0]
                                }
                            ],
                            anchors: [{ x: 120, y: 50 }],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Sidebearing Component Test' }
            },
            note: '',
            date: '2026-03-23',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });

        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 100;
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    reference: 'A',
                    transform: [1, 0, 0, 1, 100, 0]
                }
            ],
            anchors: [{ x: 120, y: 50 }],
            guides: [],
            isInterpolated: false
        };

        expect(canvas.outlineEditor.setSidebearingValue('left', 80)).toBe(true);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].transform.translation[0]
        ).toBe(80);
        expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(100);
        expect(canvas.outlineEditor.drawingData.width).toBe(480);
        expect(canvas.viewportManager.panX).toBe(140);
    });
});

// ==================== Selection Tests ====================

describe('GlyphCanvas selection handling', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = {
            shapes: [
                { Component: { transform: [1, 0, 0, 1, 100, 100] } },
                {
                    nodes: [
                        [200, 200, 'l'],
                        [300, 300, 'l']
                    ]
                }
            ],
            anchors: [
                { x: 300, y: 300 },
                { x: 400, y: 400 }
            ]
        };
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should allow selecting a single point', () => {
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 1, nodeIndex: 0 }
        ];
        expect(canvas.outlineEditor.selectedPoints.length).toBe(1);
        expect(canvas.outlineEditor.selectedPoints[0]).toEqual({
            contourIndex: 1,
            nodeIndex: 0
        });
    });

    test('should allow selecting multiple points', () => {
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 1, nodeIndex: 0 },
            { contourIndex: 1, nodeIndex: 1 }
        ];
        expect(canvas.outlineEditor.selectedPoints.length).toBe(2);
    });

    test('should allow selecting a single anchor', () => {
        canvas.outlineEditor.selectedAnchors = [0];
        expect(canvas.outlineEditor.selectedAnchors.length).toBe(1);
        expect(canvas.outlineEditor.selectedAnchors[0]).toBe(0);
    });

    test('should allow selecting multiple anchors', () => {
        canvas.outlineEditor.selectedAnchors = [0, 1];
        expect(canvas.outlineEditor.selectedAnchors.length).toBe(2);
    });

    test('should allow selecting a single component', () => {
        canvas.outlineEditor.selectedComponents = [0];
        expect(canvas.outlineEditor.selectedComponents.length).toBe(1);
        expect(canvas.outlineEditor.selectedComponents[0]).toBe(0);
    });
});

// ==================== Point Movement Tests ====================

describe('GlyphCanvas point movement', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 100, type: 'l' },
                        { x: 200, y: 200, type: 'l' }
                    ]
                }
            ],
            anchors: []
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        // Mock saveDrawingData to prevent errors
        canvas.outlineEditor.saveDrawingData = jest.fn();
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should move selected points by delta', () => {
        canvas.outlineEditor.moveSelectedPoints(10, 20);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(110);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].y).toBe(120);
    });

    test('should move multiple selected points', () => {
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.moveSelectedPoints(10, 20);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(110);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].y).toBe(120);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[1].x).toBe(210);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[1].y).toBe(220);
    });

    test('should not move points when none are selected', () => {
        canvas.outlineEditor.selectedPoints = [];
        canvas.outlineEditor.moveSelectedPoints(10, 20);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(100);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].y).toBe(100);
    });

    test('keyboard point nudges update geometry without immediately syncing', () => {
        const syncCurrentGlyphToYDocSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});

        try {
            const affectedGlyphNames = canvas.outlineEditor.moveSelectedPoints(
                10,
                20
            );

            expect(canvas.outlineEditor.saveDrawingData).not.toHaveBeenCalled();
            expect(syncCurrentGlyphToYDocSpy).not.toHaveBeenCalled();
            expect(Array.from(affectedGlyphNames || [])).toEqual([]);
        } finally {
            syncCurrentGlyphToYDocSpy.mockRestore();
        }
    });

    test('preserves layer metadata while recomputing constant metrics keys', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    format_specific: {
                        metric_right: '=20'
                    },
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        {
                                            x: 100,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            x: 400,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            x: 400,
                                            y: 700,
                                            nodetype: 'Line'
                                        },
                                        {
                                            x: 100,
                                            y: 700,
                                            nodetype: 'Line'
                                        }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Movement Test' }
            },
            note: '',
            date: '2026-03-18',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn()
            });

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 400, y: 0, nodetype: 'Line' },
                        { x: 400, y: 700, nodetype: 'Line' },
                        { x: 100, y: 700, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];

        try {
            canvas.outlineEditor.moveSelectedPoints(10, 0);

            const glyph = font.findGlyph('A');
            expect(canvas.outlineEditor.drawingData.width).toBe(430);
            expect(glyph.drawings.map((drawing) => drawing.id)).toEqual([
                'layer-1'
            ]);
            expect(glyph.findDrawingById('layer-1').station).toEqual({
                type: 'DefaultForMaster',
                master: 'master-1'
            });
        } finally {
            currentFontSpy.mockRestore();
        }
    });
});

describe('GlyphCanvas measurement overlay', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
        window.currentFontModel = null;
    });

    test('uses live edited layer data for measurement intersections', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Measure Test' }
            },
            note: '',
            date: '2026-03-18',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn()
            });
        const originalDirtyIndicator = fontManager.dirtyIndicator;
        fontManager.dirtyIndicator = document.createElement('div');
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        window.currentFontModel = font;

        canvas.outlineEditor.active = true;
        canvas.measurementKeyPressed = true;
        canvas.measurementTool.visible = true;
        canvas.measurementTool.isDragging = false;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 0,
            glyphY: 0
        }));
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 530,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 430, y: 0, nodetype: 'Line' },
                        { x: 430, y: 700, nodetype: 'Line' },
                        { x: 100, y: 700, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };

        const intersectionSpy = jest
            .spyOn(Drawing, 'intersectPathsWithLine')
            .mockImplementation((paths) => {
                expect(paths[0].nodes[1].x).toBe(430);
                return [];
            });

        try {
            canvas.renderer.drawMeasurementIntersections();
            expect(intersectionSpy).toHaveBeenCalled();
        } finally {
            intersectionSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('editing metrics underlay uses live selected layer width for horizontal extents', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 640,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];

        const extents = canvas.renderer.getTextRunHorizontalExtents();

        expect(extents).toEqual({ minX: 0, maxX: 640 });
    });
});

describe('GlyphCanvas snap debug candidates', () => {
    let canvas;
    let font;
    let currentFontSpy;
    let originalFontCompilation;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        localStorage.setItem('editorNodeSnapping', 'true');
        canvas = new GlyphCanvas('test-container');
        font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'leftGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'left-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 10, nodetype: 'Line' },
                                        { x: 80, y: 10, nodetype: 'Line' },
                                        { x: 80, y: 70, nodetype: 'Line' },
                                        { x: 20, y: 70, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'activeGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'active-layer',
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 200, nodetype: 'Line' },
                                        { x: 100, y: 200, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'rightGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'right-associated-layer',
                            width: 320,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 70, nodetype: 'Line' },
                                        { x: 90, y: 70, nodetype: 'Line' },
                                        { x: 90, y: 160, nodetype: 'Line' },
                                        { x: 40, y: 160, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'right-layer',
                            width: 320,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 30, nodetype: 'Line' },
                                        { x: 90, y: 30, nodetype: 'Line' },
                                        { x: 90, y: 120, nodetype: 'Line' },
                                        { x: 40, y: 120, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Snap Test' }
            },
            note: '',
            date: '2026-03-27',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        window.currentFontModel = font;
        originalFontCompilation = window.fontCompilation;
    });

    afterEach(() => {
        canvas.destroy();
        currentFontSpy.mockRestore();
        window.currentFontModel = null;
        window.fontCompilation = originalFontCompilation;
        localStorage.removeItem('editorNodeSnapping');
    });

    function setupTextRun(options = {}) {
        canvas.outlineEditor.drawingData = options.layerData || {
            id: 'active-layer',
            width: 400,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 260, y: 0, nodetype: 'Line' },
                        { x: 260, y: 200, nodetype: 'Line' },
                        { x: 100, y: 200, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: []
        };
        canvas.outlineEditor.selectedDrawingId =
            options.selectedDrawingId || 'active-layer';
        canvas.outlineEditor.glyphStack =
            options.glyphStack ||
            `activeGlyph@${canvas.outlineEditor.selectedDrawingId}`;
        canvas.textRunEditor.selectedStationId = 'master-1';
        canvas.textRunEditor.glyphNameBuffer = [
            'leftGlyph',
            'activeGlyph',
            'rightGlyph'
        ];
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 300, dx: 0, dy: 0, g: 11 },
            { ax: 400, dx: 0, dy: 0, g: 12 },
            { ax: 320, dx: 0, dy: 0, g: 13 }
        ];
        canvas.textRunEditor.selectedGlyphIndex = 1;
        canvas.axesManager.variationSettings = options.variationSettings || {};
    }

    function simulateDragStart(contourIndex, nodeIndex) {
        canvas.outlineEditor.selectedPoints = [{ contourIndex, nodeIndex }];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        // Trigger snap cache build (mimics _handleDrag first-frame init)
        canvas.outlineEditor._snapDragStartMouseX = 100;
        canvas.outlineEditor._snapDragStartMouseY = 0;
        canvas.outlineEditor._snapDragStartNodePos = { x: 100, y: 0 };
        canvas.outlineEditor._beginAdjacentSnapInterpolationSession();
        canvas.outlineEditor._rebuildSnapCandidateCache();
    }

    test('collectDebugSnapCandidates returns empty when not dragging', () => {
        setupTextRun();
        canvas.outlineEditor.selectedPoints = [];
        const candidates = canvas.outlineEditor.collectDebugSnapCandidates();
        expect(candidates).toEqual([]);
    });

    test('collectDebugSnapCandidates prefers the exact default master layer over associated same-master layers', () => {
        setupTextRun();
        simulateDragStart(0, 0);

        const candidates = canvas.outlineEditor.collectDebugSnapCandidates();

        // Debug candidates should NOT include active-glyph source nodes
        // (they duplicate the visible node handles)
        expect(candidates.filter((c) => c.source === 'active').length).toBe(0);

        // Should include origin (drag-start position)
        expect(candidates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ source: 'origin', x: 100, y: 0 })
            ])
        );

        // Should include left and right neighbor nodes
        expect(candidates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    source: 'left',
                    x: -280,
                    y: 10
                }),
                expect.objectContaining({
                    source: 'right',
                    x: 440,
                    y: 30
                })
            ])
        );
    });

    test('collectDebugSnapCandidates loads neighboring intermediate outlines from Rust when no exact layer exists', async () => {
        font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { en: 'Weight' },
                    tag: 'wght',
                    min: 0,
                    default: 0,
                    max: 1000
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Light' },
                    location: { wght: 0 },
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                },
                {
                    id: 'master-2',
                    name: { en: 'Bold' },
                    location: { wght: 1000 },
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'leftGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'left-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 10, nodetype: 'Line' },
                                        { x: 80, y: 10, nodetype: 'Line' },
                                        { x: 80, y: 70, nodetype: 'Line' },
                                        { x: 20, y: 70, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'activeGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'active-default-layer',
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 200, nodetype: 'Line' },
                                        { x: 100, y: 200, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'active-brace-layer',
                            width: 400,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 500 },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 200, nodetype: 'Line' },
                                        { x: 100, y: 200, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'rightGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'right-light-layer',
                            width: 320,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 10, nodetype: 'Line' },
                                        { x: 90, y: 10, nodetype: 'Line' },
                                        { x: 90, y: 120, nodetype: 'Line' },
                                        { x: 40, y: 120, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'right-bold-layer',
                            width: 320,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-2'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 110, nodetype: 'Line' },
                                        { x: 90, y: 110, nodetype: 'Line' },
                                        { x: 90, y: 220, nodetype: 'Line' },
                                        { x: 40, y: 220, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Intermediate Snap Test' }
            },
            note: '',
            date: '2026-04-08',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        currentFontSpy.mockReturnValue({ fontModel: font });
        window.currentFontModel = font;

        const sendMessage = jest.fn().mockResolvedValue({
            outlinesJson: JSON.stringify([
                {
                    name: 'rightGlyph',
                    width: 320,
                    shapes: [
                        {
                            nodes: [
                                { x: 40, y: 60, nodetype: 'Line' },
                                { x: 90, y: 60, nodetype: 'Line' },
                                { x: 90, y: 170, nodetype: 'Line' },
                                { x: 40, y: 170, nodetype: 'Line' }
                            ],
                            closed: true
                        }
                    ]
                }
            ])
        });
        window.fontCompilation = { sendMessage };

        setupTextRun({
            layerData: {
                id: 'active-brace-layer',
                width: 400,
                master: {
                    type: 'AssociatedWithMaster',
                    master: 'master-1'
                },
                location: { wght: 500 },
                shapes: [
                    {
                        nodes: [
                            { x: 100, y: 0, nodetype: 'Line' },
                            { x: 260, y: 0, nodetype: 'Line' },
                            { x: 260, y: 200, nodetype: 'Line' },
                            { x: 100, y: 200, nodetype: 'Line' }
                        ],
                        closed: true
                    }
                ],
                anchors: [],
                guides: []
            },
            selectedDrawingId: 'active-brace-layer',
            glyphStack: 'activeGlyph@active-brace-layer',
            variationSettings: { wght: 500 }
        });

        simulateDragStart(0, 0);

        let candidates = canvas.outlineEditor.collectDebugSnapCandidates();
        expect(
            candidates.some((candidate) => candidate.source === 'right')
        ).toBe(false);

        await Promise.all(
            sendMessage.mock.results.map((result) => result.value)
        );
        await Promise.resolve();
        await Promise.resolve();

        candidates = canvas.outlineEditor.collectDebugSnapCandidates();

        expect(sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'getGlyphOutlines',
                glyphNames: ['rightGlyph'],
                location: { wght: 500 },
                flattenComponents: true
            })
        );
        expect(candidates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    source: 'right',
                    x: 440,
                    y: 60
                })
            ])
        );
    });

    test('snap cache excludes dragged nodes from activeOnlyDragCandidates', () => {
        setupTextRun();
        simulateDragStart(0, 0);

        const cache = canvas.outlineEditor._snapCandidateCache;
        expect(cache).not.toBeNull();

        // activeOnlyDragCandidates should NOT contain the dragged node (100, 0)
        // but should contain origin (100, 0) with source 'origin'
        const activeOnly = cache.activeOnlyDragCandidates;
        const draggedAsActive = activeOnly.filter(
            (c) => c.source === 'active' && c.x === 100 && c.y === 0
        );
        expect(draggedAsActive.length).toBe(0);

        // Origin candidate is always present
        expect(activeOnly[0]).toEqual(
            expect.objectContaining({ source: 'origin', x: 100, y: 0 })
        );
    });

    test('snap cache includes on-curve nodes from paired background components', () => {
        setupTextRun();
        canvas.outlineEditor.setPairedDrawingVisible(true);
        jest.spyOn(
            canvas.outlineEditor,
            'getPairedDrawingModel'
        ).mockReturnValue({
            shapes: [
                {
                    isComponent: () => true,
                    isPath: () => false,
                    asComponent: () => ({
                        getTransformedPaths: () => [
                            {
                                nodes: [
                                    { x: 40, y: 25, nodetype: 'Line' },
                                    { x: 90, y: 25, nodetype: 'OffCurve' },
                                    { x: 140, y: 25, nodetype: 'Line' }
                                ],
                                closed: false
                            }
                        ]
                    })
                }
            ]
        });

        simulateDragStart(0, 0);

        const cache = canvas.outlineEditor._snapCandidateCache;
        expect(cache.allDragCandidates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    source: 'paired',
                    x: 40,
                    y: 25
                }),
                expect.objectContaining({
                    source: 'paired',
                    x: 140,
                    y: 25
                })
            ])
        );
        expect(
            cache.allDragCandidates.some(
                (candidate) =>
                    candidate.source === 'paired' && candidate.x === 90
            )
        ).toBe(false);
    });

    test('snap cache pre-computes snapDistFontUnits and metricsYValues', () => {
        setupTextRun();
        simulateDragStart(0, 0);

        const cache = canvas.outlineEditor._snapCandidateCache;
        expect(typeof cache.snapDistFontUnits).toBe('number');
        expect(cache.snapDistFontUnits).toBeGreaterThan(0);
        expect(Array.isArray(cache.metricsYValues)).toBe(true);
    });
});

describe('GlyphCanvas deleteSelectedNodes', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML =
            '<div id="test-container"></div><div id="file-dirty-indicator"></div>';
        fontManager.dirtyIndicator = document.getElementById(
            'file-dirty-indicator'
        );
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
        window.currentFontModel = null;
    });

    test('propagates point deletion to linked sibling layers via _getLinkedDrawings', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 50, y: 0, nodetype: 'OffCurve' },
                                        {
                                            x: 100,
                                            y: 50,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 100,
                                            y: 100,
                                            nodetype: 'Curve'
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Move' },
                                        { x: 60, y: 10, nodetype: 'OffCurve' },
                                        {
                                            x: 110,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 110,
                                            y: 110,
                                            nodetype: 'Curve'
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Delete Test' }
            },
            note: '',
            date: '2026-03-24',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Move', 'Line']);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Move', 'Line']);
        } finally {
            dirtyIndicatorSpy.mockRestore();
            linkedDrawingsSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('keeps three linked layers compatible when deleting multiple selected points at once', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        {
                                            x: 40,
                                            y: 0,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 90,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 120,
                                            y: 100,
                                            nodetype: 'Curve',
                                            smooth: true
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Move' },
                                        {
                                            x: 50,
                                            y: 10,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 100,
                                            y: 70,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 130,
                                            y: 110,
                                            nodetype: 'Curve',
                                            smooth: true
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-3',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: -10, nodetype: 'Move' },
                                        {
                                            x: 60,
                                            y: -10,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 110,
                                            y: 50,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 140,
                                            y: 90,
                                            nodetype: 'Curve',
                                            smooth: true
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Delete Test' }
            },
            note: '',
            date: '2026-03-24',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const siblingDrawingA = glyph.findDrawingById('layer-2');
        const siblingDrawingB = glyph.findDrawingById('layer-3');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            for (const drawing of [
                currentDrawing,
                siblingDrawingA,
                siblingDrawingB
            ]) {
                expect(
                    drawing.paths[0].nodes.map((node) => node.nodetype)
                ).toEqual(['Move', 'Line']);
                expect(drawing.paths[0].nodes[0].smooth).toBe(false);
                expect(drawing.paths[0].nodes[1].smooth).toBe(false);
            }

            expect(currentDrawing.fingerprint).toBe(
                siblingDrawingA.fingerprint
            );
            expect(currentDrawing.fingerprint).toBe(
                siblingDrawingB.fingerprint
            );
        } finally {
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('removes an entire selected contour across linked layers in one transaction even when a component precedes it', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'acute',
                                    transform: [1, 0, 0, 1, 20, 30]
                                },
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 50, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [
                                {
                                    name: 'top',
                                    x: 25,
                                    y: 90,
                                    format_specific: {
                                        'com.example.anchor': 'preserve-me'
                                    }
                                }
                            ],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'acute',
                                    transform: [1, 0, 0, 1, 20, 30]
                                },
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Move' },
                                        { x: 60, y: 10, nodetype: 'Line' },
                                        { x: 60, y: 60, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [{ name: 'top', x: 35, y: 100 }],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Delete Contour Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const previousChangeBridge = window.changeBridge;
        window.changeBridge = {
            beginTransaction: jest.fn(),
            recordChange: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            endTransaction: jest.fn()
        };
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            ...JSON.parse(JSON.stringify(currentDrawing.toJSON())),
            anchors: [
                {
                    name: 'top',
                    x: 25,
                    y: 90,
                    format_specific: { 'com.example.anchor': 'preserve-me' }
                }
            ]
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 1, nodeIndex: 0 },
            { contourIndex: 1, nodeIndex: 1 },
            { contourIndex: 1, nodeIndex: 2 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(currentDrawing.shapes).toHaveLength(1);
            expect(currentDrawing.shapes[0].isComponent()).toBe(true);
            expect(currentDrawing.toJSON().anchors).toEqual([
                {
                    name: 'top',
                    x: 25,
                    y: 90,
                    format_specific: { 'com.example.anchor': 'preserve-me' }
                }
            ]);
            expect(linkedDrawing.shapes).toHaveLength(1);
            expect(linkedDrawing.shapes[0].isComponent()).toBe(true);
            expect(canvas.outlineEditor.drawingData.shapes).toHaveLength(1);
            expect(canvas.outlineEditor.drawingData.shapes[0].reference).toBe(
                'acute'
            );
            expect(canvas.outlineEditor.drawingData.anchors).toEqual([
                {
                    name: 'top',
                    x: 25,
                    y: 90,
                    format_specific: { 'com.example.anchor': 'preserve-me' }
                }
            ]);
            expect(window.changeBridge.beginTransaction).toHaveBeenCalledTimes(
                1
            );
            expect(window.changeBridge.syncGlyphFromJson).toHaveBeenCalledTimes(
                1
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalledTimes(1);
        } finally {
            window.changeBridge = previousChangeBridge;
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('keeps surviving components and anchors in layerData when deleting a preceding full contour', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 50, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                },
                                {
                                    reference: 'acute',
                                    transform: [1, 0, 0, 1, 20, 30],
                                    layerData: {
                                        width: 120,
                                        shapes: [
                                            {
                                                nodes: [
                                                    {
                                                        x: 1,
                                                        y: 2,
                                                        nodetype: 'Move'
                                                    },
                                                    {
                                                        x: 3,
                                                        y: 4,
                                                        nodetype: 'Line'
                                                    }
                                                ],
                                                closed: false
                                            }
                                        ],
                                        anchors: [],
                                        guides: []
                                    }
                                }
                            ],
                            anchors: [
                                {
                                    name: 'top',
                                    x: 25,
                                    y: 90,
                                    format_specific: {
                                        'com.example.anchor': 'preserve-me'
                                    }
                                }
                            ],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Delete Leading Contour Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const previousChangeBridge = window.changeBridge;
        window.changeBridge = {
            beginTransaction: jest.fn(),
            recordChange: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            endTransaction: jest.fn()
        };
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(canvas.outlineEditor.drawingData.shapes).toHaveLength(1);
            expect(canvas.outlineEditor.drawingData.shapes[0].reference).toBe(
                'acute'
            );
            expect(
                canvas.outlineEditor.drawingData.shapes[0].layerData
                    ?.shapes?.[0]?.nodes?.[0]?.x
            ).toBe(1);
            expect(canvas.outlineEditor.drawingData.anchors).toEqual([
                {
                    name: 'top',
                    x: 25,
                    y: 90,
                    format_specific: { 'com.example.anchor': 'preserve-me' }
                }
            ]);
        } finally {
            window.changeBridge = previousChangeBridge;
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('deletes selected points, anchors, and guides together across linked layers using anchor/guide names', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 50, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [
                                { name: 'keep', x: 5, y: 5 },
                                { name: 'top', x: 25, y: 90 }
                            ],
                            guides: [
                                {
                                    name: 'delete-me',
                                    pos: { x: 0, y: 600 },
                                    angle: 0
                                }
                            ]
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Move' },
                                        { x: 60, y: 10, nodetype: 'Line' },
                                        { x: 60, y: 60, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [
                                { name: 'top', x: 30, y: 95 },
                                { name: 'keep', x: 10, y: 10 }
                            ],
                            guides: [
                                {
                                    name: 'keep-guide',
                                    pos: { x: 0, y: 580 },
                                    angle: 0
                                }
                            ]
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Delete Mixed Selection Test' }
            },
            note: '',
            date: '2026-03-26',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const previousChangeBridge = window.changeBridge;
        window.changeBridge = {
            beginTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            endTransaction: jest.fn()
        };
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [1];
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            for (const drawing of [currentDrawing, linkedDrawing]) {
                expect(drawing.shapes).toHaveLength(0);
            }

            expect(currentDrawing.toJSON().anchors).toEqual([
                { name: 'keep', x: 5, y: 5 }
            ]);
            expect(linkedDrawing.toJSON().anchors).toEqual([
                { name: 'keep', x: 10, y: 10 }
            ]);

            expect(currentDrawing.toJSON().guides || []).toEqual([]);
            expect(linkedDrawing.toJSON().guides || []).toEqual([
                {
                    name: 'keep-guide',
                    pos: { x: 0, y: 580 },
                    angle: 0
                }
            ]);

            expect(window.changeBridge.beginTransaction).toHaveBeenCalledTimes(
                1
            );
            expect(window.changeBridge.syncGlyphFromJson).toHaveBeenCalledTimes(
                1
            );
            expect(window.changeBridge.endTransaction).toHaveBeenCalledTimes(1);
        } finally {
            window.changeBridge = previousChangeBridge;
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('deletes selected anchors across linked layers without resurrecting them on the active layer', async () => {
        const sharedPath = {
            nodes: [
                { x: 0, y: 0, nodetype: 'Move' },
                { x: 50, y: 0, nodetype: 'Line' },
                { x: 50, y: 50, nodetype: 'Line' }
            ],
            closed: false
        };
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [{ tag: 'wght', min: 400, max: 700, default: 400 }],
            instances: [],
            masters: [
                {
                    id: 'master-regular',
                    name: { en: 'Regular' },
                    location: { wght: 400 },
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                },
                {
                    id: 'master-bold',
                    name: { en: 'Bold' },
                    location: { wght: 700 },
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-regular',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-regular'
                            },
                            shapes: [sharedPath],
                            anchors: [
                                { name: 'keep', x: 5, y: 5 },
                                { name: 'top', x: 25, y: 90 }
                            ]
                        },
                        {
                            id: 'layer-bold',
                            width: 520,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-bold'
                            },
                            shapes: [sharedPath],
                            anchors: [
                                { name: 'keep', x: 8, y: 8 },
                                { name: 'top', x: 30, y: 95 }
                            ]
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Delete Anchor Linked Test' }
            },
            note: '',
            date: '2026-03-26',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                babelfontData: font.toJSON(),
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const previousPatchSyncEngine = window.patchSyncEngine;
        const syncDrawingSnapshotsFromJson = jest.fn();
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncDrawingSnapshotsFromJson,
            syncGlyphFromJson: jest.fn()
        };
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-bold');
        const linkedDrawing = glyph.findDrawingById('layer-regular');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-bold';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedAnchors = [1];
        canvas.outlineEditor.selectedPoints = [];
        canvas.outlineEditor.selectedComponents = [];
        canvas.outlineEditor.selectedGuideHandle = null;

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(currentDrawing.toJSON().anchors).toEqual([
                { name: 'keep', x: 8, y: 8 }
            ]);
            expect(linkedDrawing.toJSON().anchors).toEqual([
                { name: 'keep', x: 5, y: 5 }
            ]);
            expect(canvas.outlineEditor.drawingData.anchors).toEqual([
                { name: 'keep', x: 8, y: 8 }
            ]);
            expect(syncDrawingSnapshotsFromJson).toHaveBeenCalled();
            const snapshotDrawings =
                syncDrawingSnapshotsFromJson.mock.calls[0][0];
            expect(snapshotDrawings).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        glyphName: 'A',
                        layerId: 'layer-bold',
                        drawingJson: expect.objectContaining({
                            anchors: [{ name: 'keep', x: 8, y: 8 }]
                        })
                    }),
                    expect.objectContaining({
                        glyphName: 'A',
                        layerId: 'layer-regular',
                        drawingJson: expect.objectContaining({
                            anchors: [{ name: 'keep', x: 5, y: 5 }]
                        })
                    })
                ])
            );
        } finally {
            window.patchSyncEngine = previousPatchSyncEngine;
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('deletes a full contour when all on-curve nodes are selected, even if off-curve handles are not selected', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 50, y: 0, nodetype: 'OffCurve' },
                                        {
                                            x: 100,
                                            y: 50,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 100,
                                            y: 100,
                                            nodetype: 'Curve'
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Move' },
                                        {
                                            x: 60,
                                            y: 10,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 110,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 110,
                                            y: 110,
                                            nodetype: 'Curve'
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'On-Curve Delete Test' }
            },
            note: '',
            date: '2026-03-26',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        // Select only on-curve nodes (Move + Curve), not off-curve handles.
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 3 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(currentDrawing.shapes).toHaveLength(0);
            expect(linkedDrawing.shapes).toHaveLength(0);
        } finally {
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('prefers exact nested component layer data over stale interpolated payloads', () => {
        canvas.outlineEditor.selectedDrawingId = 'layer-1';

        canvas.outlineEditor.applyExactSelectedDrawingData(
            {
                id: 'layer-1',
                width: 500,
                shapes: [
                    {
                        reference: 'acute',
                        transform: [1, 0, 0, 1, 20, 30],
                        layerData: {
                            id: 'acute-layer',
                            width: 120,
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 20, nodetype: 'Move' },
                                        { x: 30, y: 40, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [
                                {
                                    name: 'top',
                                    x: 70,
                                    y: 80,
                                    format_specific: {
                                        'com.example.anchor': 'preserve-me'
                                    }
                                }
                            ],
                            guides: []
                        }
                    }
                ],
                anchors: [{ name: 'root', x: 5, y: 6 }],
                guides: []
            },
            {
                id: 'layer-1',
                width: 500,
                shapes: [
                    {
                        reference: 'acute',
                        transform: [1, 0, 0, 1, 99, 111],
                        layerData: {
                            id: 'acute-layer',
                            width: 120,
                            shapes: [
                                {
                                    nodes: [
                                        { x: 1, y: 2, nodetype: 'Move' },
                                        { x: 3, y: 4, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [{ name: 'top', x: 1, y: 2 }],
                            guides: []
                        }
                    }
                ],
                anchors: [],
                guides: []
            }
        );

        expect(canvas.outlineEditor.drawingData.shapes[0].transform).toEqual([
            1, 0, 0, 1, 99, 111
        ]);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].layerData.anchors
        ).toEqual([
            {
                name: 'top',
                x: 70,
                y: 80,
                format_specific: { 'com.example.anchor': 'preserve-me' }
            }
        ]);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].layerData.shapes[0].nodes
        ).toEqual([
            { x: 10, y: 20, nodetype: 'Move' },
            { x: 30, y: 40, nodetype: 'Line' }
        ]);
    });

    test('restores a component transform from the model during exact refresh', () => {
        const editor = canvas.outlineEditor;
        editor.active = true;
        editor.selectedDrawingId = 'layer-1';
        editor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [
                {
                    reference: 'acute',
                    transform: [1, 0, 0, 1, 30, 20]
                }
            ],
            anchors: [],
            guides: []
        };
        const getCurrentDrawingIdSpy = jest
            .spyOn(editor, 'getCurrentDrawingId')
            .mockReturnValue('layer-1');
        const getAuthoringRootGlyphNameSpy = jest
            .spyOn(editor, 'getAuthoringRootGlyphName')
            .mockReturnValue('A');
        const getExactDrawingDataForSelectionSpy = jest
            .spyOn(editor, 'getExactDrawingDataForSelection')
            .mockReturnValue({
                id: 'layer-1',
                width: 500,
                shapes: [
                    {
                        reference: 'acute',
                        transform: [1, 0, 0, 1, 10, 20]
                    }
                ],
                anchors: [],
                guides: []
            });

        try {
            expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
            expect(editor.drawingData.shapes[0].transform).toEqual([
                1, 0, 0, 1, 10, 20
            ]);
        } finally {
            getCurrentDrawingIdSpy.mockRestore();
            getAuthoringRootGlyphNameSpy.mockRestore();
            getExactDrawingDataForSelectionSpy.mockRestore();
        }
    });

    test('allows exact model refresh only for unlocated default master layers', () => {
        const editor = canvas.outlineEditor;
        const getCurrentDrawingModelSpy = jest.spyOn(
            editor,
            'getCurrentDrawingModel'
        );

        try {
            getCurrentDrawingModelSpy.mockReturnValue({
                station: { type: 'DefaultForMaster' }
            });
            expect(editor.canRefreshSelectedDrawingFromModelExactly()).toBe(
                true
            );

            getCurrentDrawingModelSpy.mockReturnValue({
                station: { type: 'DefaultForMaster' },
                location: { wght: 700 }
            });
            expect(editor.canRefreshSelectedDrawingFromModelExactly()).toBe(
                false
            );

            getCurrentDrawingModelSpy.mockReturnValue({
                station: { type: 'DefaultForMaster' },
                smart_component_location: { Width: 1 }
            });
            expect(editor.canRefreshSelectedDrawingFromModelExactly()).toBe(
                false
            );

            getCurrentDrawingModelSpy.mockReturnValue({
                is_background: true,
                station: { type: 'DefaultForMaster' }
            });
            expect(editor.canRefreshSelectedDrawingFromModelExactly()).toBe(
                false
            );
        } finally {
            getCurrentDrawingModelSpy.mockRestore();
        }
    });

    test('the cut tool splits a path across linked layers as one glyph history item', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        {
                                            x: 0,
                                            y: 0,
                                            nodetype: 'Curve',
                                            smooth: true
                                        },
                                        { x: 25, y: 80, nodetype: 'OffCurve' },
                                        { x: 75, y: 80, nodetype: 'OffCurve' },
                                        {
                                            x: 100,
                                            y: 0,
                                            nodetype: 'Curve',
                                            smooth: true
                                        },
                                        {
                                            x: 125,
                                            y: -80,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 175,
                                            y: -80,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 200,
                                            y: 0,
                                            nodetype: 'Curve',
                                            smooth: true
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        {
                                            x: 0,
                                            y: 20,
                                            nodetype: 'Curve',
                                            smooth: true
                                        },
                                        {
                                            x: 25,
                                            y: 100,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 75,
                                            y: 100,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 100,
                                            y: 20,
                                            nodetype: 'Curve',
                                            smooth: true
                                        },
                                        {
                                            x: 125,
                                            y: -60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 175,
                                            y: -60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 200,
                                            y: 20,
                                            nodetype: 'Curve',
                                            smooth: true
                                        }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Slide Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');
        const originalActiveNodes = currentDrawing.paths[0].nodes.map(
            (node) => ({
                x: node.x,
                y: node.y,
                nodetype: node.nodetype,
                smooth: Boolean(node.smooth)
            })
        );
        const originalLinkedNodes = linkedDrawing.paths[0].nodes.map(
            (node) => ({
                x: node.x,
                y: node.y,
                nodetype: node.nodetype,
                smooth: Boolean(node.smooth)
            })
        );

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.setActiveEditTool('cut');
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 3
        };
        jest.spyOn(
            canvas.outlineEditor,
            'transformMouseToComponentSpace'
        ).mockReturnValue({ glyphX: 120, glyphY: 10 });

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 30,
                clientY: 40,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            await canvas.outlineEditor.onMouseUp({ clientX: 30, clientY: 40 });

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Split path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalled();
            expect(
                currentDrawing.paths[0].nodes.map((node) => ({
                    x: node.x,
                    y: node.y,
                    nodetype: node.nodetype,
                    smooth: Boolean(node.smooth)
                }))
            ).not.toEqual(originalActiveNodes);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => ({
                    x: node.x,
                    y: node.y,
                    nodetype: node.nodetype,
                    smooth: Boolean(node.smooth)
                }))
            ).not.toEqual(originalLinkedNodes);
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 1, nodeIndex: 0 }
            ]);
        } finally {
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('cmd-click drawing creates and closes a linked path, then commits one history item on close', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Draw Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );

        const transformSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValueOnce({ glyphX: 10, glyphY: 20 })
            .mockReturnValueOnce({ glyphX: 80, glyphY: 20 })
            .mockReturnValueOnce({ glyphX: 80, glyphY: 90 });

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });
            canvas.outlineEditor.hoveredPointIndex = null;
            canvas.outlineEditor.onSingleClick({
                clientX: 20,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });
            canvas.outlineEditor.hoveredPointIndex = null;
            canvas.outlineEditor.onSingleClick({
                clientX: 20,
                clientY: 30,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(bridge.beginTransaction).not.toHaveBeenCalled();
            expect(bridge.syncGlyphFromJson).not.toHaveBeenCalled();

            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 0
            };
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Draw path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(canvas.outlineEditor.pendingCommandPathEdit).toBeNull();

            canvas.outlineEditor.setCommandKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(currentDrawing.paths).toHaveLength(1);
            expect(linkedDrawing.paths).toHaveLength(1);
            expect(currentDrawing.paths[0].closed).toBe(true);
            expect(linkedDrawing.paths[0].closed).toBe(true);
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line']);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line']);
        } finally {
            transformSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('cmd-click drawing a four-corner shape closes on the first point without dropping the last corner', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Rectangle Draw Test' }
            },
            note: '',
            date: '2026-04-01',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );

        let pointerPosition = { glyphX: 10, glyphY: 20 };
        const transformSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementation(() => pointerPosition);

        try {
            pointerPosition = { glyphX: 10, glyphY: 20 };
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });
            canvas.outlineEditor.hoveredPointIndex = null;
            pointerPosition = { glyphX: 80, glyphY: 20 };
            canvas.outlineEditor.onSingleClick({
                clientX: 20,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });
            canvas.outlineEditor.hoveredPointIndex = null;
            pointerPosition = { glyphX: 80, glyphY: 90 };
            canvas.outlineEditor.onSingleClick({
                clientX: 20,
                clientY: 30,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });
            canvas.outlineEditor.hoveredPointIndex = null;
            pointerPosition = { glyphX: 10, glyphY: 90 };
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 30,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(currentDrawing.paths[0].closed).toBe(false);
            expect(currentDrawing.paths[0].nodes).toHaveLength(4);
            expect(
                currentDrawing.paths[0].nodes.map((node) => [node.x, node.y])
            ).toEqual([
                [10, 20],
                [80, 20],
                [80, 90],
                [10, 90]
            ]);
            expect(canvas.outlineEditor.activePathDrawingSession).toEqual(
                expect.objectContaining({
                    shapeIndex: 0,
                    pathIndex: 0,
                    edge: 'end',
                    segmentCount: 3
                })
            );

            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 0
            };
            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Draw path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(canvas.outlineEditor.pendingCommandPathEdit).toBeNull();

            canvas.outlineEditor.setCommandKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(currentDrawing.paths).toHaveLength(1);
            expect(linkedDrawing.paths).toHaveLength(1);
            expect(currentDrawing.paths[0].closed).toBe(true);
            expect(linkedDrawing.paths[0].closed).toBe(true);
            expect(currentDrawing.paths[0].nodes).toHaveLength(4);
            expect(linkedDrawing.paths[0].nodes).toHaveLength(4);
            expect(
                currentDrawing.paths[0].nodes.map((node) => [node.x, node.y])
            ).toEqual([
                [10, 20],
                [80, 20],
                [80, 90],
                [10, 90]
            ]);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => [node.x, node.y])
            ).toEqual([
                [10, 20],
                [80, 20],
                [80, 90],
                [10, 90]
            ]);
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line', 'Line']);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line', 'Line']);
        } finally {
            transformSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('cmd-click extends an open path from its selected first point across linked layers', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 40, nodetype: 'Move' },
                                        { x: 100, y: 40, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 50, y: 50, nodetype: 'Move' },
                                        { x: 110, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Extend Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const structuralDrawingSyncSpy = jest
            .spyOn(fontManager, 'syncDrawingFromModelToStorage')
            .mockReturnValue(true);
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const segmentHitSpy = jest
            .spyOn(canvas.outlineEditor, 'findClosestPathSegmentHit')
            .mockReturnValue(null);
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;
        const originalAutoCompileManager = window.autoCompileManager;
        const originalLastChangeSource = fontManager.lastChangeSource;
        const originalLastEditType = fontManager.lastEditType;

        window.changeBridge = bridge;
        window.currentFontModel = font;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];

        const transformSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 10, glyphY: 40 });

        try {
            window.autoCompileManager.checkAndSchedule.mockClear();

            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(bridge.beginTransaction).not.toHaveBeenCalled();

            canvas.outlineEditor.setCommandKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(
                currentDrawing.paths[0].nodes.map((node) => ({
                    x: node.x,
                    y: node.y,
                    nodetype: node.nodetype
                }))
            ).toEqual([
                { x: 10, y: 40, nodetype: 'Move' },
                { x: 40, y: 40, nodetype: 'Line' },
                { x: 100, y: 40, nodetype: 'Line' }
            ]);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => ({
                    x: node.x,
                    y: node.y,
                    nodetype: node.nodetype
                }))
            ).toEqual([
                { x: 10, y: 40, nodetype: 'Move' },
                { x: 50, y: 50, nodetype: 'Line' },
                { x: 110, y: 50, nodetype: 'Line' }
            ]);
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 0 }
            ]);
        } finally {
            transformSpy.mockRestore();
            segmentHitSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('cmd-click closes an open path from its selected first point across linked layers', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 40, nodetype: 'Move' },
                                        { x: 70, y: 90, nodetype: 'Line' },
                                        { x: 100, y: 40, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 50, y: 50, nodetype: 'Move' },
                                        { x: 80, y: 100, nodetype: 'Line' },
                                        { x: 110, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Close From Start Test' }
            },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const segmentHitSpy = jest
            .spyOn(canvas.outlineEditor, 'findClosestPathSegmentHit')
            .mockReturnValue(null);
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;
        const originalAutoCompileManager = window.autoCompileManager;
        const originalLastChangeSource = fontManager.lastChangeSource;
        const originalLastEditType = fontManager.lastEditType;

        window.changeBridge = bridge;
        window.currentFontModel = font;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 2
        };

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Draw path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(canvas.outlineEditor.pendingCommandPathEdit).toBeNull();
            expect(fontManager.lastChangeSource).toBeNull();
            expect(fontManager.lastEditType).toBeNull();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();

            canvas.outlineEditor.setCommandKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(currentDrawing.paths[0].closed).toBe(true);
            expect(linkedDrawing.paths[0].closed).toBe(true);
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line']);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line']);
        } finally {
            segmentHitSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            window.autoCompileManager = originalAutoCompileManager;
            fontManager.lastChangeSource = originalLastChangeSource;
            fontManager.lastEditType = originalLastEditType;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('cmd-click closes an open path from its selected last point across linked layers', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 40, nodetype: 'Move' },
                                        { x: 70, y: 90, nodetype: 'Line' },
                                        { x: 100, y: 40, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 50, y: 50, nodetype: 'Move' },
                                        { x: 80, y: 100, nodetype: 'Line' },
                                        { x: 110, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Close From End Test' }
            },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const segmentHitSpy = jest
            .spyOn(canvas.outlineEditor, 'findClosestPathSegmentHit')
            .mockReturnValue(null);
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 0
        };

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Draw path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(canvas.outlineEditor.pendingCommandPathEdit).toBeNull();

            canvas.outlineEditor.setCommandKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(currentDrawing.paths[0].closed).toBe(true);
            expect(linkedDrawing.paths[0].closed).toBe(true);
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line']);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Line', 'Line', 'Line']);
        } finally {
            segmentHitSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('alt-click converts a line segment into a curve across linked layers and defers history until key release', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 100, y: 0, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Move' },
                                        { x: 110, y: 10, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Curve Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            syncDrawingsFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');
        const descriptor = Drawing.getPathSegmentDescriptors({
            nodes: currentDrawing.toJSON().shapes[0].nodes,
            closed: false
        })[0];
        const segmentHitSpy = jest
            .spyOn(canvas.outlineEditor, 'findClosestPathSegmentHit')
            .mockReturnValue({
                shapeIndex: 0,
                pathIndex: 0,
                descriptor,
                projection: {
                    x: 45,
                    y: 0,
                    t: 0.5,
                    distance: 0
                }
            });

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            expect(bridge.beginTransaction).not.toHaveBeenCalled();
            expect(bridge.syncGlyphFromJson).not.toHaveBeenCalled();

            canvas.outlineEditor.setAltKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.beginTransaction).toHaveBeenCalledWith(
                'Convert',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(bridge.syncDrawingsFromJson).not.toHaveBeenCalled();
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Move', 'OffCurve', 'OffCurve', 'Curve']);
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toEqual(['Move', 'OffCurve', 'OffCurve', 'Curve']);
            expect(currentDrawing.paths[0].nodes[1].x).toBe(33);
            expect(currentDrawing.paths[0].nodes[2].x).toBe(67);
            expect(linkedDrawing.paths[0].nodes[1].x).toBe(43);
            expect(linkedDrawing.paths[0].nodes[2].x).toBe(77);
            expect(
                currentDrawing.paths[0].nodes.every(
                    (node) =>
                        Number.isInteger(node.x) && Number.isInteger(node.y)
                )
            ).toBe(true);
            expect(
                linkedDrawing.paths[0].nodes.every(
                    (node) =>
                        Number.isInteger(node.x) && Number.isInteger(node.y)
                )
            ).toBe(true);
        } finally {
            segmentHitSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('closed path origin-return segment is hittable for double-click selection and alt-click conversion', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 100, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 10, nodetype: 'Line' },
                                        { x: 110, y: 10, nodetype: 'Line' },
                                        { x: 110, y: 110, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Closed Segment Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );

        const transformSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 50, glyphY: 50 });

        try {
            const hit = canvas.outlineEditor.findClosestPathSegmentHit();
            expect(hit).not.toBeNull();
            expect(hit.shapeIndex).toBe(0);
            expect(hit.pathIndex).toBe(0);
            expect(hit.descriptor.type).toBe('line');

            canvas.outlineEditor.hoveredGuideHandle = null;
            canvas.outlineEditor.hoveredSidebearingHandle = null;
            canvas.outlineEditor.hoveredComponentIndex = null;
            canvas.outlineEditor.hoveredAnchorIndex = null;
            canvas.outlineEditor.hoveredPointIndex = null;

            expect(
                canvas.outlineEditor.onDoubleClick({
                    clientX: 0,
                    clientY: 0,
                    detail: 2,
                    shiftKey: false,
                    altKey: false,
                    metaKey: false,
                    ctrlKey: false
                })
            ).toBe(true);
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                {
                    contourIndex: 0,
                    nodeIndex: 0
                },
                {
                    contourIndex: 0,
                    nodeIndex: 1
                },
                {
                    contourIndex: 0,
                    nodeIndex: 2
                }
            ]);

            canvas.outlineEditor.selectedPoints = [];
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.setAltKeyPressed(false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
            expect(
                currentDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toContain('Curve');
            expect(
                linkedDrawing.paths[0].nodes.map((node) => node.nodetype)
            ).toContain('Curve');
        } finally {
            transformSpy.mockRestore();
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('cmd-click add point rounds all resulting split nodes to grid in active and linked layers', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Curve' },
                                        {
                                            x: 30,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 70,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        { x: 100, y: 0, nodetype: 'Curve' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 0, nodetype: 'Curve' },
                                        {
                                            x: 40,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        {
                                            x: 80,
                                            y: 60,
                                            nodetype: 'OffCurve'
                                        },
                                        { x: 110, y: 0, nodetype: 'Curve' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Add Point Rounding Test' }
            },
            note: '',
            date: '2026-03-26',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;

        window.changeBridge = bridge;
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.hoveredAddPointPreview = {
            shapeIndex: 0,
            pathIndex: 0,
            segmentId: 0,
            t: 0.5,
            point: { x: 50, y: 45 },
            segments: []
        };

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(bridge.recordChange).not.toHaveBeenCalled();
            expect(
                currentDrawing.paths[0].nodes.every(
                    (node) =>
                        Number.isInteger(node.x) && Number.isInteger(node.y)
                )
            ).toBe(true);
            expect(
                linkedDrawing.paths[0].nodes.every(
                    (node) =>
                        Number.isInteger(node.x) && Number.isInteger(node.y)
                )
            ).toBe(true);
            expect(currentDrawing.paths[0].nodes.length).toBeGreaterThan(4);
            expect(linkedDrawing.paths[0].nodes.length).toBeGreaterThan(4);

            const linkedAddPointSpy = jest.spyOn(
                linkedDrawing.paths[0],
                '_addPoint'
            );
            bridge.recordChange.mockClear();
            canvas.outlineEditor.hoveredAddPointPreview = {
                shapeIndex: 0,
                pathIndex: 0,
                segmentId: 999,
                t: 0.5,
                point: { x: 50, y: 45 },
                segments: []
            };

            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(linkedAddPointSpy).not.toHaveBeenCalled();
            expect(bridge.recordChange).not.toHaveBeenCalled();
            linkedAddPointSpy.mockRestore();
        } finally {
            window.changeBridge = originalBridge;
            window.currentFontModel = originalFontModel;
            linkedDrawingsSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });
});

describe('OutlineEditor structural outline compile scheduling', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
    });

    afterEach(() => {
        canvas.destroy();
    });

    function mockStructuralCompileEnvironment(font) {
        const currentFont = {
            fontModel: font,
            babelfontData: { glyphs: [] },
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn(),
            documentState: { isUnsaved: false }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const structuralDrawingSyncSpy = jest
            .spyOn(fontManager, 'syncDrawingFromModelToStorage')
            .mockReturnValue(true);
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        const originalBridge = window.changeBridge;
        const originalFontModel = window.currentFontModel;
        const originalAutoCompileManager = window.autoCompileManager;
        const originalLastChangeSource = fontManager.lastChangeSource;
        const originalLastEditType = fontManager.lastEditType;

        window.changeBridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        window.currentFontModel = font;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };

        return {
            currentFont,
            currentFontSpy,
            dirtyIndicatorSpy,
            structuralDrawingSyncSpy,
            linkedDrawingsSpy,
            bridge: window.changeBridge,
            restore() {
                window.changeBridge = originalBridge;
                window.currentFontModel = originalFontModel;
                window.autoCompileManager = originalAutoCompileManager;
                fontManager.lastChangeSource = originalLastChangeSource;
                fontManager.lastEditType = originalLastEditType;
                linkedDrawingsSpy.mockRestore();
                structuralDrawingSyncSpy.mockRestore();
                dirtyIndicatorSpy.mockRestore();
                currentFontSpy.mockRestore();
            }
        };
    }

    async function flushStructuralCompileTick() {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }

    test('cmd path close commits the structural packet immediately', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 40, nodetype: 'Move' },
                                        { x: 70, y: 90, nodetype: 'Line' },
                                        { x: 100, y: 40, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 50, y: 50, nodetype: 'Move' },
                                        { x: 80, y: 100, nodetype: 'Line' },
                                        { x: 110, y: 50, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Immediate Close Compile' } },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const env = mockStructuralCompileEnvironment(font);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 2
        };

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            await flushStructuralCompileTick();

            expect(env.bridge.beginTransaction).toHaveBeenCalledWith(
                'Draw path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(env.bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(canvas.outlineEditor.pendingCommandPathEdit).toBeNull();
            expect(currentDrawing.paths[0].closed).toBe(true);
            expect(fontManager.lastChangeSource).toBeNull();
            expect(fontManager.lastEditType).toBeNull();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
            expect(env.currentFont.markDirty).toHaveBeenCalledWith(
                'keyboard-outline',
                { change: ['A', 'A'] }
            );
            expect(env.currentFont.syncJsonFromModel).not.toHaveBeenCalled();
        } finally {
            env.restore();
        }
    });

    test('opening a closed path syncs outline data before its committed packet', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 50, y: 100, nodetype: 'Line' },
                                        { x: 100, y: 0, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Immediate Open Compile' } },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const env = mockStructuralCompileEnvironment(font);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );

        try {
            expect(
                canvas.outlineEditor.openClosedPathAtNode({
                    contourIndex: 0,
                    nodeIndex: 1
                })
            ).toBe(true);

            await flushStructuralCompileTick();

            expect(currentDrawing.paths[0].closed).toBe(false);
            expect(fontManager.lastChangeSource).toBeNull();
            expect(fontManager.lastEditType).toBeNull();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
        } finally {
            env.restore();
        }
    });

    test('alt line-to-curve conversion syncs data before alt release', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 100, y: 0, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Immediate Convert Compile' } },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const env = mockStructuralCompileEnvironment(font);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const descriptor = Drawing.getPathSegmentDescriptors({
            nodes: currentDrawing.toJSON().shapes[0].nodes,
            closed: false
        })[0];
        const segmentHitSpy = jest
            .spyOn(canvas.outlineEditor, 'findClosestPathSegmentHit')
            .mockReturnValue({
                shapeIndex: 0,
                pathIndex: 0,
                descriptor,
                projection: { x: 45, y: 0, t: 0.5, distance: 0 }
            });

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            await flushStructuralCompileTick();

            expect(env.bridge.beginTransaction).not.toHaveBeenCalled();
            expect(fontManager.lastChangeSource).toBeNull();
            expect(fontManager.lastEditType).toBeNull();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
            expect(env.currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(env.structuralDrawingSyncSpy).toHaveBeenCalledWith(
                'A',
                'layer-1'
            );
        } finally {
            segmentHitSpy.mockRestore();
            env.restore();
        }
    });

    test('point insertion syncs outline data before its committed packet', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Curve' },
                                        { x: 30, y: 60, nodetype: 'OffCurve' },
                                        { x: 70, y: 60, nodetype: 'OffCurve' },
                                        { x: 100, y: 0, nodetype: 'Curve' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Immediate Add Point Compile' } },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const env = mockStructuralCompileEnvironment(font);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.hoveredAddPointPreview = {
            shapeIndex: 0,
            pathIndex: 0,
            segmentId: 0,
            t: 0.5,
            point: { x: 50, y: 45 },
            segments: []
        };

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            await flushStructuralCompileTick();

            expect(fontManager.lastChangeSource).toBeNull();
            expect(fontManager.lastEditType).toBeNull();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
        } finally {
            env.restore();
        }
    });

    test('point deletion syncs outline data before its committed packet', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Move' },
                                        { x: 50, y: 100, nodetype: 'Line' },
                                        { x: 100, y: 0, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Immediate Delete Compile' } },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        const env = mockStructuralCompileEnvironment(font);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];

        try {
            await canvas.outlineEditor.deleteSelectedNodes();
            await flushStructuralCompileTick();

            expect(fontManager.lastChangeSource).toBeNull();
            expect(fontManager.lastEditType).toBeNull();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
        } finally {
            env.restore();
        }
    });
});

describe('GlyphCanvas decompose component', () => {
    let canvas;

    function makeCompositeFont() {
        return Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'B',
                                    transform: {
                                        translation: [10, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'B',
                                    transform: {
                                        translation: [30, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'B',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'b-layer',
                            width: 200,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 40, y: 0, nodetype: 'Line' },
                                        { x: 40, y: 40, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        });
    }

    beforeEach(() => {
        document.body.innerHTML =
            '<div id="test-container"></div><div id="file-dirty-indicator"></div>';
        fontManager.dirtyIndicator = document.getElementById(
            'file-dirty-indicator'
        );
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
        window.currentFontModel = null;
    });

    test('repeats decompose across linked layers', () => {
        const font = makeCompositeFont();
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        jest.spyOn(fontManager, 'updateDirtyIndicator').mockResolvedValue();
        window.currentFontModel = font;
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('layer-1');
        const linkedDrawing = glyph.findDrawingById('layer-2');
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        jest.spyOn(
            canvas.outlineEditor,
            'commitStructuralOutlineChange'
        ).mockImplementation(() => {});
        jest.spyOn(
            canvas.outlineEditor,
            'recomputeMetricsKeysForGlyph'
        ).mockReturnValue(new Set());
        jest.spyOn(
            canvas.outlineEditor,
            'refreshKeyedMetricsAfterStructuralEdit'
        ).mockImplementation(() => {});

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(currentDrawing.toJSON())
        );
        canvas.outlineEditor.canvasContextMenuTarget = {
            shapeIndex: 0,
            pathIndex: null,
            nodeIndex: null,
            onCurveOrdinal: null,
            nodeType: null,
            intendedPoint: { x: 10, y: 0 },
            canSetStartNode: false,
            isComponent: true
        };

        try {
            expect(canvas.outlineEditor.decomposeContextMenuComponents()).toBe(
                true
            );
            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(currentDrawing.components).toHaveLength(0);
            expect(linkedDrawing.components).toHaveLength(0);
            expect(currentDrawing.paths[0].nodes[0].x).toBe(10);
            expect(linkedDrawing.paths[0].nodes[0].x).toBe(30);
        } finally {
            linkedDrawingsSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('keeps decompose local to a background layer', () => {
        const font = makeCompositeFont();
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                markDirty: jest.fn(),
                syncJsonFromModel: jest.fn(),
                documentState: { isUnsaved: false }
            });
        jest.spyOn(fontManager, 'updateDirtyIndicator').mockResolvedValue();
        window.currentFontModel = font;
        const glyph = font.findGlyph('A');
        const foreground = glyph.findDrawingById('layer-1');
        const sibling = glyph.findDrawingById('layer-2');
        const background = foreground.backgroundDrawing;
        background.addComponent('B', [1, 0, 0, 1, 50, 0]);
        const linkedDrawingsSpy = jest.spyOn(
            Drawing.prototype,
            '_getLinkedDrawings'
        );
        jest.spyOn(
            canvas.outlineEditor,
            'commitStructuralOutlineChange'
        ).mockImplementation(() => {});
        jest.spyOn(
            canvas.outlineEditor,
            'recomputeMetricsKeysForGlyph'
        ).mockReturnValue(new Set());
        jest.spyOn(
            canvas.outlineEditor,
            'refreshKeyedMetricsAfterStructuralEdit'
        ).mockImplementation(() => {});

        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = background.id;
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(background.toJSON())
        );
        canvas.outlineEditor.canvasContextMenuTarget = {
            shapeIndex: 0,
            pathIndex: null,
            nodeIndex: null,
            onCurveOrdinal: null,
            nodeType: null,
            intendedPoint: { x: 50, y: 0 },
            canSetStartNode: false,
            isComponent: true
        };

        try {
            expect(canvas.outlineEditor.decomposeContextMenuComponents()).toBe(
                true
            );
            expect(linkedDrawingsSpy).toHaveBeenCalled();
            expect(background.components).toHaveLength(0);
            expect(background.paths[0].nodes[0].x).toBe(50);
            expect(foreground.components).toHaveLength(1);
            expect(sibling.components).toHaveLength(1);
        } finally {
            linkedDrawingsSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });
});

describe('GlyphCanvas command path drawing visuals', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [
                {
                    nodes: [
                        { x: 20, y: 30, nodetype: 'Move' },
                        { x: 90, y: 30, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
    });

    describe('GlyphCanvas canvas context menu focus restoration', () => {
        let canvas;

        beforeEach(() => {
            document.body.innerHTML = '<div id="test-container"></div>';
            canvas = new GlyphCanvas('test-container');
            canvas.outlineEditor.active = true;
        });

        afterEach(() => {
            canvas.destroy();
        });

        test('restores canvas focus on hide and clears the target after the menu closes', async () => {
            const focusSpy = jest.spyOn(canvas.canvas, 'focus');
            const tippyInstance =
                canvas.outlineEditor.ensureCanvasContextMenu();

            canvas.outlineEditor.canvasContextMenuTarget = {
                shapeIndex: 0,
                pathIndex: 0,
                nodeIndex: 1,
                onCurveOrdinal: 1,
                nodeType: 'Line',
                intendedPoint: { x: 100, y: 0 },
                canSetStartNode: true
            };

            tippyInstance.props.onHide(tippyInstance);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(canvas.outlineEditor.canvasContextMenuTarget).not.toBeNull();
            expect(focusSpy).toHaveBeenCalled();

            tippyInstance.props.onHidden(tippyInstance);

            expect(canvas.outlineEditor.canvasContextMenuTarget).toBeNull();
        });

        test('keeps the context target available while a menu action runs', async () => {
            const tippyInstance =
                canvas.outlineEditor.ensureCanvasContextMenu();

            canvas.outlineEditor.canvasContextMenuTarget = {
                shapeIndex: 0,
                pathIndex: 0,
                nodeIndex: 1,
                onCurveOrdinal: 1,
                nodeType: 'Line',
                intendedPoint: { x: 100, y: 0 },
                canSetStartNode: true
            };

            const reverseSpy = jest
                .spyOn(canvas.outlineEditor, 'reverseContextMenuPathDirection')
                .mockReturnValue(true);

            tippyInstance.props.onHide(tippyInstance);
            await canvas.outlineEditor.handleCanvasContextMenuAction(
                'reverse-path-direction'
            );

            expect(reverseSpy).toHaveBeenCalled();
            expect(canvas.outlineEditor.canvasContextMenuTarget).not.toBeNull();

            reverseSpy.mockRestore();
        });
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('cmd preview line follows the open endpoint and disappears on key release', () => {
        jest.spyOn(
            canvas.outlineEditor,
            'transformMouseToComponentSpace'
        ).mockReturnValue({ glyphX: 140, glyphY: 60 });

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toEqual({
            start: { x: 90, y: 30 },
            end: { x: 140, y: 60 }
        });

        canvas.updateCursorStyle();
        expect(canvas.canvas.style.cursor).toBe('crosshair');

        canvas.outlineEditor.setCommandKeyPressed(false);

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toBeNull();
    });

    test('cmd key transitions do not paint during a pending sidebearing anchor', () => {
        const renderSpy = jest.spyOn(canvas, 'render');
        const hitDetectionSpy = jest.spyOn(
            canvas.outlineEditor,
            'performHitDetection'
        );
        const cursorSpy = jest.spyOn(canvas, 'updateCursorStyle');
        const pendingAnchorSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'hasPendingSidebearingBboxCenterAnchor'
            )
            .mockReturnValue(true);

        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(hitDetectionSpy).toHaveBeenCalledWith(null);
        expect(cursorSpy).toHaveBeenCalled();
        expect(renderSpy).not.toHaveBeenCalled();

        pendingAnchorSpy.mockReturnValue(false);
        canvas.outlineEditor.setCommandKeyPressed(false);

        expect(renderSpy).toHaveBeenCalledTimes(1);

        renderSpy.mockRestore();
    });

    test('alt hover on a straight segment previews collinear curve handles', () => {
        canvas.viewportManager.scale = 10;
        jest.spyOn(
            canvas.outlineEditor,
            'transformMouseToComponentSpace'
        ).mockReturnValue({ glyphX: 55, glyphY: 30 });

        canvas.outlineEditor.setAltKeyPressed(true);

        expect(canvas.outlineEditor.hoveredCommandCurvePreview).toEqual({
            shapeIndex: 0,
            pathIndex: 0,
            segmentId: 0,
            segments: [
                {
                    type: 'cubic',
                    points: [
                        { x: 20, y: 30 },
                        { x: 20 + 70 / 3, y: 30 },
                        { x: 20 + (70 * 2) / 3, y: 30 },
                        { x: 90, y: 30 }
                    ]
                }
            ]
        });

        canvas.outlineEditor.setAltKeyPressed(false);

        expect(canvas.outlineEditor.hoveredCommandCurvePreview).toBeNull();
    });

    test('cmd point-insert hover uses a crosshair cursor', () => {
        canvas.outlineEditor.setCommandKeyPressed(true);
        canvas.outlineEditor.hoveredAddPointPreview = {
            shapeIndex: 0,
            pathIndex: 0,
            segmentId: 0,
            t: 0.5,
            point: { x: 55, y: 30 },
            segments: [
                {
                    type: 'line',
                    points: [
                        { x: 20, y: 30 },
                        { x: 55, y: 30 }
                    ]
                },
                {
                    type: 'line',
                    points: [
                        { x: 55, y: 30 },
                        { x: 90, y: 30 }
                    ]
                }
            ]
        };

        canvas.updateCursorStyle();

        expect(canvas.canvas.style.cursor).toBe('crosshair');

        canvas.outlineEditor.setCommandKeyPressed(false);
    });

    test('cmd hover on a point uses a crosshair cursor for cut-open', () => {
        canvas.outlineEditor.drawingData.shapes[0].nodes.splice(1, 0, {
            x: 55,
            y: 30,
            nodetype: 'Line'
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.setCommandKeyPressed(true);
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };

        canvas.updateCursorStyle();

        expect(canvas.canvas.style.cursor).toBe('crosshair');

        canvas.outlineEditor.setCommandKeyPressed(false);
    });

    test('drawOutlineEditor does not force-close open contours', () => {
        canvas.renderer.ctx.closePath.mockClear();
        canvas.renderer.ctx.stroke.mockClear();

        canvas.renderer.drawOutlineEditor();

        const firstStrokeOrder =
            canvas.renderer.ctx.stroke.mock.invocationCallOrder[0];
        const firstCloseOrder =
            canvas.renderer.ctx.closePath.mock.invocationCallOrder[0] ??
            Infinity;

        expect(firstStrokeOrder).toBeLessThan(firstCloseOrder);
    });

    test('drawOutlineEditor renders a visible start node for a one-point open path', () => {
        canvas.outlineEditor.drawingData.shapes = [
            {
                nodes: [{ x: 20, y: 30, nodetype: 'Move' }],
                closed: false
            }
        ];
        canvas.renderer.ctx.fill.mockClear();
        canvas.renderer.ctx.stroke.mockClear();

        canvas.renderer.drawOutlineEditor();

        expect(canvas.renderer.ctx.fill).toHaveBeenCalled();
        expect(canvas.renderer.ctx.stroke).toHaveBeenCalled();
    });

    test('drawShape renders a committed open line segment without closing the contour', () => {
        canvas.renderer.ctx.lineTo.mockClear();
        canvas.renderer.ctx.closePath.mockClear();
        canvas.renderer.ctx.stroke.mockClear();
        canvas.renderer.viewportManager.scale = 0.01;

        canvas.renderer.drawShape(
            {
                nodes: [
                    { x: 20, y: 30, nodetype: 'Move' },
                    { x: 80, y: 30, nodetype: 'Line' }
                ],
                closed: false
            },
            0,
            false
        );

        expect(canvas.renderer.ctx.lineTo).toHaveBeenCalledWith(80, 30);
        expect(canvas.renderer.ctx.closePath).not.toHaveBeenCalled();
        expect(canvas.renderer.ctx.stroke).toHaveBeenCalled();
    });

    test('drawCachedExplicitGlyphOutline skips open contours in compiled fill pass', () => {
        canvas.renderer.ctx.closePath.mockClear();

        canvas.renderer.drawCachedExplicitGlyphOutline(
            {
                shapes: [
                    {
                        nodes: [
                            { x: 20, y: 30, nodetype: 'Move' },
                            { x: 80, y: 30, nodetype: 'Line' }
                        ],
                        closed: false
                    }
                ]
            },
            0,
            0
        );

        expect(canvas.renderer.ctx.closePath).not.toHaveBeenCalled();
    });
});

describe('GlyphCanvas anchor movement', () => {
    let canvas;
    let currentFontSpy;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = {
            shapes: [],
            anchors: [
                { x: 100, y: 100 },
                { x: 200, y: 200 }
            ]
        };
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.saveDrawingData = jest.fn();
    });

    afterEach(() => {
        currentFontSpy?.mockRestore();
        canvas.destroy();
    });

    test('should move selected anchors by delta', () => {
        canvas.outlineEditor.moveSelectedAnchors(10, 20);
        expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(110);
        expect(canvas.outlineEditor.drawingData.anchors[0].y).toBe(120);
    });

    test('should move multiple selected anchors', () => {
        canvas.outlineEditor.selectedAnchors = [0, 1];
        canvas.outlineEditor.moveSelectedAnchors(10, 20);
        expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(110);
        expect(canvas.outlineEditor.drawingData.anchors[0].y).toBe(120);
        expect(canvas.outlineEditor.drawingData.anchors[1].x).toBe(210);
        expect(canvas.outlineEditor.drawingData.anchors[1].y).toBe(220);
    });

    test('should not move anchors when none are selected', () => {
        canvas.outlineEditor.selectedAnchors = [];
        canvas.outlineEditor.moveSelectedAnchors(10, 20);
        expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(100);
        expect(canvas.outlineEditor.drawingData.anchors[0].y).toBe(100);
    });

    test('keyboard anchor move helper only mutates preview state until onKeyDown flushes the burst', () => {
        const affectedGlyphNames = new Set(['a', 'adieresis']);
        const rebuildSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'rebuildAutomaticCompositesForCurrentEditedGlyph'
            )
            .mockReturnValue(affectedGlyphNames);
        const syncCurrentGlyphToYDocSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const saveDrawingDataSpy = jest.spyOn(
            canvas.outlineEditor,
            'saveDrawingData'
        );

        try {
            expect(canvas.outlineEditor.moveSelectedAnchors(10, 20)).toBe(true);
            expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(110);
            expect(canvas.outlineEditor.drawingData.anchors[0].y).toBe(120);
            expect(canvas.outlineEditor._anchorAffectedGlyphNames).toEqual(
                affectedGlyphNames
            );
            expect(saveDrawingDataSpy).not.toHaveBeenCalled();
            expect(syncCurrentGlyphToYDocSpy).not.toHaveBeenCalled();
        } finally {
            saveDrawingDataSpy.mockRestore();
            syncCurrentGlyphToYDocSpy.mockRestore();
            rebuildSpy.mockRestore();
        }
    });

    test('anchor commit serializes downstream recomposed layers before batched YDoc sync', () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const rebuiltDependentShapes = [
            {
                reference: 'a',
                transform: { translation: [0, 0] }
            },
            {
                reference: 'dieresiscomb',
                transform: { translation: [140, 760] }
            }
        ];
        const staleStoredShapes = [
            {
                reference: 'a',
                transform: { translation: [0, 0] }
            },
            {
                reference: 'dieresiscomb',
                transform: { translation: [40, 660] }
            }
        ];
        const currentFont = {
            babelfontData: {
                glyphs: [
                    {
                        name: 'a',
                        layers: [{ id: 'layer-1', width: 500, anchors: [] }]
                    },
                    {
                        name: 'adieresis',
                        layers: [
                            {
                                id: 'layer-1',
                                width: 600,
                                anchors: [{ name: 'top', x: 120, y: 700 }],
                                shapes: []
                            }
                        ]
                    }
                ]
            },
            fontModel: {
                findGlyph: jest.fn((glyphName) => {
                    if (glyphName === 'adieresis') {
                        return {
                            findDrawingById: jest.fn((drawingId) =>
                                drawingId === 'layer-1'
                                    ? {
                                          toJSON: jest.fn(() => ({
                                              id: 'layer-1',
                                              width: 610,
                                              anchors: [
                                                  {
                                                      name: 'top',
                                                      x: 140,
                                                      y: 760
                                                  }
                                              ],
                                              shapes: rebuiltDependentShapes
                                          }))
                                      }
                                    : null
                            )
                        };
                    }

                    if (glyphName === 'a') {
                        return {
                            findDrawingById: jest.fn((drawingId) =>
                                drawingId === 'layer-1'
                                    ? {
                                          id: 'layer-1',
                                          toJSON: () => ({
                                              id: 'layer-1',
                                              width: 500,
                                              shapes: [],
                                              anchors: []
                                          })
                                      }
                                    : null
                            )
                        };
                    }

                    return null;
                })
            }
        };
        const serializedDependentDrawing = {
            id: 'layer-1',
            width: 610,
            anchors: [{ name: 'top', x: 140, y: 760 }],
            shapes: rebuiltDependentShapes,
            format_specific: { serialized: true }
        };
        const serializeDrawingSpy = jest
            .spyOn(fontManager, 'serializeDrawingForCommittedSync')
            .mockImplementation(
                (glyphName, drawingId, drawingData, options) => {
                    if (glyphName === 'adieresis' && drawingId === 'layer-1') {
                        if (options?.preserveExistingShapes) {
                            return {
                                ...serializedDependentDrawing,
                                shapes: staleStoredShapes
                            };
                        }
                        return serializedDependentDrawing;
                    }

                    return {
                        id: drawingId,
                        width: 500,
                        anchors: [],
                        shapes: []
                    };
                }
            );
        const syncDrawingSnapshotsFromJson = jest.fn();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);

        window.patchSyncEngine = {
            syncDrawingSnapshotsFromJson,
            syncGlyphFromJson: jest.fn(),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'a' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [],
            anchors: []
        };

        try {
            canvas.outlineEditor.commitCanvasCopyEdit(
                'Drag anchor',
                undefined,
                undefined,
                null,
                {
                    changedDrawingTargets: [
                        { glyphName: 'a', layerId: 'layer-1' },
                        { glyphName: 'adieresis', layerId: 'layer-1' }
                    ],
                    workerReplayTargets: [
                        { glyphName: 'a', layerId: 'layer-1' },
                        { glyphName: 'adieresis', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-anchor',
                    changeSource: 'mouse-drag-anchor',
                    editType: null
                }
            );

            expect(serializeDrawingSpy).toHaveBeenCalledWith(
                'adieresis',
                'layer-1',
                expect.objectContaining({
                    id: 'layer-1',
                    width: 610,
                    anchors: [{ name: 'top', x: 140, y: 760 }],
                    shapes: rebuiltDependentShapes
                }),
                {
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'format_specific'
                    ]
                }
            );
            expect(
                currentFont.babelfontData.glyphs[1].layers[0].shapes
            ).toEqual(rebuiltDependentShapes);
            expect(
                currentFont.babelfontData.glyphs[1].layers[0].shapes
            ).not.toEqual(staleStoredShapes);
            expect(syncDrawingSnapshotsFromJson).toHaveBeenCalledWith(
                [
                    expect.objectContaining({
                        glyphName: 'a',
                        layerId: 'layer-1',
                        drawingJson: expect.objectContaining({
                            id: 'layer-1'
                        })
                    }),
                    expect.objectContaining({
                        glyphName: 'adieresis',
                        layerId: 'layer-1',
                        drawingJson: serializedDependentDrawing
                    })
                ],
                'Drag anchor',
                undefined,
                undefined,
                null,
                [
                    { glyphName: 'a', layerId: 'layer-1' },
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                'mouse-drag-anchor',
                'mouse-drag-anchor',
                null
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            serializeDrawingSpy.mockRestore();
        }
    });

    test('structural outline commit stamps invalidate dependents on workerReplayTargets', () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const prepareSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'prepareCommittedStructuralOutlineChange'
            )
            .mockReturnValue(true);
        const computeClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [
                    { glyphName: 'A', layerId: 'layer-1' },
                    { glyphName: 'Adieresis', layerId: 'layer-1' },
                    { glyphName: 'Aacute', layerId: 'layer-1' }
                ],
                recomposeTargets: [
                    { glyphName: 'Adieresis', layerId: 'layer-1' }
                ],
                invalidateTargets: [
                    { glyphName: 'Aacute', layerId: 'layer-1' }
                ],
                dependentTargets: [
                    { glyphName: 'Adieresis', layerId: 'layer-1' },
                    { glyphName: 'Aacute', layerId: 'layer-1' }
                ],
                affectedGlyphNames: new Set(['A', 'Adieresis', 'Aacute']),
                recomposeGlyphNames: new Set(['Adieresis']),
                invalidateGlyphNames: new Set(['Aacute'])
            });
        const syncSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});
        const structuralTargetsSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'getCurrentGlyphStructuralDrawingTargets'
            )
            .mockReturnValue([{ glyphName: 'A', layerId: 'layer-1' }]);

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncDrawingSnapshotsFromJson: jest.fn()
        };
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'A' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        jest.spyOn(
            canvas.outlineEditor,
            'getCurrentGlyphModel'
        ).mockReturnValue({ name: 'A' });
        jest.spyOn(canvas.outlineEditor, 'getCurrentDrawingId').mockReturnValue(
            'layer-1'
        );

        try {
            canvas.outlineEditor.commitStructuralOutlineChange('Add point');

            expect(prepareSpy).toHaveBeenCalled();
            expect(computeClosureSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    scope: 'all',
                    editKinds: new Set(['outline']),
                    sourceTargets: [{ glyphName: 'A', layerId: 'layer-1' }]
                })
            );
            expect(syncSpy).toHaveBeenCalledWith(
                'Add point',
                undefined,
                undefined,
                null,
                {
                    changedDrawingTargets: [
                        { glyphName: 'A', layerId: 'layer-1' },
                        { glyphName: 'Adieresis', layerId: 'layer-1' }
                    ],
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' },
                        { glyphName: 'Adieresis', layerId: 'layer-1' },
                        { glyphName: 'Aacute', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'keyboard-outline',
                    changeSource: 'keyboard-outline',
                    editType: null
                }
            );
            expect(
                window.patchSyncEngine.beginTransaction
            ).toHaveBeenCalledWith(
                'Add point',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(window.patchSyncEngine.endTransaction).toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            prepareSpy.mockRestore();
            computeClosureSpy.mockRestore();
            syncSpy.mockRestore();
            structuralTargetsSpy.mockRestore();
        }
    });

    test('slide-point mouseup commits through structural outline producer', async () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const commitSpy = jest
            .spyOn(canvas.outlineEditor, 'commitStructuralOutlineChange')
            .mockImplementation(() => {});
        const saveDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockReturnValue(true);
        const clearPreviewSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});

        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'A' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        jest.spyOn(
            canvas.outlineEditor,
            'getCurrentGlyphModel'
        ).mockReturnValue({ name: 'A' });
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = true;
        canvas.outlineEditor._dragType = 'slide-point';
        canvas.outlineEditor._hasMoved = true;
        canvas.outlineEditor._preDragDesc = 'Move point along curve: (0, 0)';
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [],
            anchors: []
        };
        jest.spyOn(canvas.outlineEditor, '_buildNodeDesc').mockReturnValue(
            'Move point along curve: (10, 10)'
        );
        jest.spyOn(
            canvas.outlineEditor,
            'drainLiveDragRefreshBeforeCommit'
        ).mockResolvedValue();

        try {
            await canvas.outlineEditor.onMouseUp({ clientX: 1, clientY: 2 });

            expect(commitSpy).toHaveBeenCalledWith('Move point along curve', {
                reuseTransaction: true,
                compileChangeSource: 'mouse-drag-outline'
            });
            expect(clearPreviewSpy).toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            commitSpy.mockRestore();
            saveDrawingSpy.mockRestore();
            clearPreviewSpy.mockRestore();
        }
    });

    test('component drag snapshots preserve omitted optional layer fields', () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const importedFormatSpecific = {
            'com.schriftgestalt.Glyphs.attr': {}
        };
        const directModelDrawing = {
            syncFromEditorDrawingData: jest.fn(),
            toJSON: jest.fn(() => ({
                id: 'layer-1',
                width: 500,
                shapes: [
                    {
                        reference: 'dieresiscomb',
                        transform: {
                            translation: [400, 76],
                            scale: [1, 1],
                            rotation: 0,
                            skew: [0, 0],
                            order: 'RestOfTheWorld'
                        }
                    }
                ],
                format_specific: importedFormatSpecific
            }))
        };
        const currentFont = {
            babelfontData: {
                glyphs: [
                    {
                        name: 'adieresis',
                        layers: [
                            {
                                id: 'layer-1',
                                width: 500,
                                shapes: [],
                                format_specific: importedFormatSpecific
                            }
                        ]
                    }
                ]
            },
            fontModel: {
                findGlyph: jest.fn(() => ({
                    findDrawingById: jest.fn(() => directModelDrawing)
                }))
            }
        };
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        const serializeDrawingSpy = jest
            .spyOn(fontManager, 'serializeDrawingForCommittedSync')
            .mockImplementation(
                (_glyphName, _drawingId, drawingData) => drawingData
            );
        const syncDrawingSnapshotsFromJson = jest.fn();

        window.patchSyncEngine = {
            syncDrawingSnapshotsFromJson,
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'adieresis' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'adieresis');
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            shapes: [
                {
                    reference: 'dieresiscomb',
                    transform: {
                        translation: [400, 76],
                        scale: [1, 1],
                        rotation: 0,
                        skew: [0, 0],
                        order: 'RestOfTheWorld'
                    }
                }
            ],
            anchors: [],
            guides: [],
            format_specific: {}
        };

        try {
            canvas.outlineEditor.commitCanvasCopyEdit(
                'Drag component',
                undefined,
                undefined,
                null,
                {
                    changedDrawingTargets: [
                        { glyphName: 'adieresis', layerId: 'layer-1' }
                    ],
                    workerReplayTargets: [
                        { glyphName: 'adieresis', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );

            const synchronizedDrawing =
                directModelDrawing.syncFromEditorDrawingData.mock.calls[0][0];
            expect(synchronizedDrawing).not.toHaveProperty('anchors');
            expect(synchronizedDrawing).not.toHaveProperty('format_specific');

            const serializedDrawing = serializeDrawingSpy.mock.calls[0][2];
            expect(serializedDrawing).not.toHaveProperty('anchors');
            expect(serializedDrawing.format_specific).toEqual(
                importedFormatSpecific
            );
            expect(syncDrawingSnapshotsFromJson).toHaveBeenCalledWith(
                [
                    expect.objectContaining({
                        glyphName: 'adieresis',
                        layerId: 'layer-1',
                        drawingJson: serializedDrawing
                    })
                ],
                'Drag component',
                undefined,
                undefined,
                null,
                [{ glyphName: 'adieresis', layerId: 'layer-1' }],
                'mouse-drag-outline',
                'mouse-drag-outline',
                null
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            serializeDrawingSpy.mockRestore();
            currentFontSpy.mockRestore();
        }
    });

    test('all-automatic adieresis keeps recomposed mark placement after dragging a top anchor', () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const fontData = makeAutomaticAnchorCascadeFont();
        const bridge = new PatchSyncEngine('automatic-adieresis-anchor-drag');
        bridge.initFromJson(fontData);
        const currentFont = {
            babelfontData: fontData,
            babelfontJson: JSON.stringify(fontData),
            fontModel: Font.fromData(fontData),
            syncJsonFromModel() {
                this.babelfontJson = this.fontModel.toJSONString();
            }
        };
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);

        window.patchSyncEngine = bridge;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.drawingData = getDrawingFromFontJson(
            currentFont.babelfontData,
            'a'
        );
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'a' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        let step = 'start';

        try {
            step = 'assert automatic layer';
            const adieresisDrawingModel = currentFont.fontModel
                .findGlyph('adieresis')
                .findDrawingById('layer-1');
            expect(adieresisDrawingModel.isAutomaticAlignedDrawing()).toBe(
                true
            );

            step = 'capture original adieresis placement';
            const originalAdieresisDrawing = getDrawingFromFontJson(
                currentFont.babelfontData,
                'adieresis'
            );
            const originalMarkTranslation = getComponentTranslation(
                originalAdieresisDrawing,
                'dieresiscomb'
            );

            step = 'move selected top anchor';
            expect(canvas.outlineEditor.moveSelectedAnchors(0, 80)).toBe(true);
            expect(canvas.outlineEditor._anchorAffectedGlyphNames).toEqual(
                new Set(['a', 'adieresis'])
            );

            step = 'read live adieresis placement';
            const liveAdieresisDrawing = currentFont.fontModel
                .findGlyph('adieresis')
                .findDrawingById('layer-1')
                .toJSON();
            const liveMarkTranslation = getComponentTranslation(
                liveAdieresisDrawing,
                'dieresiscomb'
            );
            expect(liveMarkTranslation).toEqual([150, 800]);
            expect(liveMarkTranslation).not.toEqual(originalMarkTranslation);

            step = 'rebuild and sync model json';
            canvas.outlineEditor._anchorAffectedGlyphNames =
                canvas.outlineEditor.rebuildAutomaticCompositesForCurrentEditedGlyph();
            currentFont.syncJsonFromModel();

            step = 'compute recomposition closure';
            const sourceTarget = [{ glyphName: 'a', layerId: 'layer-1' }];
            const closure = canvas.outlineEditor.computeRecompositionClosure({
                sourceTargets: sourceTarget,
                editKinds: new Set(['anchor']),
                scope: 'all'
            });
            const replayTargets =
                closure.allTargets.length > 0
                    ? closure.allTargets
                    : sourceTarget;

            step = 'commit current glyph to ydoc';
            canvas.outlineEditor.commitCanvasCopyEdit(
                'Drag anchor',
                undefined,
                undefined,
                null,
                {
                    changedDrawingTargets: replayTargets,
                    workerReplayTargets: replayTargets
                },
                {
                    editSource: 'mouse-drag-anchor',
                    changeSource: 'mouse-drag-anchor',
                    editType: null
                }
            );

            step = 'assert local committed adieresis placement';
            const committedAdieresisDrawing = getDrawingFromFontJson(
                currentFont.babelfontData,
                'adieresis'
            );
            expect(
                getComponentTranslation(
                    committedAdieresisDrawing,
                    'dieresiscomb'
                )
            ).toEqual(liveMarkTranslation);
            expect(
                getComponentTranslation(
                    committedAdieresisDrawing,
                    'dieresiscomb'
                )
            ).not.toEqual(originalMarkTranslation);

            step = 'assert ydoc committed adieresis placement';
            const yDocAdieresisDrawing = getDrawingFromFontJson(
                bridge.getFontJsonSnapshot(),
                'adieresis'
            );
            expect(
                getComponentTranslation(yDocAdieresisDrawing, 'dieresiscomb')
            ).toEqual(liveMarkTranslation);
            expect(
                getComponentTranslation(yDocAdieresisDrawing, 'dieresiscomb')
            ).not.toEqual(originalMarkTranslation);
        } catch (error) {
            throw new Error(
                `automatic adieresis anchor-drag regression failed during ${step}: ${error.message}`
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
        }
    });

    test('synces only direct layer JSON while preserving broader replay metadata', () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const syncDrawingSnapshotsFromJson = jest.fn();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                babelfontData: {
                    glyphs: [
                        {
                            name: 'a',
                            layers: [
                                {
                                    id: 'layer-1',
                                    width: 500,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'layer-1'
                                    },
                                    shapes: [],
                                    anchors: []
                                }
                            ]
                        },
                        {
                            name: 'adieresis',
                            layers: [
                                {
                                    id: 'layer-1',
                                    width: 610,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'layer-1'
                                    },
                                    shapes: [],
                                    anchors: []
                                }
                            ]
                        }
                    ]
                },
                fontModel: {
                    findGlyph: jest.fn((glyphName) =>
                        glyphName === 'a'
                            ? {
                                  findDrawingById: jest.fn((drawingId) =>
                                      drawingId === 'layer-1'
                                          ? {
                                                toJSON: jest.fn(() => ({
                                                    id: 'layer-1',
                                                    width: 500,
                                                    master: {
                                                        type: 'DefaultForMaster',
                                                        master: 'layer-1'
                                                    },
                                                    shapes: [],
                                                    anchors: []
                                                }))
                                            }
                                          : null
                                  )
                              }
                            : null
                    )
                }
            });

        window.patchSyncEngine = {
            syncDrawingSnapshotsFromJson,
            syncGlyphFromJson: jest.fn(),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'a' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            master: { type: 'DefaultForMaster', master: 'layer-1' },
            shapes: [],
            anchors: []
        };

        try {
            canvas.outlineEditor.commitCanvasCopyEdit(
                'Drag point',
                undefined,
                undefined,
                null,
                {
                    changedDrawingTargets: [
                        { glyphName: 'a', layerId: 'layer-1' }
                    ],
                    workerReplayTargets: [
                        { glyphName: 'a', layerId: 'layer-1' },
                        { glyphName: 'adieresis', layerId: 'layer-1' }
                    ]
                },
                {
                    editSource: 'mouse-drag-outline',
                    changeSource: 'mouse-drag-outline',
                    editType: null
                }
            );

            expect(syncDrawingSnapshotsFromJson).toHaveBeenCalledWith(
                [
                    expect.objectContaining({
                        glyphName: 'a',
                        layerId: 'layer-1',
                        drawingJson: expect.objectContaining({
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            shapes: [],
                            anchors: []
                        })
                    })
                ],
                'Drag point',
                undefined,
                undefined,
                null,
                [
                    { glyphName: 'a', layerId: 'layer-1' },
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                'mouse-drag-outline',
                'mouse-drag-outline',
                null
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
        }
    });

    test('toggle smooth preserves dependent changed-layer widening when metrics keys are affected', () => {
        const applyMetricsKeysToCurrentEditedDrawingSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'applyMetricsKeysToCurrentEditedDrawing'
            )
            .mockReturnValue({
                affectedGlyphNames: new Set(['a', 'adieresis'])
            });
        const syncKeyboardOutlineDrawingEditSpy = jest
            .spyOn(canvas.outlineEditor, 'syncKeyboardOutlineDrawingEdit')
            .mockImplementation(() => {});
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockImplementation(() => {});

        canvas.outlineEditor.drawingData = {
            width: 500,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'line', smooth: false },
                        { x: 50, y: 100, nodetype: 'curve', smooth: true },
                        { x: 100, y: 0, nodetype: 'line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: []
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'a' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');

        try {
            canvas.outlineEditor.togglePointSmoothSelection([
                { contourIndex: 0, nodeIndex: 1 }
            ]);

            expect(
                applyMetricsKeysToCurrentEditedDrawingSpy
            ).toHaveBeenCalledWith(false, {
                rebuildAutomaticComposites: true
            });
            expect(saveDrawingDataSpy).toHaveBeenCalledWith('keyboard-outline');
            expect(syncKeyboardOutlineDrawingEditSpy).toHaveBeenCalledWith(
                'Toggle smooth',
                {
                    affectedGlyphNames: new Set(['a', 'adieresis'])
                }
            );
        } finally {
            applyMetricsKeysToCurrentEditedDrawingSpy.mockRestore();
            syncKeyboardOutlineDrawingEditSpy.mockRestore();
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('keyboard outline commit syncs actual changed dependent layers without widening to metadata-only replay targets', () => {
        const originalPatchSyncEngine = window.patchSyncEngine;
        const syncDrawingsFromJson = jest.fn();
        const computeRecompositionClosureSpy = jest
            .spyOn(canvas.outlineEditor, 'computeRecompositionClosure')
            .mockReturnValue({
                allTargets: [
                    { glyphName: 'a', layerId: 'layer-1' },
                    { glyphName: 'adieresis', layerId: 'layer-1' },
                    { glyphName: 'agrave', layerId: 'layer-1' }
                ],
                recomposeTargets: [
                    { glyphName: 'adieresis', layerId: 'layer-1' }
                ],
                invalidateTargets: [
                    { glyphName: 'agrave', layerId: 'layer-1' }
                ],
                dependentTargets: [
                    { glyphName: 'adieresis', layerId: 'layer-1' },
                    { glyphName: 'agrave', layerId: 'layer-1' }
                ],
                affectedGlyphNames: new Set(['a', 'adieresis', 'agrave']),
                recomposeGlyphNames: new Set(['adieresis']),
                invalidateGlyphNames: new Set(['agrave'])
            });
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                babelfontData: {
                    glyphs: [
                        {
                            name: 'a',
                            layers: [
                                {
                                    id: 'layer-1',
                                    width: 500,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'layer-1'
                                    },
                                    shapes: [],
                                    anchors: []
                                }
                            ]
                        },
                        {
                            name: 'adieresis',
                            layers: [
                                {
                                    id: 'layer-1',
                                    width: 600,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'layer-1'
                                    },
                                    shapes: [],
                                    anchors: []
                                }
                            ]
                        },
                        {
                            name: 'agrave',
                            layers: [
                                {
                                    id: 'layer-1',
                                    width: 610,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'layer-1'
                                    },
                                    shapes: [],
                                    anchors: []
                                }
                            ]
                        }
                    ]
                },
                fontModel: {
                    glyphs: [
                        { name: 'a' },
                        { name: 'adieresis' },
                        { name: 'agrave' }
                    ],
                    findGlyph: jest.fn((glyphName) => ({
                        findDrawingById: jest.fn((drawingId) =>
                            drawingId === 'layer-1'
                                ? {
                                      id: 'layer-1',
                                      toJSON: jest.fn(() => ({
                                          id: 'layer-1',
                                          width:
                                              glyphName === 'a'
                                                  ? 500
                                                  : glyphName === 'adieresis'
                                                    ? 600
                                                    : 610,
                                          shapes: [],
                                          anchors: []
                                      }))
                                  }
                                : null
                        )
                    }))
                }
            });

        window.patchSyncEngine = {
            syncDrawingSnapshotsFromJson: syncDrawingsFromJson,
            syncGlyphFromJson: jest.fn(),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'a' }
        ]);
        canvas.getCurrentGlyphName = jest.fn(() => 'a');
        canvas.outlineEditor.drawingData = {
            id: 'layer-1',
            width: 500,
            master: { type: 'DefaultForMaster', master: 'layer-1' },
            shapes: [],
            anchors: []
        };

        try {
            canvas.outlineEditor.syncKeyboardOutlineDrawingEdit('Arrow key', {
                affectedGlyphNames: new Set(['a', 'adieresis'])
            });

            expect(syncDrawingsFromJson).toHaveBeenCalledWith(
                [
                    expect.objectContaining({
                        glyphName: 'a',
                        layerId: 'layer-1',
                        drawingJson: expect.objectContaining({
                            id: 'layer-1',
                            width: 500
                        })
                    }),
                    expect.objectContaining({
                        glyphName: 'adieresis',
                        layerId: 'layer-1',
                        drawingJson: expect.objectContaining({
                            id: 'layer-1',
                            width: 600
                        })
                    })
                ],
                'Arrow key',
                undefined,
                undefined,
                null,
                [
                    { glyphName: 'a', layerId: 'layer-1' },
                    { glyphName: 'adieresis', layerId: 'layer-1' },
                    { glyphName: 'agrave', layerId: 'layer-1' }
                ],
                'keyboard-outline',
                'keyboard-outline',
                null
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            computeRecompositionClosureSpy.mockRestore();
        }
    });
});

describe('GlyphCanvas component movement', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = {
            shapes: [
                { reference: 'A', transform: [1, 0, 0, 1, 100, 100] },
                { reference: 'A', transform: [1, 0, 0, 1, 200, 200] }
            ],
            anchors: []
        };
        canvas.outlineEditor.selectedComponents = [0];
        canvas.outlineEditor.saveDrawingData = jest.fn();
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('committed outline and anchor metadata stamp full compile (editType null)', () => {
        expect(
            canvas.outlineEditor.getCommittedCompileMetadata(
                'mouse-drag-outline'
            )
        ).toEqual({
            editSource: 'mouse-drag-outline',
            changeSource: 'mouse-drag-outline',
            editType: null
        });
        expect(
            canvas.outlineEditor.getCommittedCompileMetadata('keyboard-outline')
        ).toEqual({
            editSource: 'keyboard-outline',
            changeSource: 'keyboard-outline',
            editType: null
        });
        expect(
            canvas.outlineEditor.getCommittedCompileMetadata(
                'mouse-drag-anchor'
            )
        ).toEqual({
            editSource: 'mouse-drag-anchor',
            changeSource: 'mouse-drag-anchor',
            editType: null
        });
        expect(
            canvas.outlineEditor.getCommittedCompileMetadata('keyboard-anchor')
        ).toEqual({
            editSource: 'keyboard-anchor',
            changeSource: 'keyboard-anchor',
            editType: null
        });
        expect(
            canvas.outlineEditor.getCommittedCompileMetadata(
                'keyboard-sidebearing'
            )
        ).toEqual({
            editSource: 'keyboard-sidebearing',
            changeSource: 'keyboard-sidebearing',
            editType: null
        });
        expect(
            canvas.outlineEditor.getCommittedCompileMetadata('mouse-drag-guide')
        ).toEqual({
            editSource: 'mouse-drag-guide',
            changeSource: 'mouse-drag-guide',
            editType: 'guide'
        });
    });

    test('should move selected components by delta', () => {
        canvas.outlineEditor.moveSelectedComponents(10, 20);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].transform.translation[0]
        ).toBe(110);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].transform.translation[1]
        ).toBe(120);
    });

    test('should move multiple selected components', () => {
        canvas.outlineEditor.selectedComponents = [0, 1];
        canvas.outlineEditor.moveSelectedComponents(10, 20);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].transform.translation[0]
        ).toBe(110);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].transform.translation[1]
        ).toBe(120);
        expect(
            canvas.outlineEditor.drawingData.shapes[1].transform.translation[0]
        ).toBe(210);
        expect(
            canvas.outlineEditor.drawingData.shapes[1].transform.translation[1]
        ).toBe(220);
    });

    test('should not move components when none are selected', () => {
        canvas.outlineEditor.selectedComponents = [];
        canvas.outlineEditor.moveSelectedComponents(10, 20);
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[4]).toBe(
            100
        );
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[5]).toBe(
            100
        );
    });

    test('keyboard component nudges update geometry without immediately syncing', () => {
        const syncCurrentGlyphToYDocSpy = jest
            .spyOn(canvas.outlineEditor, '_syncCurrentGlyphToYDoc')
            .mockImplementation(() => {});

        try {
            const affectedGlyphNames =
                canvas.outlineEditor.moveSelectedComponents(10, 20);

            expect(canvas.outlineEditor.saveDrawingData).not.toHaveBeenCalled();
            expect(syncCurrentGlyphToYDocSpy).not.toHaveBeenCalled();
            expect(Array.from(affectedGlyphNames || [])).toEqual([]);
        } finally {
            syncCurrentGlyphToYDocSpy.mockRestore();
        }
    });

    test('keyboard component nudges mutate nested stacked layer, not root', () => {
        const nestedComponent = {
            reference: 'inner',
            transform: { translation: [40, 50] }
        };
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    reference: 'nestedBase',
                    transform: { translation: [0, 0] },
                    layerData: {
                        id: 'nested-layer',
                        shapes: [nestedComponent],
                        anchors: []
                    }
                }
            ],
            anchors: []
        };
        canvas.outlineEditor.glyphStack =
            'autoBase@root-layer>0:nestedBase@nested-layer';
        canvas.outlineEditor.selectedComponents = [0];
        jest.spyOn(
            canvas.outlineEditor,
            'isAutomaticComposedDrawing'
        ).mockReturnValue(false);

        canvas.outlineEditor.moveSelectedComponents(10, 20);

        expect(nestedComponent.transform.translation).toEqual([50, 70]);
        expect(
            canvas.outlineEditor.drawingData.shapes[0].transform.translation
        ).toEqual([0, 0]);
    });

    test('keyboard component nudges stay blocked on auto-composed nested layers', () => {
        const nestedComponent = {
            reference: 'inner',
            transform: { translation: [40, 50] }
        };
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    reference: 'nestedBase',
                    transform: { translation: [0, 0] },
                    layerData: {
                        id: 'nested-layer',
                        shapes: [nestedComponent],
                        anchors: []
                    }
                }
            ],
            anchors: []
        };
        canvas.outlineEditor.glyphStack =
            'autoBase@root-layer>0:nestedBase@nested-layer';
        canvas.outlineEditor.selectedComponents = [0];
        jest.spyOn(
            canvas.outlineEditor,
            'isAutomaticComposedDrawing'
        ).mockReturnValue(true);

        expect(canvas.outlineEditor.moveSelectedComponents(10, 20)).toBeNull();
        expect(nestedComponent.transform.translation).toEqual([40, 50]);
    });
});

// ==================== Point Type Toggle Tests ====================

// ==================== Mode Switching Tests ====================

describe('GlyphCanvas mode switching', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 1000, dx: 0, dy: 0, g: 0, cl: 0 }
        ];
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.currentGlyphName = 'A';
        // Mock fontManager
        window.fontManager = {
            getGlyphName: jest.fn(() => 'A'),
            fetchGlyphData: jest.fn(),
            setFormatSpecific: jest.fn()
        };
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should start in text edit mode', () => {
        expect(canvas.outlineEditor.active).toBe(false);
    });

    test('should exit glyph edit mode correctly', () => {
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.selectedDrawingId = 'layer1';
        canvas.outlineEditor.drawingData = { shapes: [], anchors: [] };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];

        canvas.exitGlyphEditMode();

        expect(canvas.outlineEditor.active).toBe(false);
        expect(canvas.textRunEditor.selectedGlyphIndex).toBe(-1);
        expect(canvas.outlineEditor.selectedDrawingId).toBe(null);
        expect(canvas.outlineEditor.drawingData).toBe(null);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
    });

    test('pressing T exits edit mode without inserting t into the text run', () => {
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.selectedDrawingId = 'layer1';
        canvas.outlineEditor.drawingData = { shapes: [], anchors: [] };
        canvas.textRunEditor.textBuffer = 'A';
        const insertText = jest.spyOn(canvas.textRunEditor, 'insertText');

        const event = new KeyboardEvent('keydown', {
            key: 't',
            code: 'KeyT',
            bubbles: true,
            cancelable: true
        });
        canvas.onKeyDown(event);

        expect(canvas.outlineEditor.active).toBe(false);
        expect(event.defaultPrevented).toBe(true);
        expect(insertText).not.toHaveBeenCalled();
        expect(canvas.textRunEditor.textBuffer).toBe('A');
    });

    test('should clear hover state when exiting glyph edit mode', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 0
        };
        canvas.outlineEditor.drawingData = { shapes: [], anchors: [] };

        canvas.exitGlyphEditMode();

        expect(canvas.outlineEditor.hoveredPointIndex).toBe(null);
    });

    test('should clear drag state when exiting glyph edit mode', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.drawingData = { shapes: [], anchors: [] };

        canvas.exitGlyphEditMode();

        expect(canvas.outlineEditor.isDraggingPoint).toBe(false);
    });

    test('should refresh the property panel when exiting glyph edit mode', () => {
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.drawingData = { shapes: [], anchors: [] };

        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});

        try {
            canvas.exitGlyphEditMode();

            expect(updatePropertyPanelSpy).toHaveBeenCalledTimes(1);
        } finally {
            updatePropertyPanelSpy.mockRestore();
        }
    });
});

// ==================== Viewport Tests ====================

describe('GlyphCanvas viewport management', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should handle wheel zoom correctly', () => {
        const initialScale = canvas.viewportManager.scale;
        const wheelEvent = new WheelEvent('wheel', {
            deltaY: -100,
            clientX: 100,
            clientY: 100
        });
        Object.defineProperty(wheelEvent, 'preventDefault', {
            value: jest.fn()
        });

        canvas.onWheel(wheelEvent);

        // Wheel event should have been handled (preventDefault called)
        expect(wheelEvent.preventDefault).toHaveBeenCalled();
    });

    test('should reset zoom and position', () => {
        const initialScale = canvas.initialScale;
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 100;
        canvas.viewportManager.panY = 200;

        canvas.resetZoomAndPosition();

        // resetZoomAndPosition uses animation, so it doesn't reset immediately
        // Just verify the method can be called without errors
        expect(canvas.viewportManager).toBeTruthy();
    });

    function syncViewportAnimation(canvas) {
        canvas.viewportManager.animateZoomAndPan = jest.fn(
            (scale, panX, panY, render, onComplete) => {
                canvas.viewportManager.scale = scale;
                canvas.viewportManager.panX = panX;
                canvas.viewportManager.panY = panY;
                render?.();
                onComplete?.();
            }
        );
    }

    test('edit Cmd+0 frames the glyph then 25% line overview if the camera did not move', () => {
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor._getGlyphPosition = jest.fn(() => ({
            xPosition: 100,
            xOffset: 0,
            yOffset: 0
        }));
        canvas.getTextModeVerticalMetricsBand = jest.fn(() => ({
            lowest: -300,
            highest: 1000
        }));
        canvas.getCanvasContentFrame = () => ({
            left: 0,
            top: 0,
            width: 800,
            height: 600
        });
        canvas.getCmdZeroViewportTarget = jest
            .fn()
            .mockReturnValue({ scale: 1.2, panX: 10, panY: 20 });
        syncViewportAnimation(canvas);

        canvas.handleCmdZeroFit();
        expect(canvas.viewportManager.scale).toBeCloseTo(1.2);
        expect(canvas.viewportManager.panX).toBeCloseTo(10);
        expect(canvas.viewportManager.panY).toBeCloseTo(20);

        canvas.handleCmdZeroFit();
        expect(canvas.viewportManager.scale).toBeCloseTo(0.25);
        expect(canvas.viewportManager.panY).toBeCloseTo(387.5, 5);
    });

    test('text Cmd+0 uses 25% line overview then fits the whole run', () => {
        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 200;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 400, dx: 0, dy: 0 }];
        canvas.getTextModeVerticalMetricsBand = jest.fn(() => ({
            lowest: -300,
            highest: 1000
        }));
        canvas.getCanvasContentFrame = () => ({
            left: 0,
            top: 0,
            width: 800,
            height: 600
        });
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 150;
        syncViewportAnimation(canvas);
        canvas.viewportManager.zoomToFitText = jest.fn(
            (_glyphs, _rect, _render, _margin, onComplete, _bounds, limits) => {
                onComplete?.();
                return limits;
            }
        );

        canvas.handleCmdZeroFit();
        expect(canvas.viewportManager.scale).toBeCloseTo(0.25);
        expect(canvas.viewportManager.zoomToFitText).not.toHaveBeenCalled();

        canvas.handleCmdZeroFit();
        expect(canvas.viewportManager.zoomToFitText).toHaveBeenCalledTimes(1);
        expect(canvas.viewportManager.zoomToFitText.mock.calls[0][6]).toEqual({
            min: 0.025,
            max: 0.15
        });

        canvas.handleCmdZeroFit();
        expect(canvas.viewportManager.zoomToFitText).toHaveBeenCalledTimes(1);
        expect(canvas.viewportManager.scale).toBeCloseTo(0.25);
    });

    test('Cmd+0 starts over after a pan', () => {
        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 0;
        canvas.getTextModeVerticalMetricsBand = jest.fn(() => ({
            lowest: -300,
            highest: 1000
        }));
        canvas.getCanvasContentFrame = () => ({
            left: 0,
            top: 0,
            width: 800,
            height: 600
        });
        syncViewportAnimation(canvas);
        canvas.viewportManager.zoomToFitText = jest.fn();

        canvas.handleCmdZeroFit();
        canvas.viewportManager.pan(20, 0);
        canvas.isDraggingCanvas = true;
        canvas.lastMouseX = 0;
        canvas.lastMouseY = 0;
        canvas.onMouseMove({
            clientX: 20,
            clientY: 0
        });
        canvas.viewportManager.zoomToFitText.mockClear();

        canvas.handleCmdZeroFit();
        expect(canvas.viewportManager.zoomToFitText).not.toHaveBeenCalled();
        expect(canvas.viewportManager.scale).toBeCloseTo(0.25);
    });
});

// ==================== Component Stack Tests ====================

describe('GlyphCanvas component editing stack', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should initialize with empty glyphStack', () => {
        expect(canvas.outlineEditor.glyphStack).toBe('');
    });

    test('preserves a feature-variation root while entering and exiting a nested component', async () => {
        const featureComponentDrawing = {
            id: 'S-layer',
            width: 500,
            shapes: []
        };
        canvas.outlineEditor.drawingData = {
            id: 'feature-root-layer',
            width: 500,
            shapes: [
                {
                    reference: 'A',
                    layerData: { id: 'A-layer', width: 500, shapes: [] }
                },
                {
                    reference: 'S',
                    layerData: featureComponentDrawing
                }
            ]
        };
        canvas.outlineEditor.glyphStack = 'dollar.feaVar.0@feature-root-layer';
        jest.spyOn(canvas, 'getCurrentGlyphName').mockReturnValue('dollar');
        jest.spyOn(canvas.outlineEditor, 'findMatchingDrawing').mockReturnValue(
            {
                id: 'S-layer'
            }
        );
        jest.spyOn(
            canvas.outlineEditor,
            'getCurrentDrawingModel'
        ).mockReturnValue(null);
        const fetchDrawingData = jest
            .spyOn(canvas.outlineEditor, 'fetchDrawingData')
            .mockResolvedValue();

        await canvas.outlineEditor.enterComponentEditing(1, true);

        expect(canvas.outlineEditor.glyphStack).toBe(
            'dollar.feaVar.0@feature-root-layer>1:S@S-layer'
        );
        expect(fetchDrawingData).toHaveBeenCalledWith(true);
        expect(canvas.outlineEditor.getCurrentDrawingDataFromStack()).toBe(
            featureComponentDrawing
        );

        expect(await canvas.outlineEditor.exitComponentEditing(true)).toBe(
            true
        );
        expect(canvas.outlineEditor.glyphStack).toBe(
            'dollar.feaVar.0@feature-root-layer'
        );
    });

    test('should exit component editing when not in component mode', async () => {
        const result = await canvas.outlineEditor.exitComponentEditing();
        expect(result).toBe(false);
        expect(canvas.outlineEditor.isEditingComponent()).toBe(false);
    });

    test('title-bar breadcrumb shows a BG badge on a background stack segment', () => {
        document.body.innerHTML = `
            <div id="view-editor">
                <div class="view-title-bar">
                    <div class="view-title-left"></div>
                </div>
            </div>
            <div id="test-container"></div>
        `;
        canvas.destroy();
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.glyphStack = 'b@master-layer.bg>0:a@master-layer';
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ glyphName: 'b' }];

        canvas.outlineEditor.updateEditorTitleBar();

        const chips = document.querySelectorAll('.editor-glyph-chip');
        expect(chips).toHaveLength(2);
        expect(chips[0].textContent).toContain('b');
        expect(
            chips[0].querySelector('.editor-glyph-bg-badge').textContent
        ).toBe('BG');
        expect(chips[1].textContent).toContain('a');
        expect(chips[1].querySelector('.editor-glyph-bg-badge')).toBeNull();
        const liveRefWarning = chips[1].querySelector(
            '.editor-glyph-live-ref-warning'
        );
        expect(liveRefWarning).not.toBeNull();
        expect(liveRefWarning.textContent).toBe('warning');
        expect(liveRefWarning.title).toBe(
            'This is a live reference. Editing it will alter the referenced main glyph.'
        );
        expect(
            chips[0].querySelector('.editor-glyph-live-ref-warning')
        ).toBeNull();
    });

    test('title-bar breadcrumb omits live-reference warning for nested foreground components', () => {
        document.body.innerHTML = `
            <div id="view-editor">
                <div class="view-title-bar">
                    <div class="view-title-left"></div>
                </div>
            </div>
            <div id="test-container"></div>
        `;
        canvas.destroy();
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.glyphStack = 'b@master-layer>0:a@master-layer';
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ glyphName: 'b' }];

        canvas.outlineEditor.updateEditorTitleBar();

        const chips = document.querySelectorAll('.editor-glyph-chip');
        expect(chips).toHaveLength(2);
        expect(
            document.querySelector('.editor-glyph-live-ref-warning')
        ).toBeNull();
    });

    test('rebuilding glyph stack refreshes the BG badge in the title bar', () => {
        document.body.innerHTML = `
            <div id="view-editor">
                <div class="view-title-bar">
                    <div class="view-title-left"></div>
                </div>
            </div>
            <div id="test-container"></div>
        `;
        canvas.destroy();
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.glyphStack = 'b@master-layer';
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ glyphName: 'b' }];

        canvas.outlineEditor.updateEditorTitleBar();
        expect(document.querySelector('.editor-glyph-bg-badge')).toBeNull();

        canvas.outlineEditor.rebuildGlyphStackWithNewDrawing('master-layer.bg');

        expect(canvas.outlineEditor.glyphStack).toBe('b@master-layer.bg');
        expect(
            document.querySelector('.editor-glyph-bg-badge').textContent
        ).toBe('BG');

        canvas.outlineEditor.rebuildGlyphStackWithNewDrawing('master-layer');

        expect(canvas.outlineEditor.glyphStack).toBe('b@master-layer');
        expect(document.querySelector('.editor-glyph-bg-badge')).toBeNull();
    });
});

// ==================== Cursor Tests ====================

describe('GlyphCanvas cursor management', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should show cursor when canvas is focused', () => {
        canvas.onFocus();
        expect(canvas.isFocused).toBe(true);
    });

    test('should hide cursor when canvas loses focus', () => {
        jest.useFakeTimers();
        canvas.isFocused = true;
        canvas.onBlur();

        // Blur is intentionally delayed to avoid flicker
        expect(canvas.isFocused).toBe(true);
        jest.advanceTimersByTime(100);

        expect(canvas.isFocused).toBe(false);
        jest.useRealTimers();
    });
});

describe('GlyphCanvas panToCursor', () => {
    let canvas;

    function mockCanvasRect(width = 1000, height = 800) {
        canvas.canvas.getBoundingClientRect = () => ({
            width,
            height,
            top: 0,
            left: 0,
            right: width,
            bottom: height,
            x: 0,
            y: 0,
            toJSON() {}
        });
    }

    function setRun(glyphs, cursorX) {
        let x = 0;
        canvas.textRunEditor.shapedGlyphs = glyphs.map((width, index) => ({
            ax: width,
            dx: 0,
            dy: 0,
            ay: 0,
            cl: index,
            g: index + 1
        }));
        canvas.textRunEditor.clusterMap = glyphs.map((width, index) => {
            const cluster = {
                glyphIndex: index,
                glyphCount: 1,
                start: index,
                end: index + 1,
                x,
                width,
                isRTL: false
            };
            x += width;
            return cluster;
        });
        canvas.textRunEditor.cursorX = cursorX;
    }

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = false;
        canvas.viewportManager.scale = 1;
        canvas.viewportManager.panX = 0;
        // Baseline caret (font y=0) maps to screen y=panY. Multiline keep-in-view
        // requires a 30px vertical margin, so park the caret mid-frame.
        canvas.viewportManager.panY = 400;
        canvas.viewportManager.animatePan = jest.fn();
        mockCanvasRect();
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('typing pans the caret to the right margin when it leaves the viewport', () => {
        setRun([100, 100], 2000);

        canvas.panToCursor(false);

        expect(canvas.viewportManager.animatePan).toHaveBeenCalledWith(
            1000 - 30 - 2000,
            400,
            expect.any(Function)
        );
    });

    test('backspace pans the last two glyphs into view when the caret is near the left edge', () => {
        setRun([80, 90], 170);
        canvas.viewportManager.panX = -150;

        canvas.panToCursor(true);

        expect(canvas.viewportManager.animatePan).toHaveBeenCalledWith(
            0,
            400,
            expect.any(Function)
        );
    });

    test('backspace caps the keep-in-view distance at one fifth of the viewport', () => {
        setRun([400, 400], 800);
        canvas.viewportManager.panX = -790;

        canvas.panToCursor(true);

        expect(canvas.viewportManager.animatePan).toHaveBeenCalledWith(
            200 - 800,
            400,
            expect.any(Function)
        );
    });

    test('backspace does not pan when the caret already has enough preceding-glyph room', () => {
        setRun([80, 90], 170);
        canvas.viewportManager.panX = 200;

        canvas.panToCursor(true);

        expect(canvas.viewportManager.animatePan).not.toHaveBeenCalled();
    });
});

describe('GlyphCanvas property panel', () => {
    let canvas;
    let currentFontSpy;

    function makePanelFont() {
        return Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'panelGlyph',
                    category: 'Base',
                    codepoints: [65],
                    format_specific: {
                        metric_right: '=globalKey'
                    },
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 450, y: 0, nodetype: 'Line' },
                                        { x: 450, y: 700, nodetype: 'Line' },
                                        { x: 50, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            format_specific: {
                                'com.schriftgestalt.Glyphs.metricRight': '=+20'
                            },
                            shapes: [
                                {
                                    reference: 'baseComponent',
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-3',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'baseComponent',
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'baseComponent',
                    category: 'Base',
                    codepoints: [66],
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Panel Test' }
            },
            note: '',
            date: '2026-03-18',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
    }

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: makePanelFont(),
                isCloudBacked: () => false,
                documentState: { changeVersion: 0, isUnsaved: false },
                markDirty: jest.fn()
            });
        canvas.getCurrentGlyphName = jest.fn(() => 'panelGlyph');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
    });

    afterEach(() => {
        currentFontSpy.mockRestore();
        canvas.destroy();
    });

    test('shows sidebearing controls when no object is selected', () => {
        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        const values = document.querySelectorAll('.glyph-property-value');
        const widthDisplay = document.querySelector(
            '.glyph-property-display-value'
        );

        expect(inputs).toHaveLength(2);
        expect(values).toHaveLength(2);
        expect(widthDisplay.textContent).toBe('500');
        expect(inputs[0].value).toBe('50');
        expect(inputs[1].value).toBe('=globalKey');
    });

    test('updates property panel after layer switch', () => {
        canvas.outlineEditor.selectedDrawingId = 'layer-2';
        canvas.updatePropertyPanel();

        let inputs = document.querySelectorAll('.glyph-property-input');
        expect(inputs[1].value).toBe('==+20');

        let values = document.querySelectorAll('.glyph-property-value');
        let widthDisplay = document.querySelector(
            '.glyph-property-display-value'
        );
        const glyph = fontManager.currentFont.fontModel.findGlyph('panelGlyph');
        let selectedDrawing = glyph.drawings.find(
            (drawing) => drawing.id === 'layer-2'
        );
        expect(values[1].textContent).toBe(
            String(selectedDrawing.resolveMetricsKey('right').value)
        );
        expect(widthDisplay.textContent).toBe('500');

        canvas.outlineEditor.selectedDrawingId = 'layer-3';
        canvas.updatePropertyPanel();

        inputs = document.querySelectorAll('.glyph-property-input');
        expect(inputs[1].value).toBe('=globalKey');

        values = document.querySelectorAll('.glyph-property-value');
        widthDisplay = document.querySelector('.glyph-property-display-value');
        selectedDrawing = glyph.drawings.find(
            (drawing) => drawing.id === 'layer-3'
        );
        expect(selectedDrawing.resolveMetricsKey('right').value).toBeNull();
        expect(values[1].textContent).toBe(String(selectedDrawing.rsb));
        expect(widthDisplay.textContent).toBe('500');
    });

    test('shows auto placeholder for automatic layer without explicit key', () => {
        canvas.outlineEditor.selectedDrawingId = 'layer-3';
        const glyph = fontManager.currentFont.fontModel.findGlyph('panelGlyph');
        glyph.rightMetricsKey = undefined;

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        expect(inputs[1].value).toBe('');
        expect(inputs[1].getAttribute('placeholder')).toBe('=+0 or ==+0');
    });

    test('shows sidebearing values for the active nested glyph in glyphStack', () => {
        canvas.outlineEditor.glyphStack =
            'panelGlyph@layer-1 / baseComponent@layer-1';
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'panelGlyph', layerId: 'layer-1' },
            { glyphName: 'baseComponent', layerId: 'layer-1' }
        ]);

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        const values = document.querySelectorAll('.glyph-property-value');

        expect(inputs[0].value).toBe('100');
        expect(inputs[1].value).toBe('100');
        expect(values[0].textContent).toBe('100');
        expect(values[1].textContent).toBe('100');
    });

    test('shows name, position, angle, and global controls for a selected layer guide', () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addGuide({ x: 80, y: 120, angle: 15 }, 'baseline');
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };

        canvas.updatePropertyPanel();

        const nameInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-name"]'
        );
        const xInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-x"]'
        );
        const yInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-y"]'
        );
        const angleInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-angle"]'
        );
        const globalInput = document.querySelector(
            '.glyph-component-property-checkbox-input[data-property-field="guide-global"]'
        );

        expect(nameInput).not.toBeNull();
        expect(nameInput.value).toBe('baseline');
        expect(xInput.value).toBe('80');
        expect(yInput.value).toBe('120');
        expect(angleInput.value).toBe('15');
        expect(globalInput.checked).toBe(false);
        expect(
            document.querySelectorAll('[data-sidebearing-side]')
        ).toHaveLength(0);
    });

    test('shows global checked for a selected master guide', () => {
        const station = fontManager.currentFont.fontModel.stations[0];
        station.addGuide({ x: 0, y: 700, angle: 0 }, 'capHeight');
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'station',
            index: 0
        };

        canvas.updatePropertyPanel();

        const nameInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-name"]'
        );
        const globalInput = document.querySelector(
            '.glyph-component-property-checkbox-input[data-property-field="guide-global"]'
        );

        expect(nameInput.value).toBe('capHeight');
        expect(globalInput.checked).toBe(true);
    });

    test('commits selected guide name, position, and angle from the property panel', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addGuide({ x: 80, y: 120, angle: 15 }, 'baseline');
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.updatePropertyPanel();

        const nameInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-name"]'
        );
        nameInput.value = 'xHeight';
        nameInput.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const xInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-x"]'
        );
        xInput.value = '100';
        xInput.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const angleInput = document.querySelector(
            '.glyph-property-input[data-property-field="guide-angle"]'
        );
        angleInput.value = '90';
        angleInput.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(drawing.guides[0].name).toBe('xHeight');
        expect(drawing.guides[0].pos.x).toBe(100);
        expect(drawing.guides[0].pos.y).toBe(120);
        expect(drawing.guides[0].pos.angle).toBe(90);
    });

    test('toggles guide between layer and master via Global checkbox', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        const station = fontManager.currentFont.fontModel.stations[0];
        drawing.addGuide({ x: 80, y: 120, angle: 15 }, 'baseline');
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();

        canvas.updatePropertyPanel();
        const globalInput = document.querySelector(
            '.glyph-component-property-checkbox-input[data-property-field="guide-global"]'
        );
        globalInput.checked = true;
        globalInput.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(drawing.guides).toHaveLength(0);
        expect(station.guides).toHaveLength(1);
        expect(station.guides[0].name).toBe('baseline');
        expect(station.guides[0].pos.x).toBe(80);
        expect(canvas.outlineEditor.selectedGuideHandle).toEqual({
            scope: 'station',
            index: 0
        });

        const globalInputAfter = document.querySelector(
            '.glyph-component-property-checkbox-input[data-property-field="guide-global"]'
        );
        expect(globalInputAfter.checked).toBe(true);

        globalInputAfter.checked = false;
        globalInputAfter.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(station.guides).toHaveLength(0);
        expect(drawing.guides).toHaveLength(1);
        expect(drawing.guides[0].name).toBe('baseline');
        expect(canvas.outlineEditor.selectedGuideHandle).toEqual({
            scope: 'drawing',
            index: 0
        });
    });

    test('shows name and position controls for a selected anchor', () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addAnchor(120, 640, 'top');
        canvas.outlineEditor.selectedAnchors = [0];

        canvas.updatePropertyPanel();

        const nameInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-name"]'
        );
        const xInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-x"]'
        );
        const yInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-y"]'
        );

        expect(nameInput).not.toBeNull();
        expect(nameInput.value).toBe('top');
        expect(xInput.value).toBe('120');
        expect(yInput.value).toBe('640');
        expect(
            document.querySelectorAll('[data-sidebearing-side]')
        ).toHaveLength(0);
    });

    test('shows shared position controls without name for multiple selected anchors', () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addAnchor(120, 640, 'top');
        drawing.addAnchor(120, 0, 'bottom');
        canvas.outlineEditor.selectedAnchors = [0, 1];

        canvas.updatePropertyPanel();

        expect(
            document.querySelector(
                '.glyph-property-input[data-property-field="anchor-name"]'
            )
        ).toBeNull();

        const xInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-x"]'
        );
        const yInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-y"]'
        );
        expect(xInput.value).toBe('120');
        expect(yInput.value).toBe('');
        expect(yInput.placeholder).toBe('Multiple values');
    });

    test('rejects renaming an anchor to an existing name', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addAnchor(120, 640, 'top');
        drawing.addAnchor(120, 0, 'bottom');
        canvas.outlineEditor.selectedAnchors = [0];
        jest.spyOn(
            canvas.outlineEditor,
            'prepareAnchorStructuralChange'
        ).mockReturnValue(true);
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        const alertSpy = jest
            .spyOn(window, 'alert')
            .mockImplementation(() => {});

        canvas.updatePropertyPanel();
        const nameInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-name"]'
        );
        nameInput.value = 'bottom';
        nameInput.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(alertSpy).toHaveBeenCalled();
        expect(drawing.anchors[0].name).toBe('top');
        expect(
            document.querySelector(
                '.glyph-property-input[data-property-field="anchor-name"]'
            ).value
        ).toBe('top');

        alertSpy.mockRestore();
    });

    test('commits selected anchor position from the property panel', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addAnchor(120, 640, 'top');
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        jest.spyOn(fontManager, 'setEditingCompileContext').mockImplementation(
            () => {}
        );
        canvas.updatePropertyPanel();
        const xInput = document.querySelector(
            '.glyph-property-input[data-property-field="anchor-x"]'
        );
        xInput.value = '150';
        xInput.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(drawing.anchors[0].x).toBe(150);
        expect(drawing.anchors[0].y).toBe(640);
    });

    test('adds an anchor at the cursor position from the context-menu flow', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        jest.spyOn(
            canvas.outlineEditor,
            'prepareAnchorStructuralChange'
        ).mockReturnValue(true);
        jest.spyOn(fontManager, 'setEditingCompileContext').mockImplementation(
            () => {}
        );
        const promptSpy = jest.spyOn(window, 'prompt').mockReturnValue('top');

        await canvas.openAddAnchorDialogAt({ x: 250, y: 700 });

        expect(promptSpy).toHaveBeenCalled();
        expect(drawing.anchors).toHaveLength(1);
        expect(drawing.anchors[0].name).toBe('top');
        expect(drawing.anchors[0].x).toBe(250);
        expect(drawing.anchors[0].y).toBe(700);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);

        promptSpy.mockRestore();
    });

    test('rounds anchor placement coordinates to integers on create', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        const prepareSpy = jest
            .spyOn(canvas.outlineEditor, 'prepareAnchorStructuralChange')
            .mockReturnValue(true);
        const compileContextSpy = jest
            .spyOn(fontManager, 'setEditingCompileContext')
            .mockImplementation(() => {});
        const promptSpy = jest.spyOn(window, 'prompt').mockReturnValue('top');

        await canvas.openAddAnchorDialogAt({ x: 250.6, y: 699.4 });

        expect(drawing.anchors[0].x).toBe(251);
        expect(drawing.anchors[0].y).toBe(699);

        promptSpy.mockRestore();
        prepareSpy.mockRestore();
        compileContextSpy.mockRestore();
    });

    test('adds a local unnamed guideline at the cursor position from the context-menu flow', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        canvas.outlineEditor.fetchDrawingData = jest.fn().mockResolvedValue();
        canvas.outlineEditor.guidelinesVisible = false;
        const setVisibleSpy = jest.spyOn(
            canvas.outlineEditor,
            'setGuidelinesVisible'
        );
        await canvas.addGuideAtPosition({ x: 250.6, y: 700.4 });

        expect(drawing.guides).toHaveLength(1);
        expect(drawing.guides[0].name).toBeUndefined();
        expect(drawing.guides[0].pos.x).toBe(251);
        expect(drawing.guides[0].pos.y).toBe(700);
        expect(drawing.guides[0].pos.angle).toBe(0);
        expect(canvas.outlineEditor.selectedGuideHandle).toEqual({
            scope: 'drawing',
            index: 0
        });
        expect(setVisibleSpy).toHaveBeenCalledWith(true);
        expect(
            document.querySelector(
                '.glyph-property-input[data-property-field="guide-x"]'
            ).value
        ).toBe('251');
    });

    test('context menu offers Add guideline for editable layers', () => {
        canvas.outlineEditor.getCurrentDrawingModel = jest.fn(() => ({
            is_background: false
        }));
        canvas.outlineEditor.getCurrentDrawingDataFromStack = jest.fn(() => ({
            isInterpolated: false
        }));

        const html = canvas.outlineEditor.buildCanvasContextMenuHtml(null);

        expect(html).toContain('data-action="add-guideline"');
        expect(html).toContain('Add guideline');
    });

    test('context menu offers Add component on background layers', () => {
        canvas.outlineEditor.getCurrentDrawingModel = jest.fn(() => ({
            is_background: true
        }));
        canvas.outlineEditor.getCurrentDrawingDataFromStack = jest.fn(() => ({
            isInterpolated: false
        }));

        const html = canvas.outlineEditor.buildCanvasContextMenuHtml(null);

        expect(html).toContain('data-action="add-component"');
        expect(html).not.toContain('data-action="add-anchor"');
        expect(html).not.toContain('data-action="add-guideline"');
    });

    test('context menu offers Decompose when the target is a component', () => {
        canvas.outlineEditor.getCurrentDrawingModel = jest.fn(() => ({
            is_background: false
        }));
        canvas.outlineEditor.getCurrentDrawingDataFromStack = jest.fn(() => ({
            isInterpolated: false
        }));

        const html = canvas.outlineEditor.buildCanvasContextMenuHtml({
            shapeIndex: 0,
            pathIndex: null,
            nodeIndex: null,
            onCurveOrdinal: null,
            nodeType: null,
            intendedPoint: { x: 0, y: 0 },
            canSetStartNode: false,
            isComponent: true
        });

        expect(html).toContain('data-action="decompose-component"');
        expect(html).toContain('Decompose');
        expect(html).not.toContain('data-action="reverse-path-direction"');
    });

    test('context menu nests z-order actions in Arrange', () => {
        canvas.outlineEditor.canReorderSelectedShapes = jest.fn(() => true);

        const html = canvas.outlineEditor.buildCanvasContextMenuHtml(null);

        expect(html).toContain('>Arrange</span>');
        expect(html).toContain('has-submenu');
        expect(html).toContain('plugin-menu-submenu');
        expect(html).toContain('plugin-menu-chevron');
        expect(html).not.toContain('toolbar-menu-submenu');
        expect(html).toContain('data-action="bring-to-front"');
        expect(html).toContain('data-action="bring-forward"');
        expect(html).toContain('data-action="send-backward"');
        expect(html).toContain('data-action="send-to-back"');
        expect(html).not.toContain('plugin-menu-shortcut');
    });

    test('rejects adding an anchor when the name already exists', async () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.addAnchor(10, 10, 'top');
        const promptSpy = jest.spyOn(window, 'prompt').mockReturnValue('top');
        const alertSpy = jest
            .spyOn(window, 'alert')
            .mockImplementation(() => {});

        await canvas.openAddAnchorDialogAt({ x: 250, y: 700 });

        expect(alertSpy).toHaveBeenCalled();
        expect(drawing.anchors).toHaveLength(1);

        promptSpy.mockRestore();
        alertSpy.mockRestore();
    });

    test('marks invalid formulas in red', () => {
        const drawing =
            fontManager.currentFont.fontModel.findGlyph('panelGlyph')
                .drawings[0];
        drawing.rightMetricsKey = '==missingGlyph';

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        expect(inputs[1].classList.contains('invalid')).toBe(true);
    });

    test('ArrowUp increments the left sidebearing field by 1', async () => {
        const commitSpy = jest
            .spyOn(canvas, 'commitPropertyPanelValue')
            .mockResolvedValue();

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        const leftInput = inputs[0];
        leftInput.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowUp',
                bubbles: true
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(commitSpy).toHaveBeenCalledWith('left', '51');

        commitSpy.mockRestore();
    });

    test('modifier keys scale sidebearing field arrow increments', async () => {
        const commitSpy = jest
            .spyOn(canvas, 'commitPropertyPanelValue')
            .mockResolvedValue();

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        const leftInput = inputs[0];
        const rightInput = inputs[1];

        leftInput.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                shiftKey: true,
                bubbles: true
            })
        );
        rightInput.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowUp',
                metaKey: true,
                bubbles: true
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(commitSpy).toHaveBeenNthCalledWith(1, 'left', '40');
        expect(commitSpy).toHaveBeenNthCalledWith(2, 'right', '150');

        commitSpy.mockRestore();
    });

    test('restores canvas focus when a sidebearing field blurs', async () => {
        const restoreFocusSpy = jest
            .spyOn(canvas.outlineEditor, 'restoreFocus')
            .mockImplementation(() => {});

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        const leftInput = inputs[0];
        leftInput.dispatchEvent(new FocusEvent('blur'));

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(restoreFocusSpy).toHaveBeenCalled();

        restoreFocusSpy.mockRestore();
    });

    test('restores canvas focus when Enter commits a sidebearing field', async () => {
        const restoreFocusSpy = jest
            .spyOn(canvas.outlineEditor, 'restoreFocus')
            .mockImplementation(() => {});
        const commitSpy = jest
            .spyOn(canvas, 'commitPropertyPanelValue')
            .mockResolvedValue();

        canvas.updatePropertyPanel();

        const inputs = document.querySelectorAll('.glyph-property-input');
        const leftInput = inputs[0];
        leftInput.focus();
        leftInput.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Enter',
                bubbles: true
            })
        );

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(commitSpy).toHaveBeenCalledWith('left', leftInput.value);
        expect(restoreFocusSpy).toHaveBeenCalled();

        commitSpy.mockRestore();
        restoreFocusSpy.mockRestore();
    });

    test('Escape returns focus to canvas before outline escape handling', () => {
        const restoreFocusSpy = jest
            .spyOn(canvas.outlineEditor, 'restoreFocus')
            .mockImplementation(() => {});
        const outlineEscapeSpy = jest
            .spyOn(canvas.outlineEditor, 'onEscapeKey')
            .mockImplementation(() => {});

        canvas.updatePropertyPanel();

        const leftInput = document.querySelector(
            '.glyph-property-input[data-sidebearing-side="left"]'
        );
        leftInput.focus();
        leftInput.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
                cancelable: true
            })
        );

        expect(restoreFocusSpy).toHaveBeenCalled();
        expect(outlineEscapeSpy).not.toHaveBeenCalled();

        outlineEscapeSpy.mockRestore();
        restoreFocusSpy.mockRestore();
    });

    test('routes sidebearing input undo through app undo', () => {
        const previousRunBridgeUndoRedo = window.runBridgeUndoRedo;
        window.runBridgeUndoRedo = jest.fn().mockResolvedValue(undefined);
        canvas.outlineEditor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'panelGlyph' }
        ]);

        canvas.updatePropertyPanel();

        const leftInput = document.querySelector(
            '.glyph-property-input[data-sidebearing-side="left"]'
        );
        leftInput.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'z',
                metaKey: true,
                bubbles: true
            })
        );

        expect(window.runBridgeUndoRedo).toHaveBeenCalledWith(
            'undo',
            'panelGlyph',
            'panelGlyph',
            'layer-1',
            null,
            'font'
        );

        window.runBridgeUndoRedo = previousRunBridgeUndoRedo;
    });

    test('does not restore canvas focus when another text input stays active', async () => {
        const restoreFocusSpy = jest
            .spyOn(canvas.outlineEditor, 'restoreFocus')
            .mockImplementation(() => {});

        canvas.updatePropertyPanel();

        const oldInput = document.querySelectorAll('.glyph-property-input')[0];

        canvas.updatePropertyPanel();

        const replacementInput = document.querySelectorAll(
            '.glyph-property-input'
        )[0];
        replacementInput.focus();
        oldInput.dispatchEvent(new FocusEvent('blur'));

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(document.activeElement).toBe(replacementInput);
        expect(restoreFocusSpy).not.toHaveBeenCalled();

        restoreFocusSpy.mockRestore();
    });

    test('preserves the active sidebearing input across property panel rerenders', () => {
        canvas.updatePropertyPanel();

        const originalInput = document.querySelector(
            '.glyph-property-input[data-sidebearing-side="left"]'
        );
        originalInput.focus();
        originalInput.setSelectionRange(1, 1);

        canvas.updatePropertyPanel();

        const replacementInput = document.querySelector(
            '.glyph-property-input[data-sidebearing-side="left"]'
        );

        expect(document.activeElement).toBe(replacementInput);
        expect(replacementInput.selectionStart).toBe(1);
        expect(replacementInput.selectionEnd).toBe(1);
    });
});

describe('Text-mode kerning property panel', () => {
    let canvas;
    let currentFontSpy;
    let currentFont;
    let fontModel;
    let originalPatchSyncEngine;
    let originalWindowGlyphCanvas;

    const makeKerningFont = ({ includeSecondStation = false } = {}) =>
        Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {
                        ascender: 800,
                        descender: -200,
                        WinDescent: 200
                    },
                    kerning: {
                        'A:@VSecond': -40,
                        '@AFirst:@VSecond': -120
                    }
                },
                ...(includeSecondStation
                    ? [
                          {
                              id: 'master-2',
                              name: { en: 'Bold' },
                              location: {},
                              guides: [],
                              metrics: {
                                  ascender: 800,
                                  descender: -200,
                                  WinDescent: 200
                              },
                              kerning: {
                                  'A:@VSecond': -90,
                                  '@AFirst:@VSecond': -140
                              },
                              kerning_rtl: {}
                          }
                      ]
                    : [])
            ],
            glyphs: [
                ...['beh-ar', 'alef-ar'].map((name, index) => ({
                    name,
                    category: 'Base',
                    exported: true,
                    codepoints: [index ? 0x0627 : 0x0628],
                    layers: [
                        {
                            id: `layer-${name}`,
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                })),
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-A',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        ...(includeSecondStation
                            ? [
                                  {
                                      id: 'layer-A-master-2',
                                      width: 500,
                                      master: {
                                          type: 'DefaultForMaster',
                                          master: 'master-2'
                                      },
                                      shapes: [],
                                      anchors: [],
                                      guides: []
                                  }
                              ]
                            : [])
                    ]
                },
                {
                    name: 'V',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-V',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        ...(includeSecondStation
                            ? [
                                  {
                                      id: 'layer-V-master-2',
                                      width: 500,
                                      master: {
                                          type: 'DefaultForMaster',
                                          master: 'master-2'
                                      },
                                      shapes: [],
                                      anchors: [],
                                      guides: []
                                  }
                              ]
                            : [])
                    ]
                }
            ],
            names: {
                family_name: { en: 'Kerning Panel Test' }
            },
            note: '',
            date: '2026-05-18',
            features: {},
            // Right-to-left pairs are Arabic: read from the right, beh-ar
            // (first) kerns with its left group and alef-ar (second) with its
            // right group.
            first_kern_groups: {
                AFirst: ['A'],
                ALEF: ['alef-ar']
            },
            second_kern_groups: {
                VSecond: ['V'],
                BEH: ['beh-ar']
            },
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

    const setTextRunState = ({ rtl = false, stationId = 'master-1' } = {}) => {
        const clusterMap = rtl
            ? [
                  {
                      glyphIndex: 0,
                      glyphCount: 1,
                      start: 0,
                      end: 1,
                      x: 120,
                      width: 40,
                      isRTL: true
                  },
                  {
                      glyphIndex: 1,
                      glyphCount: 1,
                      start: 1,
                      end: 2,
                      x: 60,
                      width: 50,
                      isRTL: true
                  }
              ]
            : [
                  {
                      glyphIndex: 0,
                      glyphCount: 1,
                      start: 0,
                      end: 1,
                      x: 0,
                      width: 40,
                      isRTL: false
                  },
                  {
                      glyphIndex: 1,
                      glyphCount: 1,
                      start: 1,
                      end: 2,
                      x: 60,
                      width: 50,
                      isRTL: false
                  }
              ];

        canvas.textRunEditor.cursorPosition = 1;
        canvas.textRunEditor.selectedStationId = stationId;
        canvas.textRunEditor.clusterMap = clusterMap;
        canvas.textRunEditor.glyphNameBuffer = rtl
            ? ['beh-ar', 'alef-ar']
            : ['A', 'V'];
        canvas.textRunEditor.textBuffer = rtl ? '\u0628\u0627' : 'AV';
        // Live kerning preview adjusts ax on these glyphs. Keep the hand-built
        // clusterMap stable so panel/overlay tests stay deterministic.
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 40, dx: 0, dy: 0, g: 0, cl: 0 },
            { ax: 50, dx: 0, dy: 0, g: 1, cl: 1 }
        ];
        canvas.textRunEditor.buildClusterMap = jest.fn();
        canvas.textRunEditor.findFirstGlyphAtClusterPosition = jest.fn(
            (clusterPos) => (clusterPos === 0 ? 0 : 1)
        );
        canvas.textRunEditor.findLastGlyphAtClusterPosition = jest.fn(
            (clusterPos) => (clusterPos === 0 ? 0 : 1)
        );
        canvas.textRunEditor.updateCursorVisualPosition();
    };

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        fontModel = makeKerningFont();
        currentFont = {
            fontModel,
            markDirty: jest.fn()
        };
        originalPatchSyncEngine = window.patchSyncEngine;
        originalWindowGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);
        canvas.outlineEditor.active = false;
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.render = jest.fn();
    });

    afterEach(() => {
        currentFontSpy.mockRestore();
        window.patchSyncEngine = originalPatchSyncEngine;
        window.glyphCanvas = originalWindowGlyphCanvas;
        canvas.destroy();
    });

    test('renders first-second pills in text mode while off-station', () => {
        setTextRunState({ stationId: null });

        canvas.updatePropertyPanel();

        const sideLabels = Array.from(
            document.querySelectorAll(
                '.glyph-kerning-side .glyph-property-control-label'
            )
        ).map((element) => element.textContent);
        const sides = document.querySelectorAll('.glyph-kerning-side');
        const firstPills = Array.from(
            sides[0].querySelectorAll('.glyph-kerning-pill')
        ).map(
            (element) =>
                element.querySelector('.glyph-kerning-pill-label')?.textContent
        );
        const secondPills = Array.from(
            sides[1].querySelectorAll('.glyph-kerning-pill')
        ).map(
            (element) =>
                element.querySelector('.glyph-kerning-pill-label')?.textContent
        );

        expect(sideLabels).toEqual(['First (RKG)', 'Second (LKG)']);
        expect(
            Array.from(
                document.querySelectorAll(
                    '.glyph-kerning-side .glyph-property-control-label'
                )
            ).map((element) => element.title)
        ).toEqual(['Right kerning group', 'Left kerning group']);
        expect(firstPills).toEqual(['A', '@AFirst']);
        expect(secondPills).toEqual(['V', '@VSecond']);
        expect(
            canvas.propertyPanel.classList.contains('glyph-kerning-groups-rtl')
        ).toBe(false);
        expect(
            document.querySelectorAll('.glyph-kerning-pill-remove')
        ).toHaveLength(2);
        expect(
            document.querySelectorAll(
                '.glyph-kerning-pill-remove .material-symbols-outlined'
            )
        ).toHaveLength(2);
        expect(
            document.querySelector('.glyph-kerning-center').textContent
        ).toContain('Select an exact station');
    });

    test('mirrors the kerning-group columns in RTL text mode, keeping each side its color', () => {
        setTextRunState({ rtl: true });

        canvas.updatePropertyPanel();

        expect(
            canvas.propertyPanel.classList.contains('glyph-kerning-groups-rtl')
        ).toBe(true);
        expect(
            canvas.propertyPanel.classList.contains(
                'glyph-kerning-groups-panel'
            )
        ).toBe(true);
        expect(
            Array.from(
                document.querySelectorAll(
                    '.glyph-kerning-side .glyph-property-control-label'
                )
            ).map((element) => element.textContent)
        ).toEqual(['Second (RKG)', 'First (LKG)']);
        expect(
            Array.from(
                document.querySelectorAll(
                    '.glyph-kerning-side .glyph-property-control-label'
                )
            ).map((element) => element.title)
        ).toEqual(['Right kerning group', 'Left kerning group']);
        // The left column is the left glyph (alef-ar, second when read from
        // the right) with its right group; the right column is beh-ar.
        expect(
            Array.from(document.querySelectorAll('.glyph-kerning-side')).map(
                (side) =>
                    Array.from(
                        side.querySelectorAll('.glyph-kerning-pill-label')
                    )
                        .map((label) => label.textContent)
                        .join(' ')
            )
        ).toEqual(['alef-ar @ALEF', 'beh-ar @BEH']);
    });

    test('hides the add placeholder when both sides already have a group', () => {
        setTextRunState();

        canvas.updatePropertyPanel();

        expect(
            document.querySelectorAll('.glyph-kerning-pill-add')
        ).toHaveLength(0);
        expect(
            document.querySelectorAll('.glyph-kerning-pill-placeholder')
        ).toHaveLength(0);
    });

    test('shows left and right kerning group chips for the current glyph in edit view', () => {
        const drawing = fontModel.findGlyph('A').drawings[0];
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = drawing.id;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.getCurrentEditingDrawingModel = jest.fn(() => drawing);

        canvas.updatePropertyPanel();

        const sides = document.querySelectorAll('.glyph-kerning-side');
        const sideLabels = Array.from(
            document.querySelectorAll(
                '.glyph-kerning-side .glyph-property-control-label'
            )
        ).map((element) => element.textContent);
        const startPills = Array.from(
            sides[0].querySelectorAll('.glyph-kerning-pill-label')
        ).map((element) => element.textContent);
        const endPills = Array.from(
            sides[1].querySelectorAll('.glyph-kerning-pill-label')
        ).map((element) => element.textContent);
        const addButtons = Array.from(
            document.querySelectorAll('.glyph-kerning-pill-add')
        );
        const placeholder = sides[0].querySelector(
            '.glyph-kerning-pill-placeholder'
        );

        expect(sideLabels).toEqual(['LKG', 'RKG']);
        expect(
            Array.from(
                document.querySelectorAll(
                    '.glyph-kerning-side .glyph-property-control-label'
                )
            ).map((element) => element.title)
        ).toEqual(['Left kerning group', 'Right kerning group']);
        expect(startPills).toEqual([]);
        expect(endPills).toEqual(['@AFirst']);
        expect(placeholder).not.toBeNull();
        expect(placeholder.textContent).toBe('+');
        expect(
            sides[1].querySelector('.glyph-kerning-pill-placeholder')
        ).toBeNull();
        expect(
            canvas.propertyPanel.classList.contains('glyph-kerning-groups-rtl')
        ).toBe(false);
        expect(addButtons).toHaveLength(0);
        expect(
            document.querySelector(
                '.glyph-property-input[data-sidebearing-side="left"]'
            )
        ).not.toBeNull();
        expect(
            sides[0].querySelector('.glyph-property-control-label').dataset
                .kerningSide
        ).toBe('second');
        expect(
            sides[1].querySelector('.glyph-property-control-label').dataset
                .kerningSide
        ).toBe('first');
    });

    test('blocks adding a second kerning group on the same side', () => {
        canvas['updateTextModeKerningGroupMembership'](
            'second',
            'V',
            'VOther',
            true
        );

        expect(fontModel.second_kern_groups.VSecond).toEqual(['V']);
        expect(fontModel.second_kern_groups.VOther).toBeUndefined();
    });

    test('shows a short message at direction boundaries', () => {
        canvas.textRunEditor.cursorPosition = 1;
        canvas.textRunEditor.selectedStationId = 'master-1';
        canvas.textRunEditor.clusterMap = [
            {
                glyphIndex: 0,
                glyphCount: 1,
                start: 0,
                end: 1,
                x: 0,
                width: 40,
                isRTL: false
            },
            {
                glyphIndex: 1,
                glyphCount: 1,
                start: 1,
                end: 2,
                x: 60,
                width: 50,
                isRTL: true
            }
        ];
        canvas.textRunEditor.glyphNameBuffer = ['A', 'V'];
        canvas.textRunEditor.findFirstGlyphAtClusterPosition = jest.fn(
            (clusterPos) => (clusterPos === 0 ? 0 : 1)
        );
        canvas.textRunEditor.findLastGlyphAtClusterPosition = jest.fn(
            (clusterPos) => (clusterPos === 0 ? 0 : 1)
        );

        canvas.updatePropertyPanel();

        expect(document.querySelectorAll('.glyph-kerning-side')).toHaveLength(
            0
        );
        expect(
            document.querySelector('.glyph-property-panel').textContent
        ).toContain('direction boundaries');
    });

    test('prefers a defined kerning pair and returns overlay for the active combination', () => {
        setTextRunState();
        canvas.textModeKerningSelection = {
            firstKey: '@AFirst',
            secondKey: 'V'
        };

        canvas.updatePropertyPanel();
        expect(canvas.textModeKerningSelection).toEqual({
            firstKey: 'A',
            secondKey: '@VSecond'
        });
        expect(
            document
                .querySelector(
                    '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="A"]'
                )
                ?.classList.contains('active')
        ).toBe(true);
        expect(
            document
                .querySelector(
                    '.glyph-kerning-pill[data-kerning-side="second"][data-kerning-key="@VSecond"]'
                )
                ?.classList.contains('active')
        ).toBe(true);
        expect(
            document.querySelector('.glyph-kerning-value-input')?.value
        ).toBe('-40');

        const overlay = canvas.getTextModeKerningOverlayState();
        expect(overlay).toMatchObject({
            minX: 60,
            maxX: 100,
            value: -40,
            topY: 800,
            bottomY: -200
        });
    });

    test('keeps an explicitly selected base chip active even when only the group pair is defined', () => {
        fontModel.stations[0].kerning = {
            '@AFirst:@VSecond': -120
        };
        setTextRunState();

        canvas.updatePropertyPanel();

        const glyphChip = document.querySelector(
            '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="A"]'
        );
        glyphChip.click();

        expect(canvas.textModeKerningSelection).toEqual({
            firstKey: 'A',
            secondKey: '@VSecond'
        });
        expect(
            document
                .querySelector(
                    '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="A"]'
                )
                ?.classList.contains('active')
        ).toBe(true);
        expect(
            document.querySelector('.glyph-kerning-value-input')?.value
        ).toBe('');
    });

    test('preselects group chips when no kerning pair is defined and groups exist', () => {
        fontModel.stations[0].kerning = {};
        setTextRunState();

        canvas.updatePropertyPanel();

        expect(canvas.textModeKerningSelection).toEqual({
            firstKey: '@AFirst',
            secondKey: '@VSecond'
        });
        expect(
            document
                .querySelector(
                    '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="@AFirst"]'
                )
                ?.classList.contains('active')
        ).toBe(true);
        expect(
            document
                .querySelector(
                    '.glyph-kerning-pill[data-kerning-side="second"][data-kerning-key="@VSecond"]'
                )
                ?.classList.contains('active')
        ).toBe(true);
    });

    test('returns a non-collapsed overlay when negative kerning closes the glyph gap', () => {
        setTextRunState();
        canvas.textRunEditor.clusterMap = [
            {
                glyphIndex: 0,
                glyphCount: 1,
                start: 0,
                end: 1,
                x: 0,
                width: 40,
                isRTL: false
            },
            {
                glyphIndex: 1,
                glyphCount: 1,
                start: 1,
                end: 2,
                x: 40,
                width: 50,
                isRTL: false
            }
        ];
        canvas.textRunEditor.updateCursorVisualPosition();

        canvas.updatePropertyPanel();

        const overlay = canvas.getTextModeKerningOverlayState();
        expect(overlay).toMatchObject({
            minX: 40,
            maxX: 80,
            value: -40,
            topY: 800,
            bottomY: -200
        });
    });

    test('returns focus to the canvas after selecting a kerning chip', () => {
        setTextRunState();

        canvas.updatePropertyPanel();

        const chip = document.querySelector(
            '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="A"]'
        );
        chip.click();

        expect(document.activeElement).toBe(canvas.canvas);
    });

    test('returns focus to the canvas after committing a kerning value', async () => {
        jest.useFakeTimers();
        const APP_SETTINGS = require('../js/settings').default;
        setTextRunState();

        try {
            canvas.updatePropertyPanel();

            const input = document.querySelector('.glyph-kerning-value-input');
            input.focus();
            input.value = '-55';
            input.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Enter',
                    bubbles: true
                })
            );
            await Promise.resolve();

            expect(document.activeElement).toBe(canvas.canvas);
            expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-55);
        } finally {
            jest.useRealTimers();
        }
    });

    test('committing an RTL kerning value records only that pair, flat on the master', async () => {
        jest.useFakeTimers();
        const APP_SETTINGS = require('../js/settings').default;
        const recordChange = jest.fn();
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange
        };
        setTextRunState({ rtl: true });
        canvas.textModeKerningSelection = {
            firstKey: '@BEH',
            secondKey: '@ALEF'
        };

        try {
            canvas.updatePropertyPanel();

            const input = document.querySelector('.glyph-kerning-value-input');
            input.focus();
            input.value = '-55';
            input.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Enter',
                    bubbles: true
                })
            );
            await Promise.resolve();
            await jest.advanceTimersByTimeAsync(
                APP_SETTINGS.KEYBOARD_PREVIEW_COMMIT_DEBOUNCE
            );

            expect(
                window.patchSyncEngine.beginTransaction
            ).toHaveBeenCalledWith(
                'Edit kerning pair',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-kerning-value',
                    compileEditType: 'kerning-value'
                })
            );
            expect(window.patchSyncEngine.endTransaction).toHaveBeenCalled();
            // One pair, like LTR: not the whole RTL table, and no
            // Glyphs-style copy in the font's format-specific data.
            expect(recordChange).toHaveBeenCalledTimes(1);
            expect(recordChange).toHaveBeenCalledWith(
                ['masters', 0, 'kerning_rtl'],
                '@BEH:@ALEF',
                undefined,
                -55
            );
            expect(fontModel.stations[0].kerning_rtl['@BEH:@ALEF']).toBe(-55);
            expect(
                fontModel.format_specific?.[
                    'com.schriftgestalt.Glyphs.kerningRTL'
                ]
            ).toBeUndefined();
            expect(canvas.pendingTextModeKerningCursorAnchor).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    test('LTR negative kerning keeps the cursor on the left edge of the kern distance', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState();
            fontModel.stations[0].kerning = {
                'A:@VSecond': -40
            };
            canvas.textModeKerningSelection = {
                firstKey: 'A',
                secondKey: '@VSecond'
            };

            // Default LTR junction (second.x) is the left edge of a negative span.
            canvas.textRunEditor.updateCursorVisualPosition();
            expect(canvas.textRunEditor.cursorX).toBe(60);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('LTR positive kerning keeps the cursor on the right edge of the kern distance', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState();
            fontModel.stations[0].kerning = {
                'A:@VSecond': 40
            };
            canvas.textModeKerningSelection = {
                firstKey: 'A',
                secondKey: '@VSecond'
            };

            canvas.textRunEditor.updateCursorVisualPosition();
            // second.x is the right edge of a positive span [20, 60].
            expect(canvas.textRunEditor.cursorX).toBe(60);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('RTL negative kerning keeps the cursor on the right edge of the kern distance', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState({ rtl: true });
            fontModel.stations[0].kerning_rtl = {
                '@BEH:@ALEF': -40
            };
            canvas.textModeKerningSelection = {
                firstKey: '@BEH',
                secondKey: '@ALEF'
            };

            // Default RTL junction (second right edge) is the right edge of a
            // negative span.
            canvas.textRunEditor.updateCursorVisualPosition();
            expect(canvas.textRunEditor.cursorX).toBe(110);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('RTL positive kerning keeps the default between-glyph cursor edge', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState({ rtl: true });
            fontModel.stations[0].kerning_rtl = {
                '@BEH:@ALEF': 40
            };
            canvas.textModeKerningSelection = {
                firstKey: '@BEH',
                secondKey: '@ALEF'
            };

            canvas.textRunEditor.updateCursorVisualPosition();
            // START of second RTL cluster → right edge = 60+50 = 110
            expect(canvas.textRunEditor.cursorX).toBe(110);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('RTL kerning reshape auto-pan keeps the right glyph screen X stationary', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState({ rtl: true });
            fontModel.stations[0].kerning_rtl = {
                '@BEH:@ALEF': -40
            };
            canvas.textModeKerningSelection = {
                firstKey: '@BEH',
                secondKey: '@ALEF'
            };
            canvas.viewportManager.scale = 2;
            canvas.viewportManager.panX = 100;

            canvas.textRunEditor.updateCursorVisualPosition();

            const beforeRightScreenX =
                canvas.viewportManager.fontToScreenCoordinates(120, 0).x;
            const beforeCursorScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    canvas.textRunEditor.cursorX,
                    0
                ).x;
            canvas.captureTextModeKerningPanAnchor();

            // Simulate reshape: whole run shifts left by 30 font units
            for (const cluster of canvas.textRunEditor.clusterMap) {
                cluster.x -= 30;
            }
            canvas.textRunEditor.updateCursorVisualPosition();
            canvas.applyTextModeKerningPanAdjustment();

            const afterRightScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    canvas.textRunEditor.clusterMap[0].x,
                    0
                ).x;
            const afterCursorScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    canvas.textRunEditor.cursorX,
                    0
                ).x;
            expect(afterRightScreenX).toBe(beforeRightScreenX);
            expect(canvas.viewportManager.panX).toBe(160);
            expect(afterCursorScreenX).toBe(beforeCursorScreenX);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('RTL kerning reshape auto-pan keeps the right glyph stationary when only it shifts', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState({ rtl: true });
            fontModel.stations[0].kerning_rtl = {
                '@BEH:@ALEF': -40
            };
            canvas.textModeKerningSelection = {
                firstKey: '@BEH',
                secondKey: '@ALEF'
            };
            canvas.viewportManager.scale = 2;
            canvas.viewportManager.panX = 100;
            canvas.textRunEditor.updateCursorVisualPosition();

            const leftCluster = canvas.textRunEditor.clusterMap[1];
            const rightCluster = canvas.textRunEditor.clusterMap[0];
            const beforeRightScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    rightCluster.x,
                    0
                ).x;
            const beforeLeftScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    leftCluster.x,
                    0
                ).x;

            canvas.captureTextModeKerningPanAnchor();
            // HarfBuzz-style: left stays in font space; right glyph shifts left
            // via dx (GPOS) without changing cluster.x.
            canvas.textRunEditor.shapedGlyphs[0].dx = -30;
            canvas.applyTextModeKerningPanAdjustment();

            const afterRightScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    rightCluster.x + canvas.textRunEditor.shapedGlyphs[0].dx,
                    0
                ).x;
            const afterLeftScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    leftCluster.x,
                    0
                ).x;
            expect(afterRightScreenX).toBe(beforeRightScreenX);
            expect(canvas.viewportManager.panX).toBe(160);
            expect(afterLeftScreenX).not.toBe(beforeLeftScreenX);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('LTR kerning pan keeps the left glyph screen X stationary, not the cursor', () => {
        const previousGlyphCanvas = window.glyphCanvas;
        window.glyphCanvas = canvas;
        try {
            setTextRunState();
            fontModel.stations[0].kerning = {
                'A:@VSecond': 40
            };
            canvas.textModeKerningSelection = {
                firstKey: 'A',
                secondKey: '@VSecond'
            };
            canvas.viewportManager.scale = 2;
            canvas.viewportManager.panX = 100;

            canvas.textRunEditor.updateCursorVisualPosition();

            const beforeLeftScreenX =
                canvas.viewportManager.fontToScreenCoordinates(0, 0).x;
            const beforeCursorScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    canvas.textRunEditor.cursorX,
                    0
                ).x;
            canvas.captureTextModeKerningPanAnchor();

            // Positive kerning: second glyph and caret move right; first stays.
            canvas.textRunEditor.clusterMap[1].x += 30;
            canvas.textRunEditor.updateCursorVisualPosition();
            canvas.applyTextModeKerningPanAdjustment();

            const afterLeftScreenX =
                canvas.viewportManager.fontToScreenCoordinates(0, 0).x;
            const afterCursorScreenX =
                canvas.viewportManager.fontToScreenCoordinates(
                    canvas.textRunEditor.cursorX,
                    0
                ).x;
            expect(afterLeftScreenX).toBe(beforeLeftScreenX);
            expect(canvas.viewportManager.panX).toBe(100);
            expect(afterCursorScreenX).not.toBe(beforeCursorScreenX);
        } finally {
            window.glyphCanvas = previousGlyphCanvas;
        }
    });

    test('RTL live kerning overlay grows left from the right-edge caret for negative values', () => {
        setTextRunState({ rtl: true });
        fontModel.stations[0].kerning_rtl = {
            '@BEH:@ALEF': -40
        };
        canvas.textModeKerningSelection = {
            firstKey: '@BEH',
            secondKey: '@ALEF'
        };
        canvas.textRunEditor.cursorX = 110;

        const overlay40 = canvas.getTextModeKerningOverlayState();
        expect(overlay40).toEqual(
            expect.objectContaining({
                minX: 70,
                maxX: 110,
                value: -40
            })
        );

        fontModel.stations[0].kerning_rtl['@BEH:@ALEF'] = -50;
        // Caret stays put until live nudge/reshape; overlay widens away left.
        expect(canvas.textRunEditor.cursorX).toBe(110);
        const overlay50 = canvas.getTextModeKerningOverlayState();
        expect(overlay50).toEqual(
            expect.objectContaining({
                minX: 60,
                maxX: 110,
                value: -50
            })
        );
    });

    test('RTL live kerning overlay grows right from the left-edge caret for positive values', () => {
        setTextRunState({ rtl: true });
        fontModel.stations[0].kerning_rtl = {
            '@BEH:@ALEF': 40
        };
        canvas.textModeKerningSelection = {
            firstKey: '@BEH',
            secondKey: '@ALEF'
        };
        canvas.textRunEditor.cursorX = 110;

        const overlay40 = canvas.getTextModeKerningOverlayState();
        expect(overlay40).toEqual(
            expect.objectContaining({
                minX: 110,
                maxX: 150,
                value: 40
            })
        );

        fontModel.stations[0].kerning_rtl['@BEH:@ALEF'] = 50;
        expect(canvas.textRunEditor.cursorX).toBe(110);
        const overlay50 = canvas.getTextModeKerningOverlayState();
        expect(overlay50).toEqual(
            expect.objectContaining({
                minX: 110,
                maxX: 160,
                value: 50
            })
        );
    });

    test('LTR live kerning overlay grows right from the left-edge caret for negative values', () => {
        setTextRunState();
        fontModel.stations[0].kerning = {
            'A:@VSecond': -40
        };
        canvas.textModeKerningSelection = {
            firstKey: 'A',
            secondKey: '@VSecond'
        };
        canvas.textRunEditor.cursorX = 60;

        const overlay40 = canvas.getTextModeKerningOverlayState();
        expect(overlay40).toEqual(
            expect.objectContaining({
                minX: 60,
                maxX: 100,
                value: -40
            })
        );

        fontModel.stations[0].kerning['A:@VSecond'] = -50;
        expect(canvas.textRunEditor.cursorX).toBe(60);
        const overlay50 = canvas.getTextModeKerningOverlayState();
        expect(overlay50).toEqual(
            expect.objectContaining({
                minX: 60,
                maxX: 110,
                value: -50
            })
        );
    });

    test('LTR live kerning overlay grows left from the right-edge caret for positive values', () => {
        setTextRunState();
        fontModel.stations[0].kerning = {
            'A:@VSecond': 40
        };
        canvas.textModeKerningSelection = {
            firstKey: 'A',
            secondKey: '@VSecond'
        };
        canvas.textRunEditor.cursorX = 60;

        const overlay40 = canvas.getTextModeKerningOverlayState();
        expect(overlay40).toEqual(
            expect.objectContaining({
                minX: 20,
                maxX: 60,
                value: 40
            })
        );

        fontModel.stations[0].kerning['A:@VSecond'] = 50;
        expect(canvas.textRunEditor.cursorX).toBe(60);
        const overlay50 = canvas.getTextModeKerningOverlayState();
        expect(overlay50).toEqual(
            expect.objectContaining({
                minX: 10,
                maxX: 60,
                value: 50
            })
        );
    });

    test('RTL kerning nudge shifts every glyph visually left of the caret', async () => {
        setTextRunState({ rtl: true });
        // Logical "H" + beh + alef: cursor between beh and alef. Visual left→right: H, alef, beh.
        // Everything left of the caret (H, alef) moves; beh stays.
        canvas.textRunEditor.clusterMap = [
            {
                glyphIndex: 2,
                glyphCount: 1,
                start: 0,
                end: 1,
                x: 0,
                width: 40,
                isRTL: false
            },
            {
                glyphIndex: 1,
                glyphCount: 1,
                start: 2,
                end: 3,
                x: 60,
                width: 50,
                isRTL: true
            },
            {
                glyphIndex: 0,
                glyphCount: 1,
                start: 1,
                end: 2,
                x: 120,
                width: 40,
                isRTL: true
            }
        ];
        canvas.textRunEditor.glyphNameBuffer = ['beh-ar', 'alef-ar', 'H'];
        canvas.textRunEditor.textBuffer = 'H\u0628\u0627';
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 40, dx: 0, dy: 0, g: 0, cl: 1 },
            { ax: 50, dx: 0, dy: 0, g: 1, cl: 2 },
            { ax: 40, dx: 0, dy: 0, g: 2, cl: 0 }
        ];
        canvas.textRunEditor.cursorPosition = 2;
        canvas.textRunEditor.findFirstGlyphAtClusterPosition = jest.fn(
            (clusterPos) => (clusterPos === 0 ? 2 : clusterPos === 1 ? 0 : 1)
        );
        canvas.textRunEditor.findLastGlyphAtClusterPosition = jest.fn(
            (clusterPos) => (clusterPos === 0 ? 2 : clusterPos === 1 ? 0 : 1)
        );
        fontModel.stations[0].kerning_rtl = {
            'beh-ar:alef-ar': -40
        };
        // Prefer glyph keys for this fixture (no group dependency).
        canvas.textModeKerningSelection = {
            firstKey: 'beh-ar',
            secondKey: 'alef-ar'
        };
        canvas.viewportManager.scale = 2;
        canvas.viewportManager.panX = 100;
        canvas.textRunEditor.updateCursorVisualPosition();

        const rightBeforeX = canvas.textRunEditor.clusterMap[2].x;
        const beforeCaret = canvas.textRunEditor.cursorX;
        expect(beforeCaret).toBe(110);

        await canvas.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowLeft',
                altKey: true
            })
        );

        // Written at once; the compiled font moves the glyphs, not a preview.
        expect(fontModel.stations[0].kerning_rtl['beh-ar:alef-ar']).toBe(-41);
        expect(canvas.textRunEditor.shapedGlyphs[1].dx || 0).toBe(0);
        expect(canvas.textRunEditor.clusterMap[2].x).toBe(rightBeforeX);
        expect(canvas.textRunEditor.cursorX).toBe(beforeCaret);
    });

    // The next kerning write waits for the compile of the previous one.
    const kerningCompileLands = async () => {
        canvas['textModeKerningWrites'].settle();
        // Writes also keep the live-edit pace.
        await new Promise((resolve) => setTimeout(resolve, 130));
    };

    test('alt arrow keys write text-mode kerning at once', async () => {
        setTextRunState();

        await canvas.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowLeft',
                altKey: true
            })
        );
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-41);
        // No faked advance: the compile that follows reshapes the text.
        expect(canvas.textRunEditor.shapedGlyphs[0].ax).toBe(40);
        await kerningCompileLands();

        await canvas.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowRight',
                altKey: true,
                shiftKey: true
            })
        );
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-31);
        await kerningCompileLands();

        await canvas.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowRight',
                altKey: true,
                shiftKey: true,
                metaKey: true
            })
        );
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(69);
    });

    test('nudges of one pair are ticks of one edit burst', async () => {
        const burstKeys = [];
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            recordChange: jest.fn(),
            recordRemove: jest.fn(),
            // The engine gives a burst one history item and one cloud send.
            runInEditBurst: jest.fn((key, fn) => {
                burstKeys.push(key);
                return fn();
            })
        };
        setTextRunState();
        const nudge = async () => {
            await canvas.onKeyDown(
                new KeyboardEvent('keydown', {
                    key: 'ArrowLeft',
                    altKey: true
                })
            );
        };

        await nudge();
        await kerningCompileLands();
        await nudge();
        await kerningCompileLands();
        await nudge();

        expect(burstKeys).toHaveLength(3);
        expect(burstKeys[0]).toEqual(expect.stringContaining('kerning:'));
        expect(new Set(burstKeys).size).toBe(1);
    });

    test('nudges while a kerning compile runs add up and write once', async () => {
        setTextRunState();
        const nudge = async (key) => {
            await canvas.onKeyDown(
                new KeyboardEvent('keydown', { key, altKey: true })
            );
        };

        await nudge('ArrowLeft');
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-41);

        // A held key repeats faster than the text compiles.
        await nudge('ArrowLeft');
        await nudge('ArrowLeft');
        await nudge('ArrowLeft');
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-41);

        await kerningCompileLands();
        // No step is lost: the three waiting nudges land as one write.
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-44);
    });

    test('kerning writes keep the linked pace even when compiles are fast', async () => {
        setTextRunState();
        const pace = require('../js/settings').default.LINKED_LIVE_PACE_MS;
        await canvas.onKeyDown(
            new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true })
        );
        await canvas.onKeyDown(
            new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true })
        );

        // The compile lands at once, but every write is a commit the
        // linked windows apply and compile: the next one waits.
        canvas['textModeKerningWrites'].settle();
        await new Promise((resolve) => setTimeout(resolve, pace / 3));
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-41);

        await new Promise((resolve) => setTimeout(resolve, pace));
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-42);
    });

    test('a kerning write whose compile never lands frees the next', async () => {
        setTextRunState();
        await canvas.onKeyDown(
            new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true })
        );
        await canvas.onKeyDown(
            new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true })
        );
        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-41);

        await new Promise((resolve) => setTimeout(resolve, 400));

        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-42);
    });

    test('a live kerning gesture never takes the view lock that holds painting', async () => {
        setTextRunState();

        await canvas.onKeyDown(
            new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true })
        );

        // The write waits for its compile: the gesture is live. A lock
        // taken now would be taken again by the next tick before the
        // canvas painted, and the text would stand still until the end.
        expect(canvas.isLiveTextModeKerningGestureActive()).toBe(true);
        expect(canvas.captureIdleViewLock({ kerningPair: true })).toBe(false);
        expect(canvas.shouldDeferCanvasPaint()).toBe(false);

        await kerningCompileLands();
        expect(canvas.isLiveTextModeKerningGestureActive()).toBe(false);
    });

    test('canvas pointer moves keep the latest position and mouse up handles it first', () => {
        const order = [];
        canvas.onMouseMove = jest.fn((event) =>
            order.push(`move:${event.clientX}`)
        );
        canvas.onMouseMoveHover = jest.fn();
        canvas.onMouseUp = jest.fn(async () => {
            order.push('up');
        });
        // The previous move was expensive: the thread is still resting.
        canvas['pointerMoves'].notBefore = performance.now() + 1000;

        canvas.canvas.dispatchEvent(
            new MouseEvent('mousemove', { clientX: 1 })
        );
        canvas.canvas.dispatchEvent(
            new MouseEvent('mousemove', { clientX: 2 })
        );
        expect(order).toEqual([]);

        canvas.canvas.dispatchEvent(new MouseEvent('mouseup', {}));

        expect(order).toEqual(['move:2', 'up']);
    });

    describe('kerning handle', () => {
        const placeViewport = ({ scale, panX, panY }) => {
            canvas.viewportManager.scale = scale;
            canvas.viewportManager.panX = panX;
            canvas.viewportManager.panY = panY;
            canvas.getCanvasContentFrame = () => ({
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                width: 800,
                height: 600
            });
        };
        const pointerOnHandle = () => {
            const handle = canvas.getTextModeKerningHandle();
            const { scale, panX, panY } = canvas.viewportManager;
            canvas.mouseX = handle.x * scale + panX;
            canvas.mouseY = -handle.y * scale + panY;
            return handle;
        };

        test('sits on the caret at the lowest metric', () => {
            setTextRunState();
            placeViewport({ scale: 0.5, panX: 100, panY: 300 });

            const handle = canvas.getTextModeKerningHandle();

            expect(handle.x).toBe(canvas.textRunEditor.cursorX);
            expect(handle.y).toBe(-200);
            expect(handle.isRTL).toBe(false);
        });

        test('stays inside the visible canvas when zoomed in', () => {
            setTextRunState();
            placeViewport({ scale: 0.5, panX: 100, panY: 900 });

            const handle = canvas.getTextModeKerningHandle();
            const screenY = -handle.y * 0.5 + 900;

            // The lowest metric is off screen; the handle keeps the inset
            // the sidebearing handles keep from the bottom edge.
            expect(screenY).toBe(590);
        });

        test('is not offered without a kerning pair at the caret', () => {
            placeViewport({ scale: 0.5, panX: 100, panY: 300 });
            canvas.textRunEditor.cursorPosition = 0;

            expect(canvas.getTextModeKerningHandle()).toBeNull();
        });

        test('dragging it sideways sets the pair value, one burst', () => {
            const burstKeys = [];
            window.patchSyncEngine = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                recordChange: jest.fn(),
                recordRemove: jest.fn(),
                runInEditBurst: jest.fn((key, fn) => {
                    burstKeys.push(key);
                    return fn();
                })
            };
            setTextRunState();
            placeViewport({ scale: 0.5, panX: 100, panY: 300 });
            pointerOnHandle();

            expect(
                canvas['beginTextModeKerningHandleDrag']({
                    clientX: 100,
                    button: 0
                })
            ).toBe(true);
            document.dispatchEvent(
                new MouseEvent('mousemove', { clientX: 130 })
            );
            document.dispatchEvent(new MouseEvent('mouseup', {}));

            // 30 screen px at 50% zoom are 60 font units.
            expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(20);
            expect(canvas.textModeKerningHandleDrag).toBeNull();
            expect(burstKeys.length).toBeGreaterThan(0);
            expect(new Set(burstKeys).size).toBe(1);
        });

        test('stays under the pointer while the text compiles', () => {
            setTextRunState();
            placeViewport({ scale: 0.5, panX: 100, panY: 300 });
            const start = pointerOnHandle();

            canvas['beginTextModeKerningHandleDrag']({
                clientX: 100,
                button: 0
            });
            document.dispatchEvent(
                new MouseEvent('mousemove', { clientX: 110 })
            );
            // The first write is in flight; the next waits for its compile.
            document.dispatchEvent(
                new MouseEvent('mousemove', { clientX: 130 })
            );
            canvas['kerningHandleMoves'].flush();

            expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-20);
            const handle = canvas.getTextModeKerningHandle();
            expect(handle.value).toBe(20);
            // 30 screen px at 50% zoom: 60 units right of where it began.
            expect(handle.x).toBe(start.x + 60);

            document.dispatchEvent(new MouseEvent('mouseup', {}));
            expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(20);
        });

        test('follows the pointer in right-to-left text', () => {
            setTextRunState({ rtl: true });
            placeViewport({ scale: 0.5, panX: 100, panY: 300 });
            pointerOnHandle();

            canvas['beginTextModeKerningHandleDrag']({
                clientX: 100,
                button: 0
            });
            document.dispatchEvent(
                new MouseEvent('mousemove', { clientX: 130 })
            );
            document.dispatchEvent(new MouseEvent('mouseup', {}));

            expect(
                canvas['getCurrentTextModeKerningContext']().selectedValue
            ).toBe(-60);
        });

        test('is only grabbed when the pointer is on it', () => {
            setTextRunState();
            placeViewport({ scale: 0.5, panX: 100, panY: 300 });
            pointerOnHandle();
            canvas.mouseX += 40;

            expect(
                canvas['beginTextModeKerningHandleDrag']({
                    clientX: 100,
                    button: 0
                })
            ).toBe(false);
            expect(canvas.textModeKerningHandleDrag).toBeNull();
        });
    });

    test('a kerning nudge updates the active overlay at once', async () => {
        setTextRunState();

        await canvas.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowLeft',
                altKey: true
            })
        );

        expect(fontModel.stations[0].kerning['A:@VSecond']).toBe(-41);
        expect(canvas.getTextModeKerningOverlayState()).toEqual(
            expect.objectContaining({ value: -41 })
        );
    });

    test('returns overlays for all defined kerning pairs in the text run', () => {
        fontModel.stations[0].kerning = {
            'A:@VSecond': -40,
            'V:W': -30
        };
        setTextRunState();
        canvas.textRunEditor.clusterMap = [
            {
                glyphIndex: 0,
                glyphCount: 1,
                start: 0,
                end: 1,
                x: 0,
                width: 40,
                isRTL: false
            },
            {
                glyphIndex: 1,
                glyphCount: 1,
                start: 1,
                end: 2,
                x: 60,
                width: 50,
                isRTL: false
            },
            {
                glyphIndex: 2,
                glyphCount: 1,
                start: 2,
                end: 3,
                x: 120,
                width: 40,
                isRTL: false
            }
        ];
        canvas.textRunEditor.glyphNameBuffer = ['A', 'V', 'W'];
        canvas.textRunEditor.findFirstGlyphAtClusterPosition = jest.fn(
            (clusterPos) => clusterPos
        );
        canvas.textRunEditor.findLastGlyphAtClusterPosition = jest.fn(
            (clusterPos) => clusterPos
        );
        canvas.textRunEditor.updateCursorVisualPosition();

        const overlays = canvas.getTextModeKerningOverlayStates();

        expect(overlays).toEqual([
            {
                minX: 60,
                maxX: 100,
                value: -40,
                topY: 800,
                bottomY: -200
            },
            {
                minX: 120,
                maxX: 150,
                value: -30,
                topY: 800,
                bottomY: -200
            }
        ]);
    });

    test('clears kerning draft state on font model sync so undo or redo refreshes the value field', () => {
        setTextRunState();

        canvas.updatePropertyPanel();

        const input = document.querySelector('.glyph-kerning-value-input');
        input.value = '-55';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(canvas.textModeKerningDraftPairKey).toBe('A\u0000@VSecond');

        fontModel.stations[0].kerning['A:@VSecond'] = -70;
        const rafSpy = jest
            .spyOn(global, 'requestAnimationFrame')
            .mockImplementation((cb) => {
                cb(0);
                return 1;
            });
        try {
            window.dispatchEvent(new CustomEvent('fontModelSync'));
        } finally {
            rafSpy.mockRestore();
        }

        expect(canvas.textModeKerningDraftPairKey).toBeNull();
        expect(canvas.textModeKerningDraftValue).toBeNull();
        expect(
            document.querySelector('.glyph-kerning-value-input')?.value
        ).toBe('-70');
    });

    test('switching masters clears a stale kerning draft and shows the target master value', () => {
        fontModel = makeKerningFont({ includeSecondStation: true });
        currentFont.fontModel = fontModel;

        setTextRunState();

        canvas.updatePropertyPanel();

        const input = document.querySelector('.glyph-kerning-value-input');
        input.value = '-55';
        input.dispatchEvent(new Event('input', { bubbles: true }));

        expect(canvas.textModeKerningDraftPairKey).toBe('A\u0000@VSecond');
        expect(canvas.textModeKerningDraftScopeKey).toBe('master-1\u0000ltr');

        canvas.applyTextModeKerningStationChange('master-2');
        canvas.updatePropertyPanel();

        expect(canvas.textModeKerningDraftPairKey).toBeNull();
        expect(canvas.textModeKerningDraftScopeKey).toBeNull();
        expect(canvas.textModeKerningDraftValue).toBeNull();
        expect(
            document.querySelector('.glyph-kerning-value-input')?.value
        ).toBe('-90');
    });

    test('shows active selection state on the chosen pill pair', () => {
        setTextRunState();

        canvas.updatePropertyPanel();

        const activePills = Array.from(
            document.querySelectorAll('.glyph-kerning-pill.active')
        ).map(
            (element) =>
                element.querySelector('.glyph-kerning-pill-label')?.textContent
        );

        expect(activePills).toEqual(['A', '@VSecond']);
    });

    test('outlines chips with a defined kerning value while they stay selected', () => {
        setTextRunState();

        canvas.updatePropertyPanel();

        const definedActive = document.querySelector(
            '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="A"]'
        );
        const definedIdle = document.querySelector(
            '.glyph-kerning-pill[data-kerning-side="first"][data-kerning-key="@AFirst"]'
        );
        const undefinedIdle = document.querySelector(
            '.glyph-kerning-pill[data-kerning-side="second"][data-kerning-key="V"]'
        );

        expect(definedActive.classList.contains('active')).toBe(true);
        expect(definedActive.classList.contains('selected-glyph-group')).toBe(
            true
        );
        expect(definedIdle.classList.contains('active')).toBe(false);
        expect(definedIdle.classList.contains('selected-glyph-group')).toBe(
            true
        );
        expect(undefinedIdle.classList.contains('selected-glyph-group')).toBe(
            false
        );
    });

    test('renders a single RTL ValueRecord field', () => {
        fontModel.stations[0].kerning_rtl = {
            '@BEH:@ALEF': -120
        };
        setTextRunState({ rtl: true });
        canvas.textModeKerningSelection = {
            firstKey: '@BEH',
            secondKey: '@ALEF'
        };

        canvas.updatePropertyPanel();

        const input = document.querySelector('.glyph-kerning-value-input');
        const code = document.querySelector('.glyph-kerning-code');
        const normalizedCodeText = code.textContent.replace(/\u00a0/g, ' ');

        expect(normalizedCodeText).toContain('<0 0');
        expect(normalizedCodeText).toContain('0>;');
        expect(
            document.querySelectorAll('.glyph-kerning-value-input')
        ).toHaveLength(1);
        expect(
            document.querySelector('.glyph-kerning-value-mirror')
        ).toBeNull();
        expect(input.value).toBe('-120');
    });
});

describe('OutlineEditor exact selected layers', () => {
    let canvas;
    let currentFontSpy;
    let fetchGlyphDataSpy;
    let interpolateSpy;

    const makeComponentFont = () =>
        Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { en: 'Weight' },
                    tag: 'wght',
                    min: 0,
                    default: 0,
                    max: 100,
                    map: [
                        [0, 0],
                        [100, 100]
                    ]
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: { wght: 0 },
                    guides: [],
                    metrics: {
                        ascender: 800,
                        descender: -200,
                        WinDescent: 200
                    },
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'componentGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'component-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 0, nodetype: 'Line' },
                                        { x: 280, y: 0, nodetype: 'Line' },
                                        { x: 280, y: 400, nodetype: 'Line' },
                                        { x: 20, y: 400, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'master-layer',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 10, 20]
                                }
                            ],
                            anchors: [{ name: 'top', x: 250, y: 700 }],
                            guides: [{ pos: { x: 0, y: 600 }, angle: 0 }]
                        },
                        {
                            id: 'brace-layer',
                            name: '{50}',
                            width: 520,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 50 },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 110, y: 0, nodetype: 'Line' },
                                        { x: 410, y: 0, nodetype: 'Line' },
                                        { x: 410, y: 680, nodetype: 'Line' },
                                        { x: 110, y: 680, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 15, 25]
                                }
                            ],
                            anchors: [{ name: 'top', x: 260, y: 680 }],
                            guides: [{ pos: { x: 0, y: 580 }, angle: 0 }]
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Exact Layer Test' }
            },
            note: '',
            date: '2026-03-22',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

    const makeAutomaticOffsetComponentFont = () =>
        Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'componentGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'component-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 0, nodetype: 'Line' },
                                        { x: 280, y: 0, nodetype: 'Line' },
                                        { x: 280, y: 400, nodetype: 'Line' },
                                        { x: 20, y: 400, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ],
                    format_specific: {}
                },
                {
                    name: 'autoGlyph',
                    category: 'Base',
                    exported: true,
                    format_specific: {
                        metric_left: '=+100'
                    },
                    layers: [
                        {
                            id: 'auto-layer',
                            width: 0,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 0, 0],
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Automatic Offset Exact Layer Test' }
            },
            note: '',
            date: '2026-04-07',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: makeComponentFont() });
        fetchGlyphDataSpy = jest
            .spyOn(fontManager, 'fetchGlyphData')
            .mockResolvedValue({
                glyphName: 'A',
                layers: makeComponentFont()
                    .findGlyph('A')
                    .drawings.map((drawing) => drawing.toJSON())
            });
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        interpolateSpy = fontInterpolation.interpolateGlyph.mockResolvedValue({
            width: 999.75,
            shapes: [
                {
                    nodes: [
                        { x: 150.5, y: 0, nodetype: 'Line' },
                        { x: 450.5, y: 0, nodetype: 'Line' },
                        { x: 450.5, y: 700, nodetype: 'Line' },
                        { x: 150.5, y: 700, nodetype: 'Line' }
                    ]
                },
                {
                    reference: 'componentGlyph',
                    transform: [1, 0, 0, 1, 55.5, 66.5],
                    layerData: {
                        width: 333.5,
                        shapes: [
                            {
                                nodes: [
                                    { x: 33.5, y: 0, nodetype: 'Line' },
                                    { x: 299.5, y: 0, nodetype: 'Line' },
                                    { x: 299.5, y: 444.5, nodetype: 'Line' },
                                    { x: 33.5, y: 444.5, nodetype: 'Line' }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                }
            ],
            anchors: [{ name: 'top', x: 999.9, y: 999.9 }],
            guides: [{ pos: { x: 0, y: 999.9 }, angle: 0 }],
            format_specific: {
                'counterpunch.worker-metadata': { version: 1 }
            },
            _verticalMetrics: { ascender: 800.25 }
        });
    });

    afterEach(() => {
        interpolateSpy.mockRestore();
        fetchGlyphDataSpy.mockRestore();
        currentFontSpy.mockRestore();
        canvas.destroy();
    });

    test('keeps the base glyph selected when a slider crosses a feature-variation cutoff', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { dflt: 'Weight' },
                    tag: 'wght',
                    min: 0,
                    default: 0,
                    max: 100,
                    map: [
                        [0, 0],
                        [100, 200]
                    ]
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { dflt: 'Regular' },
                    location: { wght: 0 }
                }
            ],
            glyphs: [
                {
                    name: 'dollar',
                    category: 'Base',
                    layers: [
                        {
                            id: 'dollar-base',
                            width: 500,
                            shapes: [],
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            }
                        },
                        {
                            id: 'dollar-feature',
                            width: 600,
                            shapes: [],
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            format_specific: {
                                'com.schriftgestalt.Glyphs.attr': {
                                    axisRules: [{ min: 100 }]
                                }
                            }
                        }
                    ]
                }
            ],
            names: {},
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        currentFontSpy.mockReturnValue({ fontModel: font });
        canvas.getCurrentGlyphName = jest.fn(() => 'dollar.VAR.1');
        canvas.axesManager.variationSettings = { wght: 60 };

        expect(canvas.outlineEditor.getAuthoringRootGlyphName()).toBe('dollar');
        expect(
            canvas.outlineEditor.getSelectedRootFeatureVariationId()
        ).toBeNull();

        canvas.outlineEditor.currentGlyphName = 'dollar';
        await canvas.outlineEditor.interpolateCurrentGlyph(true);
        expect(interpolateSpy).toHaveBeenLastCalledWith(
            'dollar',
            { wght: 60 },
            true
        );

        canvas.outlineEditor.setRootFeatureVariationSelection('[{"min":100}]');
        expect(canvas.outlineEditor.glyphStack).toMatch(/^dollar\.feaVar\.0@/);
        expect(canvas.outlineEditor.getSelectedRootFeatureVariationId()).toBe(
            '[{"min":100}]'
        );

        await canvas.outlineEditor.interpolateCurrentGlyph(true);
        expect(interpolateSpy).toHaveBeenLastCalledWith(
            'dollar',
            { wght: 60 },
            true,
            ['dollar-feature']
        );

        canvas.outlineEditor.setRootFeatureVariationSelection(null);
        expect(canvas.outlineEditor.glyphStack).toMatch(/^dollar@/);
        expect(
            canvas.outlineEditor.getSelectedRootFeatureVariationId()
        ).toBeNull();
    });

    test('reconciles a selected feature variation by family identity after synchronized deletion', async () => {
        const font = makeComponentFont();
        const glyph = font.findGlyph('A');
        const firstVariation = glyph.addFeatureVariation([{ min: 100 }]);
        const secondVariation = glyph.addFeatureVariation([{ min: 200 }]);
        currentFontSpy.mockReturnValue({ fontModel: font });
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = true;

        canvas.outlineEditor.setRootFeatureVariationSelection(
            secondVariation.id,
            { clearDrawingSelection: true }
        );
        glyph.removeFeatureVariation(firstVariation);

        await canvas.outlineEditor.reconcileSelectionAfterModelSync({
            skipRender: true
        });

        expect(canvas.outlineEditor.glyphStack).toMatch(/^A\.feaVar\.0@/);
        expect(canvas.outlineEditor.getSelectedRootFeatureVariationId()).toBe(
            secondVariation.id
        );

        glyph.removeFeatureVariation(secondVariation);

        await canvas.outlineEditor.reconcileSelectionAfterModelSync({
            skipRender: true
        });

        expect(canvas.outlineEditor.glyphStack).toMatch(/^A@/);
        expect(
            canvas.outlineEditor.getSelectedRootFeatureVariationId()
        ).toBeNull();
    });

    test('replaces a recovered feature-variation root when text selection moves to another source glyph', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [],
            glyphs: [
                { name: 'dollar', category: 'Base', layers: [] },
                { name: 'S', category: 'Base', layers: [] }
            ],
            names: {},
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        currentFontSpy.mockReturnValue({ fontModel: font });
        canvas.getCurrentGlyphName = jest.fn(() => 'dollar.VAR.1');

        expect(canvas.outlineEditor.getAuthoringRootGlyphName()).toBe('dollar');

        canvas.getCurrentGlyphName.mockReturnValue('S');
        canvas.outlineEditor.prepareForGlyphSwitch('S');
        canvas.outlineEditor.glyphStack = '';

        expect(canvas.outlineEditor.getAuthoringRootGlyphName()).toBe('S');
    });

    test('prefers an exact source glyph named like a compiled feature variation', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [],
            glyphs: [
                { name: 'dollar', category: 'Base', layers: [] },
                { name: 'dollar.VAR.1', category: 'Base', layers: [] }
            ],
            names: {},
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        currentFontSpy.mockReturnValue({ fontModel: font });
        canvas.getCurrentGlyphName = jest.fn(() => 'dollar.VAR.1');

        expect(canvas.outlineEditor.getAuthoringRootGlyphName()).toBe(
            'dollar.VAR.1'
        );
    });

    test('does not restore canvas focus when a sidebar select opens', () => {
        const sidebar = document.createElement('div');
        const selector = document.createElement('select');
        const canvasFocusSpy = jest.spyOn(canvas.canvas, 'focus');
        sidebar.id = 'glyph-properties-sidebar';
        sidebar.appendChild(selector);
        document.body.appendChild(sidebar);
        canvas.setupSidebarFocusHandlers();

        selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

        expect(canvasFocusSpy).not.toHaveBeenCalled();
        canvasFocusSpy.mockRestore();
    });

    test('feature-variation list preserves a non-layer variation location', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { dflt: 'Weight' },
                    tag: 'wght',
                    min: 0,
                    default: 0,
                    max: 100,
                    map: [
                        [0, 0],
                        [100, 200]
                    ]
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { dflt: 'Regular' },
                    location: { wght: 0 }
                }
            ],
            glyphs: [
                {
                    name: 'dollar',
                    category: 'Base',
                    layers: [
                        {
                            id: 'dollar-base',
                            width: 500,
                            shapes: [],
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            }
                        },
                        {
                            id: 'dollar-feature',
                            width: 600,
                            shapes: [],
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            format_specific: {
                                'com.schriftgestalt.Glyphs.attr': {
                                    axisRules: [{ min: 100 }]
                                }
                            }
                        }
                    ]
                }
            ],
            names: {},
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        const familyId = '[{"min":100}]';
        const targetContainer = document.createElement('div');
        const updatePropertiesUISpy = jest
            .spyOn(canvas, 'updatePropertiesUI')
            .mockResolvedValue();

        const previousCurrentFontModel = window.currentFontModel;
        window.currentFontModel = font;
        currentFontSpy.mockReturnValue({ fontModel: font });
        fetchGlyphDataSpy.mockResolvedValue({
            glyphName: 'dollar',
            layers: font
                .findGlyph('dollar')
                .drawings.map((drawing) => drawing.toJSON())
        });
        canvas.propertiesSection = targetContainer;
        canvas.outlineEditor.active = true;
        canvas.getCurrentGlyphName = jest.fn(() => 'dollar.VAR.1');
        canvas.axesManager.variationSettings = { wght: 60 };

        await canvas.displayStationsList(targetContainer, false);

        const featureVariationsWidget = targetContainer.querySelector(
            '.editor-feature-variations-widget'
        );
        expect(featureVariationsWidget).toBeTruthy();
        expect(featureVariationsWidget.textContent).toContain('Variations');
        const featureVariationItems = featureVariationsWidget.querySelectorAll(
            '.editor-feature-variation-item'
        );
        expect(featureVariationItems).toHaveLength(2);
        expect(featureVariationItems[0].textContent).toContain('Base glyph');
        expect(featureVariationItems[1].textContent).toContain('100 < wght');

        featureVariationItems[1].dispatchEvent(
            new MouseEvent('click', { bubbles: true })
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.outlineEditor.getSelectedRootFeatureVariationId()).toBe(
            familyId
        );
        expect(canvas.axesManager.variationSettings).toEqual({ wght: 60 });
        expect(canvas.outlineEditor.selectedDrawingId).toBeNull();
        expect(canvas.outlineEditor.glyphStack).toBe(
            'dollar.feaVar.0@missing_interpolation'
        );

        targetContainer.replaceChildren();
        await canvas.displayStationsList(targetContainer, false);

        const selectedFeatureVariationsWidget = targetContainer.querySelector(
            '.editor-feature-variations-widget'
        );
        expect(selectedFeatureVariationsWidget).toBeTruthy();
        expect(
            selectedFeatureVariationsWidget
                .querySelector('.editor-feature-variation-item.selected')
                .getAttribute('data-feature-variation-id')
        ).toBe(familyId);
        expect(
            targetContainer.querySelectorAll('.editor-drawing-item')
        ).toHaveLength(3);
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="dollar-feature"]'
            )
        ).toBeTruthy();

        selectedFeatureVariationsWidget
            .querySelectorAll('.editor-feature-variation-item')[0]
            .dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(
            canvas.outlineEditor.getSelectedRootFeatureVariationId()
        ).toBeNull();
        expect(canvas.axesManager.variationSettings).toEqual({ wght: 60 });
        expect(canvas.outlineEditor.selectedDrawingId).toBeNull();
        expect(canvas.outlineEditor.glyphStack).toBe(
            'dollar@missing_interpolation'
        );

        targetContainer.replaceChildren();
        await canvas.displayStationsList(targetContainer, false);

        const featureVariationItem = targetContainer.querySelector(
            '.editor-feature-variation-item[data-feature-variation-id]'
        );
        expect(featureVariationItem.querySelector('[title]')).toBeNull();
        const updatedFeatureVariation = font
            .findGlyph('dollar')
            .featureVariations[0].setAxisRules([{ min: 120 }]);
        expect(updatedFeatureVariation.axisRules).toEqual([{ min: 120 }]);
        expect(updatedFeatureVariation.drawings).toHaveLength(1);
        expect(
            updatedFeatureVariation.drawings[0].format_specific[
                'com.schriftgestalt.Glyphs.attr'
            ].axisRules
        ).toEqual([{ min: 120 }]);

        const addButton = targetContainer.querySelector(
            '[title="Add variation"]'
        );
        addButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const addModal = document.querySelector(
            '.feature-variation-settings-modal'
        );
        expect(addModal).toBeTruthy();
        expect(addModal.classList.contains('info-popup-overlay')).toBe(true);
        expect(addModal.textContent).toContain(
            'Values are in designspace coordinates.'
        );
        const addInputs = addModal.querySelectorAll('input[type="number"]');
        expect(addInputs).toHaveLength(2);
        expect(addInputs[0].placeholder).toBe('0');
        expect(addInputs[1].placeholder).toBe('200');
        const coordinateNote = addModal.querySelector(
            '.feature-variation-settings-coordinate-note'
        );
        expect(coordinateNote.tagName).toBe('SMALL');
        expect(
            coordinateNote.previousElementSibling.classList.contains(
                'feature-variation-settings-rows'
            )
        ).toBe(true);
        addInputs[0].value = '300';
        addModal
            .querySelector('form')
            .dispatchEvent(
                new Event('submit', { bubbles: true, cancelable: true })
            );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(font.findGlyph('dollar').featureVariations).toHaveLength(2);
        expect(
            font
                .findGlyph('dollar')
                .featureVariations.map(
                    (featureVariation) => featureVariation.axisRules
                )
        ).toEqual(expect.arrayContaining([[{ min: 120 }], [{ min: 300 }]]));

        targetContainer.replaceChildren();
        await canvas.displayStationsList(targetContainer, false);
        const multiFamilyItems = targetContainer.querySelectorAll(
            '.editor-feature-variation-item'
        );
        expect(multiFamilyItems).toHaveLength(3);
        expect(multiFamilyItems[0].textContent).toContain('Base glyph');
        expect(multiFamilyItems[1].textContent).toContain('120 < wght');
        expect(multiFamilyItems[2].textContent).toContain('300 < wght');

        font.findGlyph('dollar').removeFeatureVariation(
            updatedFeatureVariation
        );

        expect(font.findGlyph('dollar').featureVariations).toHaveLength(1);
        expect(
            font
                .findGlyph('dollar')
                .drawings.some((drawing) => drawing.id === 'dollar-feature')
        ).toBe(false);

        window.currentFontModel = previousCurrentFontModel;
        updatePropertiesUISpy.mockRestore();
    });

    test('cycles root feature variations with Cmd+Alt and feature-family layers with Cmd', async () => {
        const editor = canvas.outlineEditor;
        const featureVariations = [{ id: 'feature-a' }, { id: 'feature-b' }];
        const setRootFeatureVariationSelection = jest.fn();

        editor.active = true;
        editor.selectedDrawingId = 'feature-layer-1';
        editor['getRootGlyphModel'] = jest.fn(() => ({ featureVariations }));
        editor.getSelectedRootFeatureVariationId = jest.fn(() => null);
        editor.setRootFeatureVariationSelection =
            setRootFeatureVariationSelection;
        editor.autoSelectMatchingDrawing = jest.fn().mockResolvedValue();
        editor.interpolateCurrentGlyph = jest.fn().mockResolvedValue();
        canvas.updatePropertiesUI = jest.fn().mockResolvedValue();
        canvas.render = jest.fn();

        await editor.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowUp',
                metaKey: true,
                altKey: true
            })
        );

        expect(setRootFeatureVariationSelection).toHaveBeenCalledWith(
            'feature-b',
            { clearDrawingSelection: true }
        );

        editor.getSelectedRootFeatureVariationId = jest.fn(() => 'feature-b');
        await editor.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                metaKey: true,
                altKey: true
            })
        );
        expect(setRootFeatureVariationSelection).toHaveBeenLastCalledWith(
            null,
            { clearDrawingSelection: true }
        );

        editor['getRootFeatureVariation'] = jest.fn(() => ({
            drawings: [{ id: 'feature-layer-1' }, { id: 'feature-layer-2' }]
        }));
        editor.getFullDrawingData = jest.fn((drawingId) => ({ id: drawingId }));
        editor.selectDrawing = jest.fn().mockResolvedValue();
        canvas.getSortedDrawings = jest.fn((drawings) => drawings || []);

        await editor.onKeyDown(
            new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                metaKey: true
            })
        );

        expect(canvas.getSortedDrawings).toHaveBeenCalledWith([
            { id: 'feature-layer-1' },
            { id: 'feature-layer-2' }
        ]);
        expect(editor.selectDrawing).toHaveBeenCalledWith({
            id: 'feature-layer-2'
        });
    });

    test.each([
        ['master-layer', 500, 100, 250],
        ['brace-layer', 520, 110, 260]
    ])(
        'uses exact stored root layer data for selected %s while keeping interpolated component transforms',
        async (drawingId, expectedWidth, expectedFirstX, expectedAnchorX) => {
            canvas.outlineEditor.selectedDrawingId = drawingId;
            canvas.outlineEditor.glyphStack = `A@${drawingId}`;

            await canvas.outlineEditor.fetchDrawingData(true);

            expect(interpolateSpy).toHaveBeenCalled();
            expect(canvas.outlineEditor.drawingData.isInterpolated).toBe(false);
            expect(canvas.outlineEditor.drawingData.width).toBe(expectedWidth);
            expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(
                expectedFirstX
            );
            expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(
                expectedAnchorX
            );
            expect(
                canvas.outlineEditor.drawingData.shapes[1].transform[4]
            ).toBe(55.5);
            expect(
                canvas.outlineEditor.drawingData.shapes[1].layerData.shapes[0]
                    .nodes[0].x
            ).toBe(20);
            expect(canvas.outlineEditor.renderVerticalMetrics).toEqual({
                ascender: 800.25
            });
        }
    );

    test('keeps an empty transient background empty when interpolation has foreground paths', async () => {
        canvas.outlineEditor.selectedDrawingId = 'background-master-layer';
        canvas.outlineEditor.glyphStack = 'A@background-master-layer';

        await canvas.outlineEditor.fetchDrawingData(true);

        expect(interpolateSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.drawingData.isInterpolated).toBe(false);
        expect(canvas.outlineEditor.drawingData.width).toBe(500);
        expect(canvas.outlineEditor.drawingData.shapes).toEqual([]);
    });

    test('switches directly to a materialized background with copied path data', async () => {
        const fontModel = fontManager.currentFont.fontModel;
        const glyph = fontModel.findGlyph('A');
        const foreground = glyph.findDrawingById('master-layer');
        const background = foreground.backgroundDrawing;
        const copiedPath = background.addPath(true);
        copiedPath.nodes = [
            { x: 225, y: 0, nodetype: 'Line' },
            { x: 375, y: 0, nodetype: 'Line' },
            { x: 375, y: 500, nodetype: 'Line' },
            { x: 225, y: 500, nodetype: 'Line' }
        ];

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = foreground.id;
        canvas.outlineEditor.glyphStack = `A@${foreground.id}`;
        await canvas.outlineEditor.fetchDrawingData(true);

        await canvas.outlineEditor.toggleBackgroundDrawingEditing();

        expect(canvas.outlineEditor.isEditingBackgroundDrawing()).toBe(true);
        expect(canvas.outlineEditor.getPairedDrawingModel().id).toBe(
            foreground.id
        );
        expect(canvas.outlineEditor.isDrawingSwitchAnimating).toBe(false);
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(225);
    });

    test('keeps a materialized background selected through drawing and final-path deletion', async () => {
        const fontModel = fontManager.currentFont.fontModel;
        const glyph = fontModel.findGlyph('A');
        const foreground = glyph.findDrawingById('master-layer');
        const virtualBackground = foreground.backgroundDrawing;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const queueCompileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});
        const dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const transformSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 100, glyphY: 200 });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = virtualBackground.id;
        canvas.outlineEditor.glyphStack = `A@${virtualBackground.id}`;
        canvas.outlineEditor.drawingData = virtualBackground.toJSON();
        window.patchSyncEngine = undefined;

        try {
            expect(canvas.outlineEditor['startNewPathDrawingSession']()).toBe(
                true
            );

            const background = glyph.findDrawingById(
                foreground.background_drawing_id
            );
            expect(background?.is_background).toBe(true);
            expect(canvas.outlineEditor.selectedDrawingId).toBe(background.id);
            expect(canvas.outlineEditor.glyphStack).toBe(`A@${background.id}`);
            expect(canvas.outlineEditor.drawingData.id).toBe(background.id);
            expect(canvas.outlineEditor.getCurrentDrawingModel().id).toBe(
                background.id
            );

            expect(
                canvas.outlineEditor['appendLineToPathSession'](
                    canvas.outlineEditor.activePathDrawingSession,
                    { x: 150, y: 250 }
                )
            ).toBe(true);
            expect(background.paths[0].nodes).toHaveLength(2);
            expect(canvas.outlineEditor.selectedDrawingId).toBe(background.id);
            expect(canvas.outlineEditor.getCurrentDrawingModel().id).toBe(
                background.id
            );

            expect(
                await canvas.outlineEditor.reconcileSelectionAfterModelSync({
                    skipRender: true
                })
            ).toBe(false);
            await canvas.outlineEditor.fetchDrawingData(true);
            expect(canvas.outlineEditor.selectedDrawingId).toBe(background.id);
            expect(canvas.outlineEditor.drawingData.shapes).toHaveLength(1);

            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 0 },
                { contourIndex: 0, nodeIndex: 1 }
            ];
            await canvas.outlineEditor.deleteSelectedNodes();

            expect(background.paths).toHaveLength(0);
            expect(
                await canvas.outlineEditor.reconcileSelectionAfterModelSync({
                    skipRender: true
                })
            ).toBe(false);
            await canvas.outlineEditor.fetchDrawingData(true);
            expect(canvas.outlineEditor.selectedDrawingId).toBe(background.id);
            expect(canvas.outlineEditor.glyphStack).toBe(`A@${background.id}`);
            expect(canvas.outlineEditor.drawingData).toEqual(
                expect.objectContaining({ shapes: [] })
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            transformSpy.mockRestore();
            dirtyIndicatorSpy.mockRestore();
            queueCompileSpy.mockRestore();
        }
    });

    test('syncs a materialized background pair before its preview compile', () => {
        const fontModel = fontManager.currentFont.fontModel;
        const glyph = fontModel.findGlyph('A');
        const foreground = glyph.findDrawingById('master-layer');
        const virtualBackground = foreground.backgroundDrawing;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const syncDrawingSnapshotsFromJson = jest.fn();
        const queueCompileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});
        const transformSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 100, glyphY: 200 });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = virtualBackground.id;
        canvas.outlineEditor.glyphStack = `A@${virtualBackground.id}`;
        canvas.outlineEditor.drawingData = virtualBackground.toJSON();
        window.patchSyncEngine = {
            getFontJsonSnapshot: () => ({
                // The bridge JSON reference aliases the model, so it already
                // sees the materialized sibling before Y.Doc does.
                glyphs: [{ name: 'A', layers: glyph.data.layers }]
            }),
            beginTransaction,
            endTransaction,
            syncDrawingSnapshotsFromJson
        };

        try {
            expect(canvas.outlineEditor['startNewPathDrawingSession']()).toBe(
                true
            );

            const background = glyph.findDrawingById(
                foreground.background_drawing_id
            );
            expect(beginTransaction).toHaveBeenCalledWith(
                'Draw path',
                null,
                expect.objectContaining({
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null
                })
            );
            expect(endTransaction).toHaveBeenCalledTimes(1);
            expect(syncDrawingSnapshotsFromJson).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({
                        glyphName: 'A',
                        layerId: foreground.id
                    }),
                    expect.objectContaining({
                        glyphName: 'A',
                        layerId: background.id,
                        drawingJson: expect.objectContaining({
                            is_background: true,
                            shapes: expect.any(Array)
                        })
                    })
                ]),
                'Draw path',
                undefined,
                undefined,
                undefined,
                undefined,
                'keyboard-outline',
                'keyboard-outline',
                null
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            transformSpy.mockRestore();
            queueCompileSpy.mockRestore();
        }
    });

    test('keeps a valid background selected during automatic layer matching', async () => {
        const fontModel = fontManager.currentFont.fontModel;
        const glyph = fontModel.findGlyph('A');
        const foreground = glyph.findDrawingById('master-layer');
        const background = foreground.backgroundDrawing;
        background.addPath(true);

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = background.id;
        canvas.outlineEditor.glyphStack = `A@${background.id}`;
        canvas.outlineEditor.drawingData = background.toJSON();

        await canvas.outlineEditor.autoSelectMatchingDrawing({
            skipRender: true
        });

        expect(canvas.outlineEditor.selectedDrawingId).toBe(background.id);
        expect(canvas.outlineEditor.glyphStack).toBe(`A@${background.id}`);
        expect(canvas.outlineEditor.getCurrentDrawingModel().id).toBe(
            background.id
        );
    });

    test('does not save an unmaterialized transient background layer', async () => {
        const saveDrawingDataSpy = jest.spyOn(fontManager, 'saveDrawingData');
        canvas.outlineEditor.selectedDrawingId = 'background-master-layer';
        canvas.outlineEditor.glyphStack = 'A@background-master-layer';
        canvas.outlineEditor.drawingData = {
            id: 'background-master-layer',
            width: 500,
            shapes: [],
            isInterpolated: false
        };

        await canvas.outlineEditor.saveDrawingData('mouse-drag-outline');

        expect(saveDrawingDataSpy).not.toHaveBeenCalled();
    });

    test('saves the materialized background named by the active stack', async () => {
        const fontModel = fontManager.currentFont.fontModel;
        const glyph = fontModel.findGlyph('A');
        const foreground = glyph.findDrawingById('master-layer');
        const background = foreground.backgroundDrawing;
        background.addPath(true);
        const saveDrawingDataSpy = jest
            .spyOn(fontManager, 'saveDrawingData')
            .mockResolvedValue(undefined);

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = foreground.id;
        canvas.outlineEditor.glyphStack = `A@${background.id}`;
        canvas.outlineEditor.drawingData = {
            ...background.toJSON(),
            isInterpolated: false
        };

        try {
            await canvas.outlineEditor.saveDrawingData('mouse-drag-outline');

            expect(saveDrawingDataSpy).toHaveBeenCalledWith(
                'A',
                background.id,
                expect.objectContaining({
                    id: background.id,
                    is_background: true
                }),
                'mouse-drag-outline'
            );
            expect(
                await canvas.outlineEditor.reconcileSelectionAfterModelSync({
                    skipRender: true
                })
            ).toBe(false);
            expect(canvas.outlineEditor.selectedDrawingId).toBe(background.id);
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('keeps exact selected layer data editable when interpolation fails', async () => {
        const consoleErrorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});
        interpolateSpy.mockRejectedValueOnce(new Error('incompatible glyph'));

        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.glyphStack = 'A@master-layer';

        await canvas.outlineEditor.fetchDrawingData(true);

        try {
            expect(interpolateSpy).toHaveBeenCalled();
            expect(canvas.outlineEditor.drawingData.isInterpolated).toBe(false);
            expect(canvas.outlineEditor.drawingData.width).toBe(500);
            expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0].x).toBe(
                100
            );
            expect(canvas.outlineEditor.drawingData.anchors[0].x).toBe(250);
            expect(
                canvas.outlineEditor.drawingData.shapes[1].layerData.width
            ).toBe(300);
            expect(
                canvas.outlineEditor.drawingData.shapes[1].layerData.shapes[0]
                    .nodes[0].x
            ).toBe(20);
            expect(canvas.outlineEditor.renderVerticalMetrics).toEqual({
                ascender: 800,
                descender: -200,
                WinDescent: -200
            });
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    test('keeps exact selected layer component transforms for automatic LSB sidebearing offsets when interpolation is stale', async () => {
        const font = makeAutomaticOffsetComponentFont();

        currentFontSpy.mockReturnValue({ fontModel: font });
        fetchGlyphDataSpy.mockResolvedValue({
            glyphName: 'autoGlyph',
            layers: font
                .findGlyph('autoGlyph')
                .drawings.map((drawing) => drawing.toJSON())
        });
        canvas.getCurrentGlyphName = jest.fn(() => 'autoGlyph');
        canvas.outlineEditor.selectedDrawingId = 'auto-layer';
        canvas.outlineEditor.glyphStack = 'autoGlyph@auto-layer';

        interpolateSpy.mockResolvedValueOnce({
            width: 770,
            shapes: [
                {
                    reference: 'componentGlyph',
                    transform: [1, 0, 0, 1, 0, 0],
                    layerData: {
                        width: 300,
                        shapes: [
                            {
                                nodes: [
                                    { x: 20, y: 0, nodetype: 'Line' },
                                    { x: 280, y: 0, nodetype: 'Line' },
                                    { x: 280, y: 400, nodetype: 'Line' },
                                    { x: 20, y: 400, nodetype: 'Line' }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                }
            ],
            anchors: [],
            guides: [],
            _verticalMetrics: {}
        });

        await canvas.outlineEditor.fetchDrawingData(true);

        expect(canvas.outlineEditor.drawingData.width).toBe(400);
        expect(canvas.outlineEditor.drawingData.shapes[0].transform[4]).toBe(
            100
        );
    });

    test('resolves normal component layer data from the object model before interpolation returns', async () => {
        let capturedRootDrawingData = null;
        canvas.glyphCanvas = canvas;
        const assignDrawingDataSpy = jest.spyOn(
            canvas.outlineEditor,
            'assignDrawingData'
        );

        interpolateSpy.mockImplementation(
            () =>
                new Promise((resolve) => {
                    capturedRootDrawingData = canvas.outlineEditor.drawingData;
                    resolve({
                        width: 999.75,
                        shapes: [
                            {
                                nodes: [
                                    { x: 150.5, y: 0, nodetype: 'Line' },
                                    { x: 450.5, y: 0, nodetype: 'Line' },
                                    { x: 450.5, y: 700, nodetype: 'Line' },
                                    { x: 150.5, y: 700, nodetype: 'Line' }
                                ]
                            },
                            {
                                reference: 'componentGlyph',
                                transform: [1, 0, 0, 1, 55.5, 66.5]
                            }
                        ],
                        anchors: [{ name: 'top', x: 999.9, y: 999.9 }],
                        guides: [{ pos: { x: 0, y: 999.9 }, angle: 0 }],
                        _verticalMetrics: { ascender: 800.25 }
                    });
                })
        );

        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.glyphStack = 'A@master-layer';

        await canvas.outlineEditor.fetchDrawingData(true);

        expect(assignDrawingDataSpy).toHaveBeenCalled();
        expect(capturedRootDrawingData).toBeTruthy();
        expect(capturedRootDrawingData.isInterpolated).toBe(false);
        expect(capturedRootDrawingData.shapes[1].layerData.width).toBe(300);
        expect(
            capturedRootDrawingData.shapes[1].layerData.shapes[0].nodes[0].x
        ).toBe(20);
        expect(canvas.outlineEditor.drawingData.shapes[1].transform[4]).toBe(
            55.5
        );

        assignDrawingDataSpy.mockRestore();
    });

    test('renders intermediate layers as italic Intermediate Layer labels in the layers list', async () => {
        const targetContainer = document.createElement('div');
        canvas.outlineEditor.active = true;

        await canvas.displayStationsList(targetContainer);

        const intermediateName = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="brace-layer"] .station-item-name'
        );
        const defaultName = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="master-layer"] .station-item-name'
        );

        expect(intermediateName).toBeTruthy();
        expect(intermediateName.textContent).toBe('Free drawing');
        expect(
            intermediateName.classList.contains('station-item-name-free')
        ).toBe(true);
        expect(defaultName.classList.contains('station-item-name-free')).toBe(
            false
        );
    });

    test('renders both userspace and designspace location lines in the layers list', async () => {
        const targetContainer = document.createElement('div');
        canvas.outlineEditor.active = true;

        await canvas.displayStationsList(targetContainer);

        const stationDrawingLocation = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="master-layer"] .station-item-location'
        );
        const freeDrawingLocation = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="brace-layer"] .station-item-location'
        );

        expect(stationDrawingLocation?.textContent).toBe('wght:0/0');
        expect(freeDrawingLocation?.textContent).toBe('wght:50/50');
    });

    test('renders both userspace and designspace location lines in the masters list', async () => {
        const targetContainer = document.createElement('div');
        canvas.outlineEditor.active = false;

        await canvas.displayStationsList(targetContainer);

        const stationLocation = targetContainer.querySelector(
            '.editor-drawing-item[data-station-id="master-1"] .station-item-location'
        );

        expect(stationLocation?.textContent).toBe('wght:0/0');
    });

    test('disables the create-layer button at an exact layer location', async () => {
        const targetContainer = document.createElement('div');
        canvas.outlineEditor.active = true;
        canvas.axesManager.variationSettings = { wght: 0 };

        await canvas.displayStationsList(targetContainer);

        const addButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(addButton).toBeTruthy();
        expect(addButton.disabled).toBe(true);
    });

    test('enables the create-layer button between exact layer locations and creates an intermediate layer there', async () => {
        const targetContainer = document.createElement('div');
        const createDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'createInterpolatedDrawing')
            .mockResolvedValue({ id: 'new-layer' });
        const updateSpy = jest
            .spyOn(canvas, 'updatePropertiesUI')
            .mockResolvedValue();

        canvas.outlineEditor.active = true;
        canvas.axesManager.variationSettings = { wght: 75 };

        await canvas.displayStationsList(targetContainer);

        const addButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(addButton).toBeTruthy();
        expect(addButton.disabled).toBe(false);

        addButton.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(createDrawingSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                glyphName: 'A',
                stationId: 'master-1',
                isStationBound: false,
                designLocation: { wght: 75 },
                extrapolate: true
            })
        );

        updateSpy.mockRestore();
        createDrawingSpy.mockRestore();
    });

    test('enables the create-layer button when the selected stored layer does not match the current location', async () => {
        const targetContainer = document.createElement('div');

        canvas.outlineEditor.active = true;
        canvas.axesManager.variationSettings = { wght: 75 };
        canvas.outlineEditor.selectedDrawingId = 'brace-layer';

        await canvas.displayStationsList(targetContainer);

        const addButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(addButton).toBeTruthy();
        expect(addButton.disabled).toBe(false);
    });

    test('updates the create-layer button when moving between exact and in-between locations', async () => {
        const targetContainer = document.createElement('div');
        canvas.propertiesSection = targetContainer;

        canvas.outlineEditor.active = true;
        canvas.axesManager.variationSettings = { wght: 0 };
        canvas.outlineEditor.selectedDrawingId = 'master-layer';

        await canvas.displayStationsList(targetContainer);

        const addButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(addButton).toBeTruthy();
        expect(addButton.disabled).toBe(true);

        canvas.outlineEditor.selectedDrawingId = null;
        canvas.axesManager.variationSettings = { wght: 60 };
        canvas.outlineEditor.updateDrawingSelection();

        expect(addButton.disabled).toBe(false);
    });

    test('selectDrawing keeps the clicked master layer selected during the immediate properties UI rebuild', async () => {
        const targetContainer = document.createElement('div');
        document.body.appendChild(targetContainer);
        const setupAnimationSpy = jest
            .spyOn(canvas.axesManager, '_setupAnimation')
            .mockImplementation((newSettings) => {
                canvas.axesManager.variationSettings = { ...newSettings };
            });
        canvas.propertiesSection = targetContainer;
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.axesManager.variationSettings = { wght: 60 };

        await canvas.displayStationsList(targetContainer, false);

        const stationDrawing = currentFontSpy.mock.results
            .at(-1)
            .value.fontModel.findGlyph('A')
            .findDrawingById('master-layer');

        await canvas.outlineEditor.selectDrawing(stationDrawing);

        expect(canvas.outlineEditor.selectedDrawingId).toBe('master-layer');
        expect(
            targetContainer.querySelector('.editor-drawing-add-button').disabled
        ).toBe(true);

        setupAnimationSpy.mockRestore();
    });

    test('selectDrawing resumes a repaint deferred during its suppressed layer swap', async () => {
        const targetContainer = document.createElement('div');
        document.body.appendChild(targetContainer);
        const setupAnimationSpy = jest
            .spyOn(canvas.axesManager, '_setupAnimation')
            .mockImplementation((newSettings) => {
                canvas.axesManager.variationSettings = { ...newSettings };
            });
        const requestRepaintAfterCompileSpy = jest
            .spyOn(canvas, 'requestRepaintAfterCompile')
            .mockImplementation(() => {});
        canvas.propertiesSection = targetContainer;
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.axesManager.variationSettings = { wght: 60 };
        canvas.hasDeferredRenderRequest = true;

        await canvas.displayStationsList(targetContainer, false);

        const stationDrawing = currentFontSpy.mock.results
            .at(-1)
            .value.fontModel.findGlyph('A')
            .findDrawingById('master-layer');

        await canvas.outlineEditor.selectDrawing(stationDrawing);

        expect(canvas.renderSuppressed).toBe(false);
        expect(requestRepaintAfterCompileSpy).toHaveBeenCalledTimes(1);

        requestRepaintAfterCompileSpy.mockRestore();
        setupAnimationSpy.mockRestore();
    });

    test('selectDrawing disables the create-layer button on the first click after deleting an intermediate layer', async () => {
        const targetContainer = document.createElement('div');
        document.body.appendChild(targetContainer);
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        currentFontSpy.mockReturnValue(currentFont);
        fetchGlyphDataSpy.mockResolvedValue({
            glyphName: 'A',
            layers: font
                .findGlyph('A')
                .drawings.map((drawing) => drawing.toJSON())
        });
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const animateSpy = jest
            .spyOn(canvas, 'animateToLocation')
            .mockImplementation(async (location) => {
                canvas.axesManager.variationSettings = { ...location };
                canvas.outlineEditor.selectedDrawingId = null;
                canvas.outlineEditor.drawingData = {
                    width: 520,
                    shapes: [],
                    anchors: [],
                    guides: [],
                    isInterpolated: true
                };
                canvas.outlineEditor.updateDrawingSelection();
            });
        const setupAnimationSpy = jest
            .spyOn(canvas.axesManager, '_setupAnimation')
            .mockImplementation(() => {});

        canvas.propertiesSection = targetContainer;
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.axesManager.variationSettings = { wght: 50 };

        await canvas.displayStationsList(targetContainer, false);
        await canvas.outlineEditor.deleteDrawingById('brace-layer');

        const resolvedStationDrawing = currentFont.fontModel
            .findGlyph('A')
            .findDrawingById('master-layer');

        await canvas.outlineEditor.selectDrawing(resolvedStationDrawing);

        expect(canvas.axesManager.variationSettings).toEqual({ wght: 50 });
        expect(canvas.outlineEditor.selectedDrawingId).toBe('master-layer');
        expect(
            targetContainer.querySelector('.editor-drawing-add-button').disabled
        ).toBe(true);

        dirtySpy.mockRestore();
        forceFullWorkerCacheUpdateSpy.mockRestore();
        setupAnimationSpy.mockRestore();
        animateSpy.mockRestore();
    });

    test('autoSelectMatchingDrawing re-enables the create-layer button when already interpolating between stored layer locations', async () => {
        const targetContainer = document.createElement('div');
        canvas.propertiesSection = targetContainer;
        canvas.outlineEditor.active = true;
        canvas.axesManager.variationSettings = { wght: 0 };

        await canvas.displayStationsList(targetContainer);

        const addButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(addButton).toBeTruthy();
        expect(addButton.disabled).toBe(true);

        canvas.outlineEditor.selectedDrawingId = null;
        canvas.axesManager.variationSettings = { wght: 60 };
        addButton.disabled = true;

        await canvas.outlineEditor.autoSelectMatchingDrawing();

        expect(canvas.outlineEditor.selectedDrawingId).toBe(null);
        expect(addButton.disabled).toBe(false);
    });

    test('paints object-model geometry in color when a slider drag hits an exact layer', async () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.outlineEditor.drawingData = {
            width: 510,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: true
        };
        canvas.outlineEditor.glyphStack = '';
        canvas.axesManager.isSliderActive = true;
        canvas.axesManager.variationSettings = { wght: 50 };
        const applyRustSpy = jest.spyOn(
            canvas.outlineEditor,
            'applyRustDrawingData'
        );
        const interpolateCurrentSpy = jest.spyOn(
            canvas.outlineEditor,
            'interpolateCurrentGlyph'
        );

        canvas.outlineEditor.onSliderChange('wght', 50);
        await canvas.outlineEditor.autoSelectMatchingDrawing();

        expect(interpolateCurrentSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.selectedDrawingId).toBe('brace-layer');
        expect(canvas.outlineEditor.isInterpolating).toBe(true);
        expect(canvas.outlineEditor.drawingData.isInterpolated).toBe(false);
        expect(canvas.outlineEditor.drawingData.width).toBe(520);
        expect(canvas.outlineEditor.isPaintingInterpolatedPreview()).toBe(
            false
        );
        expect(applyRustSpy).not.toHaveBeenCalled();

        interpolateCurrentSpy.mockRestore();
        applyRustSpy.mockRestore();
    });

    test('paints the object-model layer from the slider target while variation settings are still easing', async () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.outlineEditor.drawingData = {
            width: 510,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: true
        };
        canvas.outlineEditor.glyphStack = '';
        canvas.axesManager.isSliderActive = true;
        canvas.axesManager.isAnimating = true;
        canvas.axesManager.variationSettings = { wght: 41 };
        canvas.axesManager.animationTargetValues = { wght: 50 };

        canvas.outlineEditor.onSliderChange('wght', 50);
        await canvas.outlineEditor.autoSelectMatchingDrawing();

        expect(canvas.outlineEditor.selectedDrawingId).toBe('brace-layer');
        expect(canvas.outlineEditor.drawingData.isInterpolated).toBe(false);
        expect(canvas.outlineEditor.drawingData.width).toBe(520);
        expect(canvas.outlineEditor.isInterpolating).toBe(true);
    });

    test('does not apply in-flight interpolation over an exact layer hit while dragging', async () => {
        const firstRequest = {};
        firstRequest.promise = new Promise((resolve) => {
            firstRequest.resolve = resolve;
        });
        interpolateSpy.mockImplementationOnce(() => firstRequest.promise);
        const applyRustSpy = jest.spyOn(
            canvas.outlineEditor,
            'applyRustDrawingData'
        );

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.outlineEditor.drawingData = {
            width: 510,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: true
        };
        canvas.outlineEditor.glyphStack = '';
        canvas.axesManager.isSliderActive = true;
        canvas.axesManager.variationSettings = { wght: 30 };

        const inFlight = canvas.outlineEditor.interpolateCurrentGlyph();

        canvas.axesManager.isAnimating = true;
        canvas.axesManager.variationSettings = { wght: 41 };
        canvas.axesManager.animationTargetValues = { wght: 50 };
        canvas.outlineEditor.onSliderChange('wght', 50);
        await canvas.outlineEditor.autoSelectMatchingDrawing();

        firstRequest.resolve({
            width: 999.75,
            shapes: [],
            anchors: [],
            guides: []
        });
        await inFlight;

        expect(canvas.outlineEditor.selectedDrawingId).toBe('brace-layer');
        expect(canvas.outlineEditor.drawingData.width).toBe(520);
        expect(canvas.outlineEditor.drawingData.isInterpolated).toBe(false);
        expect(canvas.outlineEditor.isInterpolating).toBe(true);
        expect(applyRustSpy).not.toHaveBeenCalled();

        applyRustSpy.mockRestore();
    });

    test('tracks unlinked layers per glyph and updates the summary toggle in the layers list', async () => {
        const targetContainer = document.createElement('div');
        const selectDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'selectDrawing')
            .mockResolvedValue();
        canvas.outlineEditor.active = true;

        await canvas.displayStationsList(targetContainer);

        const summaryToggle = targetContainer.querySelector(
            '.editor-drawings-header .editor-drawing-link-summary-toggle'
        );
        const stationToggle = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="master-layer"] .editor-drawing-link-toggle'
        );
        const braceToggle = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="brace-layer"] .editor-drawing-link-toggle'
        );

        expect(summaryToggle).toBeTruthy();
        expect(stationToggle).toBeTruthy();
        expect(braceToggle).toBeTruthy();
        expect(summaryToggle.getAttribute('data-linked')).toBe('true');
        expect(stationToggle.getAttribute('data-linked')).toBe('true');
        expect(braceToggle.getAttribute('data-linked')).toBe('true');

        stationToggle.click();

        expect(selectDrawingSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.isDrawingLinked('master-layer', 'A')).toBe(
            false
        );
        expect(canvas.outlineEditor.isDrawingLinked('brace-layer', 'A')).toBe(
            true
        );
        expect(summaryToggle.getAttribute('data-linked')).toBe('false');
        expect(stationToggle.getAttribute('data-linked')).toBe('false');
        expect(braceToggle.getAttribute('data-linked')).toBe('true');

        summaryToggle.click();

        expect(
            canvas.outlineEditor.areAllDrawingsLinked(
                ['master-layer', 'brace-layer'],
                'A'
            )
        ).toBe(true);
        expect(summaryToggle.getAttribute('data-linked')).toBe('true');
        expect(stationToggle.getAttribute('data-linked')).toBe('true');
        expect(braceToggle.getAttribute('data-linked')).toBe('true');

        summaryToggle.click();

        expect(canvas.outlineEditor.isDrawingLinked('master-layer', 'A')).toBe(
            false
        );
        expect(canvas.outlineEditor.isDrawingLinked('brace-layer', 'A')).toBe(
            false
        );
        expect(summaryToggle.getAttribute('data-linked')).toBe('false');
        expect(stationToggle.getAttribute('data-linked')).toBe('false');
        expect(braceToggle.getAttribute('data-linked')).toBe('false');

        selectDrawingSpy.mockRestore();
    });

    test('reuses the same linkage state for a glyph in nested component editing as at root level', async () => {
        const targetContainer = document.createElement('div');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.setDrawingLinked(
            'component-layer',
            false,
            'componentGlyph'
        );
        canvas.outlineEditor.glyphStack =
            'A@master-layer>componentGlyph@component-layer';
        canvas.outlineEditor.currentGlyphName = 'componentGlyph';

        await canvas.displayStationsList(targetContainer);

        const nestedDrawingToggle = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="component-layer"] .editor-drawing-link-toggle'
        );
        const summaryToggle = targetContainer.querySelector(
            '.editor-drawings-header .editor-drawing-link-summary-toggle'
        );

        expect(nestedDrawingToggle).toBeTruthy();
        expect(nestedDrawingToggle.getAttribute('data-linked')).toBe('false');
        expect(summaryToggle.getAttribute('data-linked')).toBe('false');
    });

    test('shows broken_image next to the link toggle for incompatible non-active layers and recalculates when the active layer changes', async () => {
        const targetContainer = document.createElement('div');
        const incompatibleFont = makeComponentFont();
        const glyph = incompatibleFont.findGlyph('A');
        glyph.findDrawingById('brace-layer').addPath(true);

        currentFontSpy.mockReturnValue({ fontModel: incompatibleFont });
        fetchGlyphDataSpy.mockResolvedValue({
            glyphName: 'A',
            layers: glyph.drawings.map((drawing) => drawing.toJSON())
        });
        canvas.outlineEditor.active = true;

        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        await canvas.displayStationsList(targetContainer);

        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="brace-layer"] .editor-drawing-link-toggle'
            )
        ).toBeTruthy();
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="brace-layer"] .editor-drawing-compatibility-indicator .material-symbols-outlined'
            )?.textContent
        ).toBe('broken_image');
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="master-layer"] .editor-drawing-compatibility-indicator'
            )
        ).toBeFalsy();

        targetContainer.replaceChildren();
        canvas.outlineEditor.selectedDrawingId = 'brace-layer';
        await canvas.displayStationsList(targetContainer);

        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="master-layer"] .editor-drawing-link-toggle'
            )
        ).toBeTruthy();
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="master-layer"] .editor-drawing-compatibility-indicator .material-symbols-outlined'
            )?.textContent
        ).toBe('broken_image');
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="brace-layer"] .editor-drawing-compatibility-indicator'
            )
        ).toBeFalsy();
    });

    test('refreshes the layers list compatibility state when switching the active layer', async () => {
        const incompatibleFont = makeComponentFont();
        const glyph = incompatibleFont.findGlyph('A');
        const stationDrawing = glyph.findDrawingById('master-layer');
        const freeDrawing = glyph.findDrawingById('brace-layer');
        glyph.findDrawingById('brace-layer').addPath(true);

        currentFontSpy.mockReturnValue({ fontModel: incompatibleFont });
        fetchGlyphDataSpy.mockResolvedValue({
            glyphName: 'A',
            layers: glyph.drawings.map((drawing) => drawing.toJSON())
        });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';

        const updateSpy = jest
            .spyOn(canvas, 'updatePropertiesUI')
            .mockResolvedValue();

        await canvas.outlineEditor.selectDrawing(freeDrawing);

        expect(updateSpy).toHaveBeenCalled();
        expect(canvas.outlineEditor.selectedDrawingId).toBe('brace-layer');

        updateSpy.mockRestore();

        const targetContainer = document.createElement('div');
        await canvas.displayStationsList(targetContainer);

        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="brace-layer"] .editor-drawing-compatibility-indicator'
            )
        ).toBeFalsy();
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="master-layer"] .editor-drawing-link-toggle'
            )
        ).toBeTruthy();
        expect(
            targetContainer.querySelector(
                '.editor-drawing-item[data-drawing-id="master-layer"] .editor-drawing-compatibility-indicator .material-symbols-outlined'
            )?.textContent
        ).toBe('broken_image');
    });

    test('refreshes the layers list when drawingFingerprintChanged is emitted for the current glyph', async () => {
        canvas.outlineEditor.active = true;
        const updateSpy = jest
            .spyOn(canvas, 'updatePropertiesUI')
            .mockResolvedValue();

        window.dispatchEvent(
            new CustomEvent('drawingFingerprintChanged', {
                detail: {
                    glyphName: 'A',
                    layerId: 'master-layer'
                }
            })
        );

        await Promise.resolve();

        expect(updateSpy).toHaveBeenCalled();

        updateSpy.mockRestore();
    });

    test('createInterpolatedDrawing materializes a populated master-bound layer from interpolation data', async () => {
        const font = makeComponentFont();
        const glyph = font.findGlyph('A');
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordChange: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const selectDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'selectDrawing')
            .mockResolvedValue();

        glyph.removeDrawing(
            glyph.drawings.findIndex((drawing) => drawing.id === 'master-layer')
        );
        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;

        try {
            const newDrawing =
                await canvas.outlineEditor.createInterpolatedDrawing({
                    glyphName: 'A',
                    userspaceLocation: { wght: 0 },
                    stationId: 'master-1',
                    designLocation: { wght: 0 },
                    isStationBound: true,
                    extrapolate: true
                });

            expect(newDrawing.id).toBe('master-1');
            const storedDrawing = font
                .findGlyph('A')
                .findDrawingById(newDrawing.id);

            expect(storedDrawing).toBeTruthy();
            expect(storedDrawing.station.type).toBe('DefaultForMaster');
            expect(storedDrawing.width).toBe(999.75);
            expect(storedDrawing.shapes.length).toBeGreaterThan(0);
            expect(storedDrawing.anchors[0].x).toBe(999.9);
            expect(currentFont.markDirty).toHaveBeenCalled();
            expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenCalledWith(
                'A',
                'Create interpolated drawing sync',
                undefined,
                undefined,
                newDrawing.id,
                undefined,
                undefined,
                'drawing-create',
                'drawing-create',
                null
            );
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
            expect(selectDrawingSpy).toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            selectDrawingSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('creates and deletes intermediate layers through a feature-variation glyph view', async () => {
        const font = makeComponentFont();
        const glyph = font.findGlyph('A');
        const featureVariation = glyph.addFeatureVariation([{ min: 100 }]);
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const selectDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'selectDrawing')
            .mockResolvedValue();
        const featureGlyphName = 'A.feaVar.0';

        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.glyphStack = `${featureGlyphName}@${featureVariation.drawings[0].id}`;

        try {
            const familyDrawingIds = featureVariation.drawings.map(
                (drawing) => drawing.id
            );
            const intermediate =
                await canvas.outlineEditor.createInterpolatedDrawing({
                    glyphName: featureGlyphName,
                    userspaceLocation: { wght: 50 },
                    stationId: 'master-1',
                    designLocation: { wght: 50 },
                    isStationBound: false,
                    extrapolate: true
                });

            expect(intermediate).toBeTruthy();
            expect(
                featureVariation.findDrawingById(intermediate.id)
            ).toBeTruthy();
            expect(
                glyph.drawings.find((drawing) => drawing.id === intermediate.id)
            ).toBeUndefined();
            expect(intermediate.station.type).toBe('AssociatedWithMaster');
            expect(
                intermediate.format_specific?.['com.schriftgestalt.Glyphs.attr']
                    ?.axisRules
            ).toEqual([{ min: 100 }]);
            expect(
                intermediate.format_specific?.['counterpunch.worker-metadata']
            ).toEqual({ version: 1 });
            expect(interpolateSpy).toHaveBeenLastCalledWith(
                'A',
                { wght: 50 },
                true,
                familyDrawingIds
            );
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenCalledWith(
                'A',
                'Create interpolated drawing sync',
                undefined,
                undefined,
                intermediate.id,
                undefined,
                undefined,
                'drawing-create',
                'drawing-create',
                null
            );

            const freeDrawingId = intermediate.id;
            const deleted = await canvas.outlineEditor.deleteDrawingById(
                freeDrawingId,
                { glyphName: featureGlyphName }
            );

            expect(deleted).toBe(true);
            expect(
                featureVariation.findDrawingById(freeDrawingId)
            ).toBeUndefined();
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenLastCalledWith(
                'A',
                'Delete drawing sync',
                undefined,
                undefined,
                freeDrawingId,
                undefined,
                undefined,
                'drawing-delete',
                'drawing-delete',
                null
            );
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            selectDrawingSpy.mockRestore();
            dirtySpy.mockRestore();
        }
    });

    test('deleteDrawingById keeps a deleted selected master layer as a missing master selection', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const animateSpy = jest
            .spyOn(canvas, 'animateToLocation')
            .mockResolvedValue();

        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.glyphStack = 'A@master-layer';

        try {
            const deleted =
                await canvas.outlineEditor.deleteDrawingById('master-layer');

            expect(deleted).toBe(true);
            expect(
                font.findGlyph('A').findDrawingById('master-layer')
            ).toBeUndefined();
            expect(canvas.outlineEditor.selectedDrawingId).toBeNull();
            expect(canvas.outlineEditor.getCurrentDrawingId()).toBeNull();
            expect(canvas.outlineEditor.glyphStack).toBe(
                'A@missing_interpolation'
            );
            expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenCalledWith(
                'A',
                'Delete drawing sync',
                undefined,
                undefined,
                expect.any(String),
                undefined,
                undefined,
                'drawing-delete',
                'drawing-delete',
                null
            );
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
            expect(animateSpy).toHaveBeenCalledWith({ wght: 0 }, 10);
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            animateSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('deleteDrawingById clears stale pending layer-switch animation before falling back to interpolation', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const animateSpy = jest
            .spyOn(canvas, 'animateToLocation')
            .mockResolvedValue();

        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;
        canvas.outlineEditor.selectedDrawingId = 'brace-layer';
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.glyphStack = 'A@brace-layer';
        canvas.outlineEditor.isDrawingSwitchAnimating = true;
        canvas.outlineEditor.targetDrawingData = {
            width: 520,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        try {
            const deleted =
                await canvas.outlineEditor.deleteDrawingById('brace-layer');

            expect(deleted).toBe(true);
            expect(canvas.outlineEditor.selectedDrawingId).toBeNull();
            expect(canvas.outlineEditor.getCurrentDrawingId()).toBeNull();
            expect(canvas.outlineEditor.glyphStack).toBe(
                'A@missing_interpolation'
            );
            expect(canvas.outlineEditor.isDrawingSwitchAnimating).toBe(false);
            expect(canvas.outlineEditor.targetDrawingData).toBeNull();
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
            expect(animateSpy).toHaveBeenCalledWith({ wght: 50 }, 10);
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            animateSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('deleteDrawingById deletes from the requested glyph instead of the current layer-list glyph', async () => {
        const font = makeComponentFont();
        const extraFont = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [],
            glyphs: [
                {
                    name: 'B',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'brace-layer',
                            name: '{50}',
                            width: 610,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 50 },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Aux' }
            },
            note: '',
            date: '2026-03-22',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        const glyphA = font.findGlyph('A');
        const glyphB = extraFont.findGlyph('B');
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();

        font.getRustDocView().glyphs.push(glyphB.toJSON());
        font._glyphWrappers = null;
        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;
        canvas.outlineEditor.currentGlyphName = 'A';

        try {
            const deleted = await canvas.outlineEditor.deleteDrawingById(
                'brace-layer',
                {
                    glyphName: 'B'
                }
            );

            expect(deleted).toBe(true);
            expect(glyphA.findDrawingById('brace-layer')).toBeTruthy();
            expect(
                font.findGlyph('B').findDrawingById('brace-layer')
            ).toBeUndefined();
            expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenCalledWith(
                'B',
                'Delete drawing sync',
                undefined,
                undefined,
                'brace-layer',
                undefined,
                undefined,
                'drawing-delete',
                'drawing-delete',
                null
            );
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('deleteDrawingById removes the requested master layer when raw layer storage order differs from display order', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { dflt: 'Weight' },
                    tag: 'wght',
                    min: 200,
                    default: 400,
                    max: 800
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { dflt: 'ExtraLight' },
                    location: { wght: 200 }
                },
                {
                    id: 'master-2',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 }
                },
                {
                    id: 'master-3',
                    name: { dflt: 'ExtraBold' },
                    location: { wght: 800 }
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'master-layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'master-layer-3',
                            width: 700,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-3'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'master-layer-2',
                            width: 600,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-2'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        });
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const animateSpy = jest
            .spyOn(canvas, 'animateToLocation')
            .mockResolvedValue();

        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;
        canvas.outlineEditor.selectedDrawingId = 'master-layer-2';
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.glyphStack = 'A@master-layer-2';

        try {
            const deleted =
                await canvas.outlineEditor.deleteDrawingById('master-layer-2');

            expect(deleted).toBe(true);
            expect(
                font.findGlyph('A').findDrawingById('master-layer-2')
            ).toBeUndefined();
            expect(
                font.findGlyph('A').findDrawingById('master-layer-3')
            ).toBeTruthy();
            expect(canvas.outlineEditor.selectedDrawingId).toBeNull();
            expect(canvas.outlineEditor.getCurrentDrawingId()).toBeNull();
            expect(canvas.outlineEditor.glyphStack).toBe(
                'A@missing_interpolation'
            );
            expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenCalledWith(
                'A',
                'Delete drawing sync',
                undefined,
                undefined,
                expect.any(String),
                undefined,
                undefined,
                'drawing-delete',
                'drawing-delete',
                null
            );
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
            expect(animateSpy).toHaveBeenCalledWith({ wght: 400 }, 10);
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            animateSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('layer rows expose the internal layer id and glyph name used by context-menu actions', async () => {
        const targetContainer = document.createElement('div');

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';

        await canvas.displayStationsList(targetContainer);

        const braceRow = targetContainer.querySelector(
            '.editor-drawing-item[data-drawing-id="brace-layer"]'
        );

        expect(braceRow).toBeTruthy();
        expect(braceRow.getAttribute('data-drawing-id')).toBe('brace-layer');
        expect(braceRow.getAttribute('data-glyph-name')).toBe('A');
    });

    test('reinterpolateDrawingById batches delete and recreate into one committed transaction', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const selectDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'selectDrawing')
            .mockResolvedValue();
        const originalAutoCompileManager = window.autoCompileManager;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const beginTransactionSpy = jest.fn();
        const endTransactionSpy = jest.fn();
        const syncGlyphFromJsonSpy = jest.fn();

        window.patchSyncEngine = {
            beginTransaction: beginTransactionSpy,
            endTransaction: endTransactionSpy,
            syncGlyphFromJson: syncGlyphFromJsonSpy,
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordChange: jest.fn()
        };

        currentFontSpy.mockReturnValue(currentFont);
        canvas.outlineEditor.selectedDrawingId = 'brace-layer';
        try {
            const recreatedDrawing =
                await canvas.outlineEditor.reinterpolateDrawingById(
                    'brace-layer'
                );

            expect(interpolateSpy).toHaveBeenCalledWith(
                'A',
                { wght: 50 },
                true
            );
            expect(recreatedDrawing.id).toBe('brace-layer');
            expect(
                font.findGlyph('A').findDrawingById('brace-layer').width
            ).toBe(999.75);
            expect(currentFont.markDirty).toHaveBeenCalledTimes(3);
            expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
            expect(
                window.autoCompileManager.checkAndSchedule
            ).not.toHaveBeenCalled();
            expect(beginTransactionSpy).toHaveBeenCalledWith(
                'Reinterpolate drawing',
                null,
                expect.objectContaining({
                    compileChangeSource: 'station-reinterpolate-batch',
                    compileEditType: null
                })
            );
            expect(syncGlyphFromJsonSpy).toHaveBeenCalledWith(
                'A',
                'Reinterpolate drawing sync',
                undefined,
                undefined,
                recreatedDrawing.id,
                undefined,
                undefined,
                'drawing-reinterpolate',
                'drawing-reinterpolate',
                null
            );
            expect(endTransactionSpy).toHaveBeenCalledTimes(1);
            expect(selectDrawingSpy).not.toHaveBeenCalled();
            expect(canvas.outlineEditor.drawingData.width).toBe(999.75);
        } finally {
            window.autoCompileManager = originalAutoCompileManager;
            window.patchSyncEngine = originalPatchSyncEngine;
            selectDrawingSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('reinterpolateDrawingById tolerates non-cloneable source layer payloads', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const freeDrawing = font.findGlyph('A').findDrawingById('brace-layer');
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const originalAutoCompileManager = window.autoCompileManager;
        const originalChangeBridge = window.changeBridge;

        freeDrawing.toJSON().format_specific = {
            keep: 'value',
            inspectorWindow: window
        };

        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };
        window.changeBridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordChange: jest.fn()
        };

        currentFontSpy.mockReturnValue(currentFont);

        try {
            await expect(
                canvas.outlineEditor.reinterpolateDrawingById('brace-layer', {
                    selectNewDrawing: false
                })
            ).resolves.toMatchObject({ id: 'brace-layer', width: 999.75 });

            expect(
                font.findGlyph('A').findDrawingById('brace-layer').width
            ).toBe(999.75);
        } finally {
            window.autoCompileManager = originalAutoCompileManager;
            window.changeBridge = originalChangeBridge;
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('reinterpolateDrawingById refreshes the currently selected same-id layer without pending switch animation', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const updatePropertyPanelSpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const renderSpy = jest
            .spyOn(canvas, 'render')
            .mockImplementation(() => {});
        const bridgeSyncSpy = jest.fn();
        const originalAutoCompileManager = window.autoCompileManager;
        const originalChangeBridge = window.changeBridge;

        window.autoCompileManager = {
            checkAndSchedule: jest.fn()
        };
        window.changeBridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: bridgeSyncSpy,
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordChange: jest.fn()
        };

        currentFontSpy.mockReturnValue(currentFont);

        const freeDrawing = font.findGlyph('A').findDrawingById('brace-layer');
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'brace-layer';
        canvas.outlineEditor.buildGlyphStack('A', 'brace-layer', []);
        canvas.outlineEditor.drawingData = freeDrawing.toJSON();
        canvas.outlineEditor.targetDrawingData = {
            width: 1,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.isDrawingSwitchAnimating = true;

        try {
            const recreatedDrawing =
                await canvas.outlineEditor.reinterpolateDrawingById(
                    'brace-layer',
                    {
                        glyphName: 'A',
                        selectNewDrawing: true
                    }
                );

            expect(recreatedDrawing.id).toBe('brace-layer');
            expect(canvas.outlineEditor.selectedDrawingId).toBe('brace-layer');
            expect(canvas.outlineEditor.isDrawingSwitchAnimating).toBe(false);
            expect(canvas.outlineEditor.targetDrawingData).toBeNull();
            expect(canvas.outlineEditor.drawingData.width).toBe(999.75);
            expect(bridgeSyncSpy).toHaveBeenCalledWith(
                'A',
                'Reinterpolate drawing sync',
                undefined,
                undefined,
                'brace-layer',
                undefined,
                undefined,
                'drawing-reinterpolate',
                'drawing-reinterpolate',
                null
            );
        } finally {
            window.autoCompileManager = originalAutoCompileManager;
            window.changeBridge = originalChangeBridge;
            renderSpy.mockRestore();
            updatePropertyPanelSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
        }
    });

    test('reinterpolateDrawingById uses the Rust-authored Yjs batch path when the bridge supports it', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const originalFontModel = window.currentFontModel;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const rustBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateDrawingBatch')
            .mockResolvedValue({
                update: new Uint8Array([9, 8, 7]),
                metadata: {
                    changedGlyphs: ['A'],
                    layerTargets: [
                        {
                            glyphName: 'A',
                            layerId: 'brace-layer'
                        }
                    ],
                    layerOperations: [
                        {
                            glyphName: 'A',
                            layerId: 'brace-layer',
                            oldValue: { id: 'brace-layer', width: 700 },
                            newValue: { id: 'brace-layer', width: 888.5 }
                        }
                    ],
                    mastersOperation: null
                }
            });
        const applyLocalGeneratedYjsUpdateSpy = jest.fn(
            (_update, operations) => {
                const drawingOperation = operations.find(
                    (operation) =>
                        Array.isArray(operation.path) &&
                        operation.path[0] === 'glyphs' &&
                        operation.path[1] === 'A' &&
                        operation.path[2] === 'layers' &&
                        operation.path[3] === 'brace-layer'
                );
                if (!drawingOperation) {
                    return;
                }

                const drawing = font
                    .findGlyph('A')
                    .findDrawingById('brace-layer');
                drawing.width = drawingOperation.newValue.width;
            }
        );

        window.currentFontModel = font;
        window.patchSyncEngine = {
            applyLocalGeneratedYjsUpdate: applyLocalGeneratedYjsUpdateSpy,
            recordChange: jest.fn()
        };
        currentFontSpy.mockReturnValue(currentFont);

        try {
            const recreatedDrawing =
                await canvas.outlineEditor.reinterpolateDrawingById(
                    'brace-layer',
                    {
                        glyphName: 'A',
                        selectNewDrawing: false
                    }
                );

            expect(rustBatchSpy).toHaveBeenCalledWith('A', 'brace-layer');
            expect(applyLocalGeneratedYjsUpdateSpy).toHaveBeenCalledWith(
                expect.any(Uint8Array),
                expect.arrayContaining([
                    expect.objectContaining({
                        path: ['glyphs', 'A', 'layers', 'brace-layer'],
                        applyMode: 'drawing-snapshot'
                    })
                ]),
                'Reinterpolate drawing sync'
            );
            expect(recreatedDrawing.id).toBe('brace-layer');
            expect(recreatedDrawing.width).toBe(889);
            expect(currentFont.markDirty).toHaveBeenCalledWith(
                'drawing-reinterpolate',
                { change: ['A'] }
            );
        } finally {
            window.currentFontModel = originalFontModel;
            window.patchSyncEngine = originalPatchSyncEngine;
            rustBatchSpy.mockRestore();
            dirtySpy.mockRestore();
        }
    });

    test('reinterpolateAllDrawingsForStation applies one Rust-authored Yjs batch through the bridge', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            requestRecompileWithoutDataChange: jest.fn(),
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const originalFontModel = window.currentFontModel;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const originalWindowFontManager = window.fontManager;
        window.fontManager = fontManager;
        const applyLocalGeneratedYjsUpdateSpy = jest.fn();
        const rustBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateStationDrawingsBatch')
            .mockResolvedValue({
                update: new Uint8Array([1, 2, 3]),
                metadata: {
                    changedGlyphs: ['componentGlyph', 'A'],
                    layerTargets: [
                        {
                            glyphName: 'componentGlyph',
                            layerId: 'component-layer'
                        },
                        { glyphName: 'A', layerId: 'master-layer' }
                    ],
                    layerOperations: [
                        {
                            glyphName: 'componentGlyph',
                            layerId: 'component-layer',
                            oldValue: { id: 'component-layer', width: 300 },
                            newValue: { id: 'component-layer', width: 333.5 }
                        },
                        {
                            glyphName: 'A',
                            layerId: 'master-layer',
                            oldValue: { id: 'master-layer', width: 500 },
                            newValue: { id: 'master-layer', width: 999.75 }
                        }
                    ],
                    mastersOperation: null
                }
            });

        window.currentFontModel = font;
        window.patchSyncEngine = {
            applyLocalGeneratedYjsUpdate: applyLocalGeneratedYjsUpdateSpy
        };

        currentFontSpy.mockReturnValue(currentFont);

        try {
            await canvas.outlineEditor.reinterpolateAllDrawingsForStation(
                'master-1'
            );

            expect(rustBatchSpy).toHaveBeenCalledWith('master-1');
            expect(applyLocalGeneratedYjsUpdateSpy).toHaveBeenCalledWith(
                expect.any(Uint8Array),
                expect.arrayContaining([
                    expect.objectContaining({
                        path: [
                            'glyphs',
                            'componentGlyph',
                            'layers',
                            'component-layer'
                        ],
                        applyMode: 'drawing-snapshot',
                        workerReplayTargets: [
                            {
                                glyphName: 'componentGlyph',
                                layerId: 'component-layer'
                            }
                        ]
                    }),
                    expect.objectContaining({
                        path: ['glyphs', 'A', 'layers', 'master-layer'],
                        applyMode: 'drawing-snapshot',
                        workerReplayTargets: [
                            {
                                glyphName: 'A',
                                layerId: 'master-layer'
                            }
                        ]
                    })
                ]),
                'Reinterpolate drawing batch sync'
            );
        } finally {
            window.currentFontModel = originalFontModel;
            window.patchSyncEngine = originalPatchSyncEngine;
            window.fontManager = originalWindowFontManager;
            rustBatchSpy.mockRestore();
            dirtySpy.mockRestore();
        }
    });

    test('reinterpolateAllDrawingsForStation turns a worker refusal into “nothing was changed” and writes nothing', async () => {
        const font = makeComponentFont();
        const originalFontModel = window.currentFontModel;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const originalWindowFontManager = window.fontManager;
        window.fontManager = fontManager;
        const applyLocalGeneratedYjsUpdateSpy = jest.fn();
        const rustBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateStationDrawingsBatch')
            .mockRejectedValue(new Error('drawing A/master-layer failed'));
        window.currentFontModel = font;
        window.patchSyncEngine = {
            applyLocalGeneratedYjsUpdate: applyLocalGeneratedYjsUpdateSpy
        };
        const before = JSON.stringify(font.findGlyph('A').toJSON());

        try {
            await expect(
                canvas.outlineEditor.reinterpolateAllDrawingsForStation(
                    'master-1'
                )
            ).rejects.toThrow(
                'Couldn’t reinterpolate the station’s drawings, so nothing was changed: drawing A/master-layer failed'
            );
            expect(applyLocalGeneratedYjsUpdateSpy).not.toHaveBeenCalled();
            expect(JSON.stringify(font.findGlyph('A').toJSON())).toBe(before);
        } finally {
            window.currentFontModel = originalFontModel;
            window.patchSyncEngine = originalPatchSyncEngine;
            window.fontManager = originalWindowFontManager;
            rustBatchSpy.mockRestore();
        }
    });

    test('reinterpolateAllDrawingsForStation without the change engine refuses instead of going drawing by drawing', async () => {
        const font = makeComponentFont();
        const originalPatchSyncEngine = window.patchSyncEngine;
        const singleSpy = jest.spyOn(
            canvas.outlineEditor,
            'reinterpolateDrawingById'
        );
        window.patchSyncEngine = undefined;
        currentFontSpy.mockReturnValue({ fontModel: font });

        try {
            await expect(
                canvas.outlineEditor.reinterpolateAllDrawingsForStation(
                    'master-1'
                )
            ).rejects.toThrow(/so nothing was changed/);
            expect(singleSpy).not.toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            singleSpy.mockRestore();
        }
    });

    test('reinterpolateDrawingById shows a worker refusal and leaves the drawing as it was', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalFontModel = window.currentFontModel;
        const originalPatchSyncEngine = window.patchSyncEngine;
        const errorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});
        const rustBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateDrawingBatch')
            .mockRejectedValue(new Error('the font has no such drawing'));
        const applyLocalGeneratedYjsUpdateSpy = jest.fn();
        window.currentFontModel = font;
        window.patchSyncEngine = {
            applyLocalGeneratedYjsUpdate: applyLocalGeneratedYjsUpdateSpy,
            recordChange: jest.fn()
        };
        currentFontSpy.mockReturnValue(currentFont);
        const before = JSON.stringify(
            font.findGlyph('A').findDrawingById('brace-layer').toJSON()
        );

        try {
            await expect(
                canvas.outlineEditor.reinterpolateDrawingById('brace-layer', {
                    glyphName: 'A',
                    selectNewDrawing: false
                })
            ).resolves.toBeNull();
            expect(applyLocalGeneratedYjsUpdateSpy).not.toHaveBeenCalled();
            expect(
                JSON.stringify(
                    font.findGlyph('A').findDrawingById('brace-layer').toJSON()
                )
            ).toBe(before);
            const shown = [
                ...document.querySelectorAll(
                    '.font-window-notice > span:first-child'
                )
            ].map((span) => span.textContent);
            expect(shown).toContain(
                'Couldn’t reinterpolate the drawing, so nothing was changed: the font has no such drawing'
            );
        } finally {
            window.currentFontModel = originalFontModel;
            window.patchSyncEngine = originalPatchSyncEngine;
            rustBatchSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    test('interpolateCurrentGlyph enables extrapolation for a selected missing master slot', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { dflt: 'Weight' },
                    tag: 'wght',
                    min: 200,
                    default: 400,
                    max: 800
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { dflt: 'Thin' },
                    location: { wght: 200 }
                },
                {
                    id: 'master-2',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 }
                },
                {
                    id: 'master-3',
                    name: { dflt: 'Bold' },
                    location: { wght: 800 }
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'master-layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'master-layer-2',
                            width: 600,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-2'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        });
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const interpolateSpy =
            fontInterpolation.interpolateGlyph.mockResolvedValue({
                width: 700,
                shapes: [],
                anchors: [],
                guides: [],
                _interpolationLocation: { wght: 800 }
            });

        currentFontSpy.mockReturnValue(currentFont);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.axesManager.variationSettings = { wght: 800 };

        await canvas.outlineEditor.interpolateCurrentGlyph(true);

        expect(interpolateSpy).toHaveBeenCalledWith('A', { wght: 800 }, true);

        interpolateSpy.mockReset();
    });

    test('coalesces rapid interpolation requests and renders the latest queued location', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const firstRequest = {};
        firstRequest.promise = new Promise((resolve) => {
            firstRequest.resolve = resolve;
        });
        const interpolateSpy = fontInterpolation.interpolateGlyph
            .mockImplementationOnce(() => firstRequest.promise)
            .mockResolvedValue({
                width: 720,
                shapes: [],
                anchors: [],
                guides: []
            });
        const applySpy = jest.spyOn(
            canvas.outlineEditor,
            'applyRustDrawingData'
        );

        currentFontSpy.mockReturnValue(currentFont);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.axesManager.variationSettings = { wght: 500 };

        // First call starts interpolation — captured by pending mock
        const first = canvas.outlineEditor.interpolateCurrentGlyph();

        // Subsequent calls while in-flight are coalesced (latest-location-wins)
        // and return void — they do NOT create a separate promise anymore.
        canvas.axesManager.variationSettings = { wght: 650 };
        const queued = canvas.outlineEditor.interpolateCurrentGlyph();
        canvas.axesManager.variationSettings = { wght: 800 };
        const latest = canvas.outlineEditor.interpolateCurrentGlyph();

        // Only one call should have been made so far (the first, with 500)
        expect(interpolateSpy).toHaveBeenCalledTimes(1);
        expect(interpolateSpy).toHaveBeenNthCalledWith(
            1,
            'A',
            { wght: 500 },
            true
        );
        // Coalesced calls return immediately-resolved promises (async function
        // return; behavior), not new pending promises.
        expect(queued).toBeInstanceOf(Promise);
        expect(latest).toBeInstanceOf(Promise);

        // Resolve the first pending interpolation
        firstRequest.resolve({
            width: 700,
            shapes: [],
            anchors: [],
            guides: []
        });
        await first;

        // After first resolves, the follow-up should have run with the latest
        // location (800, not 650)
        expect(interpolateSpy).toHaveBeenCalledTimes(2);
        expect(interpolateSpy).toHaveBeenNthCalledWith(
            2,
            'A',
            { wght: 800 },
            true
        );
        expect(applySpy).toHaveBeenCalled();

        interpolateSpy.mockReset();
        applySpy.mockRestore();
    });

    test('clears queued interpolation work across request tracking reset', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const firstRequest = {};
        firstRequest.promise = new Promise((resolve) => {
            firstRequest.resolve = resolve;
        });
        const interpolateSpy = fontInterpolation.interpolateGlyph
            .mockImplementationOnce(() => firstRequest.promise)
            .mockResolvedValue({
                width: 720,
                shapes: [],
                anchors: [],
                guides: []
            });
        const applySpy = jest.spyOn(
            canvas.outlineEditor,
            'applyRustDrawingData'
        );

        currentFontSpy.mockReturnValue(currentFont);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.axesManager.variationSettings = { wght: 500 };

        const first = canvas.outlineEditor.interpolateCurrentGlyph();
        canvas.axesManager.variationSettings = { wght: 800 };
        const queued = canvas.outlineEditor.interpolateCurrentGlyph(true);

        canvas.outlineEditor.clearQueuedInterpolationRequest();
        fontInterpolation.resetRequestTracking();

        firstRequest.resolve({
            width: 700,
            shapes: [],
            anchors: [],
            guides: []
        });
        await first;
        await queued;
        await Promise.resolve();

        expect(interpolateSpy).toHaveBeenCalledTimes(1);
        expect(applySpy).not.toHaveBeenCalled();

        interpolateSpy.mockReset();
        applySpy.mockRestore();
    });

    test('selectDrawing clears interpolation state from previous slider drag', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        currentFontSpy.mockReturnValue(currentFont);

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.outlineEditor.drawingData = {
            width: 520,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: true
        };
        canvas.axesManager.variationSettings = { wght: 30 };

        // User clicks an exact layer in the list
        const stationDrawing = currentFont.fontModel
            .findGlyph('A')
            .findDrawingById('master-layer');
        await canvas.outlineEditor.selectDrawing(stationDrawing);

        // After selectDrawing, interpolation state must be fully cleared
        expect(canvas.outlineEditor.selectedDrawingId).toBe('master-layer');
        expect(canvas.outlineEditor.isInterpolating).toBe(false);
    });

    test('selectDrawing clears interpolation state after play-loop animation', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        currentFontSpy.mockReturnValue(currentFont);

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = null;
        canvas.outlineEditor.isInterpolating = true;
        canvas.outlineEditor.drawingData = {
            width: 520,
            shapes: [],
            anchors: [],
            guides: [],
            isInterpolated: true
        };
        canvas.axesManager.isLoopAnimating = false;
        canvas.axesManager.isSliderActive = false;
        canvas.axesManager.variationSettings = { wght: 75 };

        // User clicks an exact layer in the list
        const stationDrawing = currentFont.fontModel
            .findGlyph('A')
            .findDrawingById('master-layer');
        await canvas.outlineEditor.selectDrawing(stationDrawing);

        // After selectDrawing, interpolation state must be fully cleared
        expect(canvas.outlineEditor.selectedDrawingId).toBe('master-layer');
        expect(canvas.outlineEditor.isInterpolating).toBe(false);
    });

    test('createInterpolatedDrawing routes structural layer additions through patch sync funnel', async () => {
        const font = makeComponentFont();
        const currentFont = {
            fontModel: font,
            markDirty: jest.fn(),
            syncJsonFromModel: jest.fn()
        };
        const originalPatchSyncEngine = window.patchSyncEngine;
        const patchSyncEngine = {
            syncGlyphFromJson: jest.fn(),
            recordChange: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordAdd: jest.fn(),
            recordRemove: jest.fn(),
            recordChange: jest.fn()
        };
        const interpolateSpy =
            fontInterpolation.interpolateGlyph.mockResolvedValue({
                width: 999.75,
                shapes: [
                    {
                        nodes: [
                            { x: 150.5, y: 0, type: 'l' },
                            { x: 450.5, y: 0, type: 'l' },
                            { x: 450.5, y: 700, type: 'l' },
                            { x: 150.5, y: 700, type: 'l' }
                        ],
                        closed: true
                    }
                ],
                anchors: [{ name: 'top', x: 999.9, y: 999.9 }],
                guides: [],
                _verticalMetrics: { ascender: 800.25 }
            });
        const forceFullWorkerCacheUpdateSpy = jest
            .spyOn(fontManager, 'forceFullWorkerCacheUpdate')
            .mockResolvedValue();
        const dirtySpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        const selectDrawingSpy = jest
            .spyOn(canvas.outlineEditor, 'selectDrawing')
            .mockResolvedValue();

        currentFontSpy.mockReturnValue(currentFont);
        window.patchSyncEngine = patchSyncEngine;

        try {
            const newDrawing =
                await canvas.outlineEditor.createInterpolatedDrawing({
                    glyphName: 'A',
                    userspaceLocation: { wght: 0 },
                    stationId: 'master-1',
                    designLocation: { wght: 0 },
                    isStationBound: true,
                    extrapolate: true
                });

            expect(currentFont.syncJsonFromModel).not.toHaveBeenCalled();
            expect(patchSyncEngine.syncGlyphFromJson).toHaveBeenCalledWith(
                'A',
                'Create interpolated drawing sync',
                undefined,
                undefined,
                newDrawing.id,
                undefined,
                undefined,
                'drawing-create',
                'drawing-create',
                null
            );
            expect(forceFullWorkerCacheUpdateSpy).not.toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = originalPatchSyncEngine;
            selectDrawingSpy.mockRestore();
            dirtySpy.mockRestore();
            forceFullWorkerCacheUpdateSpy.mockRestore();
            interpolateSpy.mockReset();
        }
    });
});

describe('OutlineEditor exact layerData parity', () => {
    let canvas;
    let currentFontSpy;
    let fustatFontData;
    let fustatFont;

    beforeAll(() => {
        fustatFontData = loadFontFixture('Fustat.glyphs');
    });

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        fustatFont = Font.fromData(fustatFontData);
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: fustatFont });
        canvas.getCurrentGlyphName = jest.fn(() => 'Adieresis');
    });

    afterEach(() => {
        clear_font_cache();
        currentFontSpy.mockRestore();
        canvas.destroy();
    });

    test('matches Rust layerData for Fustat Adieresis on the Regular layer exact location', () => {
        const glyph =
            fustatFont.findGlyph('Adieresis') ||
            fustatFont.findGlyph('adieresis');
        expect(glyph).toBeTruthy();

        const regularStation =
            fustatFont.stations.find((station) => {
                const names = station.name || {};
                return Object.values(names)
                    .join(' ')
                    .toLowerCase()
                    .includes('regular');
            }) || fustatFont.stations[0];
        expect(regularStation).toBeTruthy();

        const regularDrawing =
            glyph.findDrawingByStationId(regularStation.id) ||
            glyph.drawings[0];
        expect(regularDrawing).toBeTruthy();

        canvas.outlineEditor.selectedDrawingId = regularDrawing.id;
        canvas.outlineEditor.glyphStack = `Adieresis@${regularDrawing.id}`;

        const exactDrawingData =
            canvas.outlineEditor.getExactDrawingDataForSelection(
                glyph.name,
                regularDrawing.id
            );
        const userspaceLocation =
            canvas.outlineEditor.getUserspaceLocationForDrawing(
                regularDrawing.id,
                glyph.name
            );

        store_font(JSON.stringify(fustatFontData));
        const rustDrawingData = JSON.parse(
            interpolate_glyph(
                glyph.name,
                JSON.stringify(userspaceLocation || {})
            )
        );

        expect(canonicalizeDrawingDataForComparison(exactDrawingData)).toEqual(
            canonicalizeDrawingDataForComparison(rustDrawingData)
        );
    });

    test('rebuilds nested automatic component layerData for Fustat Adieresis exact rendering', () => {
        const glyph = fustatFont.findGlyph('Adieresis');
        expect(glyph).toBeTruthy();

        const regularDrawing =
            glyph.findDrawingByStationId(glyph.drawings[0].station.master) ||
            glyph.drawings[0];

        canvas.outlineEditor.selectedDrawingId = regularDrawing.id;
        canvas.outlineEditor.glyphStack = `Adieresis@${regularDrawing.id}`;

        const exactDrawingData =
            canvas.outlineEditor.getExactDrawingDataForSelection(
                glyph.name,
                regularDrawing.id
            );

        const accentComponent = exactDrawingData.shapes.find(
            (shape) => shape.reference === 'dieresiscomb.case'
        );
        expect(accentComponent).toBeTruthy();
        expect(accentComponent.transform.translation).toEqual([162, 0]);

        const nestedDieresisComponent = accentComponent.layerData.shapes.find(
            (shape) => shape.reference === 'dieresiscomb'
        );
        expect(nestedDieresisComponent).toBeTruthy();
        expect(
            nestedDieresisComponent.transform?.translation ?? [0, 0]
        ).toEqual([0, 190]);
    });
});

describe('OutlineEditor per-layer selection memory', () => {
    let canvas;
    let font;
    let currentFontSpy;
    let fetchGlyphDataSpy;

    const makeSelectionFont = (options = {}) =>
        Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { en: 'Weight' },
                    tag: 'wght',
                    min: 0,
                    default: 0,
                    max: 100,
                    map: [
                        [0, 0],
                        [100, 100]
                    ]
                }
            ],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: { wght: 0 },
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'componentGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'component-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 0, nodetype: 'Line' },
                                        { x: 280, y: 0, nodetype: 'Line' },
                                        { x: 280, y: 400, nodetype: 'Line' },
                                        { x: 20, y: 400, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'master-layer',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 10, 20]
                                }
                            ],
                            anchors: [
                                { name: 'top', x: 250, y: 700 },
                                { name: 'bottom', x: 250, y: 0 }
                            ],
                            guides: [{ pos: { x: 0, y: 600 }, angle: 0 }]
                        },
                        {
                            id: 'brace-layer',
                            name: '{50}',
                            width: 520,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 50 },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 110, y: 0, nodetype: 'Line' },
                                        { x: 410, y: 0, nodetype: 'Line' },
                                        { x: 410, y: 680, nodetype: 'Line' },
                                        { x: 110, y: 680, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 15, 25]
                                }
                            ],
                            anchors: [
                                { name: 'top', x: 260, y: 680 },
                                { name: 'bottom', x: 260, y: 0 }
                            ],
                            guides: [{ pos: { x: 0, y: 580 }, angle: 0 }]
                        },
                        ...(!options.compatibleOnly
                            ? [
                                  {
                                      id: 'alternate-layer',
                                      name: '{75}',
                                      width: 540,
                                      master: {
                                          type: 'AssociatedWithMaster',
                                          master: 'master-1'
                                      },
                                      location: { wght: 75 },
                                      shapes: [
                                          {
                                              nodes: [
                                                  {
                                                      x: 120,
                                                      y: 0,
                                                      nodetype: 'Line'
                                                  },
                                                  {
                                                      x: 420,
                                                      y: 0,
                                                      nodetype: 'Line'
                                                  },
                                                  {
                                                      x: 420,
                                                      y: 660,
                                                      nodetype: 'Line'
                                                  },
                                                  {
                                                      x: 120,
                                                      y: 660,
                                                      nodetype: 'Line'
                                                  }
                                              ],
                                              closed: true
                                          }
                                      ],
                                      anchors: [
                                          { name: 'top', x: 270, y: 660 }
                                      ],
                                      guides: [
                                          { pos: { x: 0, y: 560 }, angle: 0 }
                                      ]
                                  }
                              ]
                            : []),
                        {
                            id: 'ui-compatible-layer',
                            name: '{25}',
                            width: 510,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 25 },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 105, y: 0, nodetype: 'Line' },
                                        { x: 405, y: 0, nodetype: 'Line' },
                                        { x: 405, y: 690, nodetype: 'Line' },
                                        { x: 105, y: 690, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 12, 22]
                                }
                            ],
                            anchors: [
                                { name: 'bottom', x: 255, y: 0 },
                                { name: 'top', x: 255, y: 690 }
                            ],
                            guides: [{ pos: { x: 0, y: 590 }, angle: 0 }]
                        }
                    ]
                },
                {
                    name: 'n',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'master-layer',
                            width: 480,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 90, y: 0, nodetype: 'Line' },
                                        { x: 390, y: 0, nodetype: 'Line' },
                                        { x: 390, y: 520, nodetype: 'Line' },
                                        { x: 90, y: 520, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 8, 18]
                                }
                            ],
                            anchors: [
                                { name: 'top', x: 240, y: 520 },
                                { name: 'bottom', x: 240, y: 0 }
                            ],
                            guides: [{ pos: { x: 0, y: 420 }, angle: 0 }]
                        },
                        {
                            id: 'brace-layer',
                            name: '{50}',
                            width: 500,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 50 },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 510, nodetype: 'Line' },
                                        { x: 100, y: 510, nodetype: 'Line' }
                                    ],
                                    closed: true
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 12, 18]
                                }
                            ],
                            anchors: [
                                { name: 'top', x: 250, y: 510 },
                                { name: 'bottom', x: 250, y: 0 }
                            ],
                            guides: [{ pos: { x: 0, y: 410 }, angle: 0 }]
                        }
                    ]
                },
                {
                    name: 'adieresis',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'master-layer',
                            width: 540,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'A',
                                    transform: [1, 0, 0, 1, 0, 0]
                                },
                                {
                                    reference: 'componentGlyph',
                                    transform: [1, 0, 0, 1, 120, 720]
                                }
                            ],
                            anchors: [
                                { name: 'top', x: 270, y: 900 },
                                { name: 'bottom', x: 270, y: 0 }
                            ],
                            guides: [{ pos: { x: 0, y: 760 }, angle: 0 }]
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Selection Memory Test' }
            },
            note: '',
            date: '2026-03-22',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        font = makeSelectionFont();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        fetchGlyphDataSpy = jest
            .spyOn(fontManager, 'fetchGlyphData')
            .mockResolvedValue({
                glyphName: 'A',
                layers: font
                    .findGlyph('A')
                    .drawings.map((drawing) => drawing.toJSON())
            });
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.outlineEditor.active = false;
        canvas.axesManager._setupAnimation = jest.fn();
    });

    afterEach(() => {
        fetchGlyphDataSpy.mockRestore();
        currentFontSpy.mockRestore();
        canvas.destroy();
    });

    test('stores layer linkage per glyph and defaults unknown layers to linked', () => {
        canvas.outlineEditor.setDrawingLinked('layer-1', false, 'A');
        canvas.outlineEditor.setDrawingLinked('layer-2', false, 'B');

        expect(canvas.outlineEditor.isDrawingLinked('layer-1', 'A')).toBe(
            false
        );
        expect(canvas.outlineEditor.isDrawingLinked('layer-2', 'A')).toBe(true);
        expect(canvas.outlineEditor.isDrawingLinked('layer-2', 'B')).toBe(
            false
        );

        canvas.outlineEditor.setDrawingLinked('layer-1', true, 'A');

        expect(canvas.outlineEditor.isDrawingLinked('layer-1', 'A')).toBe(true);
        expect(canvas.outlineEditor.isDrawingLinked('layer-3', 'A')).toBe(true);
    });

    test('copies same-index object selection to a compatible layer', async () => {
        const [stationDrawing, freeDrawing] = font.findGlyph('A').drawings;

        await canvas.outlineEditor.selectDrawing(stationDrawing);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.selectedAnchors = [1];
        canvas.outlineEditor.selectedComponents = [1];

        await canvas.outlineEditor.selectDrawing(freeDrawing);

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([1]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
        expect(canvas.outlineEditor.selectedGuideHandle).toBeNull();
    });

    test('copies selection to a newly selected compatible layer through the UI layer-switch path', async () => {
        const compatibleFont = makeSelectionFont({ compatibleOnly: true });
        const glyph = compatibleFont.findGlyph('A');
        const stationDrawing = glyph.findDrawingById('master-layer');
        const targetDrawing = glyph.findDrawingById('ui-compatible-layer');
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));

        currentFontSpy.mockRestore();
        fetchGlyphDataSpy.mockRestore();

        font = compatibleFont;
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        fetchGlyphDataSpy = jest
            .spyOn(fontManager, 'fetchGlyphData')
            .mockResolvedValue({
                glyphName: 'A',
                layers: font
                    .findGlyph('A')
                    .drawings.map((drawing) => drawing.toJSON())
            });

        expect(glyph.isCompatible).toBe(true);

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawing);
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const currentDrawing = font
                .findGlyph('A')
                .findDrawingById(canvas.outlineEditor.selectedDrawingId);
            canvas.outlineEditor.drawingData = cloneDrawingData(currentDrawing);
        });

        canvas.outlineEditor.selectedDrawingId = stationDrawing.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawing.id}`;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.selectedAnchors = [1];
        canvas.outlineEditor.selectedComponents = [1];

        await canvas.outlineEditor.selectDrawing({
            id: targetDrawing.id,
            name: targetDrawing.name,
            master: targetDrawing.station,
            location: targetDrawing.location,
            shapes: targetDrawing.shapes || [],
            width: targetDrawing.width,
            isInterpolated: false
        });
        await canvas.outlineEditor.restoreTargetDrawingDataAfterAnimating();

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);

        await canvas.outlineEditor.selectDrawing(stationDrawing);
        await canvas.outlineEditor.restoreTargetDrawingDataAfterAnimating();

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([1]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test('restores the target layer stored selection when the previous layer is incompatible', async () => {
        const [stationDrawing, , alternateDrawing] =
            font.findGlyph('A').drawings;

        await canvas.outlineEditor.selectDrawing(alternateDrawing);
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedGuideHandle = {
            scope: 'drawing',
            index: 0
        };

        await canvas.outlineEditor.selectDrawing(stationDrawing);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedComponents = [1];
        canvas.outlineEditor.selectedAnchors = [];
        canvas.outlineEditor.selectedGuideHandle = null;

        await canvas.outlineEditor.selectDrawing(alternateDrawing);

        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedGuideHandle).toEqual({
            scope: 'drawing',
            index: 0
        });
    });

    test('preserves selection across animated layer switches in active edit mode', async () => {
        const [stationDrawing, freeDrawing] = font.findGlyph('A').drawings;
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawing);
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const currentDrawing = font
                .findGlyph('A')
                .findDrawingById(canvas.outlineEditor.selectedDrawingId);
            canvas.outlineEditor.drawingData = cloneDrawingData(currentDrawing);
        });

        canvas.outlineEditor.selectedDrawingId = stationDrawing.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawing.id}`;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.selectedAnchors = [1];
        canvas.outlineEditor.selectedComponents = [1];

        await canvas.outlineEditor.selectDrawing(freeDrawing);
        await canvas.outlineEditor.restoreTargetDrawingDataAfterAnimating();

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([1]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);

        await canvas.outlineEditor.selectDrawing(stationDrawing);
        await canvas.outlineEditor.restoreTargetDrawingDataAfterAnimating();

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([1]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test('restoreTargetDrawingDataAfterAnimating disables the create-layer button at the clicked exact layer location', async () => {
        const targetContainer = document.createElement('div');
        document.body.appendChild(targetContainer);
        const [stationDrawing, freeDrawing] = font.findGlyph('A').drawings;
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const setupAnimationSpy = jest
            .spyOn(canvas.axesManager, '_setupAnimation')
            .mockImplementation((newSettings) => {
                canvas.axesManager.variationSettings = { wght: 30 };
                canvas.outlineEditor.updateDrawingSelection();
                canvas.axesManager.variationSettings = { ...newSettings };
            });
        const getSortedDrawingsSpy = jest
            .spyOn(canvas, 'getSortedDrawings')
            .mockReturnValue(font.findGlyph('A').drawings);

        canvas.propertiesSection = targetContainer;
        canvas.outlineEditor.active = true;
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawing);
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const currentDrawing = font
                .findGlyph('A')
                .findDrawingById(canvas.outlineEditor.selectedDrawingId);
            canvas.outlineEditor.drawingData = cloneDrawingData(currentDrawing);
        });
        canvas.outlineEditor.selectedDrawingId = stationDrawing.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawing.id}`;
        canvas.axesManager.variationSettings = { wght: 0 };

        await canvas.displayStationsList(targetContainer, false);

        const addButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(addButton).toBeTruthy();
        expect(addButton.disabled).toBe(true);

        await canvas.outlineEditor.selectDrawing(freeDrawing);

        expect(addButton.disabled).toBe(false);

        canvas.axesManager.variationSettings = { wght: 75 };

        await canvas.outlineEditor.restoreTargetDrawingDataAfterAnimating();

        const refreshedAddButton = targetContainer.querySelector(
            '.editor-drawing-add-button'
        );

        expect(canvas.outlineEditor.selectedDrawingId).toBe(freeDrawing.id);
        expect(refreshedAddButton.disabled).toBe(true);

        getSortedDrawingsSpy.mockRestore();
        setupAnimationSpy.mockRestore();
    });

    test('does not transfer selection across glyph switches after glyph stack reset and restores glyph-local layer state', async () => {
        let selectedGlyphName = 'A';
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const glyphA = font.findGlyph('A');
        const glyphN = font.findGlyph('n');
        const stationDrawingA = glyphA.findDrawingById('master-layer');
        const stationDrawingN = glyphN.findDrawingById('master-layer');

        canvas.getCurrentGlyphName = jest.fn(() => selectedGlyphName);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const glyph = font.findGlyph(selectedGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            canvas.outlineEditor.assignDrawingData(
                cloneDrawingData(currentDrawing)
            );
            canvas.outlineEditor.currentGlyphName = selectedGlyphName;
        });

        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = '';
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];

        selectedGlyphName = 'n';
        await canvas.outlineEditor.autoSelectMatchingDrawing();

        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingN.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);

        canvas.outlineEditor.glyphStack = '';
        selectedGlyphName = 'A';
        await canvas.outlineEditor.autoSelectMatchingDrawing();

        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingA.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test('glyphselected snapshots the previous glyph layer selection and clears live selection before UI refresh', async () => {
        const glyphSelectedHandler =
            canvas.textRunEditor.callbacks.glyphselected[0];
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');

        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0 },
            { ax: 480, dx: 0, dy: 0, g: 1 }
        ];
        canvas.textRunEditor.selectedGlyphIndex = 1;
        canvas.getCurrentGlyphName = jest.fn(() => 'n');
        canvas.doUIUpdateAsync = jest.fn(async () => {
            expect(
                canvas.outlineEditor.getStoredSelectionStateForDrawing(
                    stationDrawingA
                )
            ).toEqual({
                points: [
                    { contourIndex: 0, nodeIndex: 1 },
                    { contourIndex: 0, nodeIndex: 2 }
                ],
                anchors: [0],
                anchorNames: ['top'],
                components: [1],
                guideHandle: null
            });
            expect(canvas.outlineEditor.selectedPoints).toEqual([]);
            expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
            expect(canvas.outlineEditor.selectedComponents).toEqual([]);
        });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];
        canvas.outlineEditor.selectedGuideHandle = null;

        await glyphSelectedHandler(1, 0, true);

        expect(canvas.doUIUpdateAsync).toHaveBeenCalledTimes(1);
    });

    test('glyphselected restores the original glyph selection after switching to another glyph and back', async () => {
        const glyphSelectedHandler =
            canvas.textRunEditor.callbacks.glyphselected[0];
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');
        const stationDrawingN = font
            .findGlyph('n')
            .findDrawingById('master-layer');
        let selectedGlyphName = 'A';

        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0 },
            { ax: 480, dx: 0, dy: 0, g: 1 }
        ];
        canvas.getCurrentGlyphName = jest.fn(() => selectedGlyphName);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const glyph = font.findGlyph(selectedGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            canvas.outlineEditor.assignDrawingData(
                cloneDrawingData(currentDrawing)
            );
            canvas.outlineEditor.currentGlyphName = selectedGlyphName;
        });
        canvas.doUIUpdateAsync = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });

        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];

        selectedGlyphName = 'n';
        canvas.textRunEditor.selectedGlyphIndex = 1;
        await glyphSelectedHandler(1, 0, true);

        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingN.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);

        selectedGlyphName = 'A';
        canvas.textRunEditor.selectedGlyphIndex = 0;
        await glyphSelectedHandler(0, 1, true);

        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingA.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test("entering a nested component restores that glyph's stored selection from earlier root editing", async () => {
        const glyphSelectedHandler =
            canvas.textRunEditor.callbacks.glyphselected[0];
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');
        const stationDrawingAdieresis = font
            .findGlyph('adieresis')
            .findDrawingById('master-layer');
        let selectedGlyphName = 'A';
        const makeNestedComponentDrawingData = () => ({
            id: stationDrawingA.id,
            width: stationDrawingA.width,
            master: stationDrawingA.station,
            shapes: JSON.parse(JSON.stringify(stationDrawingA.shapes)),
            anchors: [
                { name: 'bottom', x: 250, y: 0 },
                { name: 'top', x: 250, y: 700 }
            ],
            guides: []
        });

        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0 },
            { ax: 540, dx: 0, dy: 0, g: 2 }
        ];
        canvas.getCurrentGlyphName = jest.fn(() => selectedGlyphName);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const glyph = font.findGlyph(selectedGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            const nextDrawingData = cloneDrawingData(currentDrawing);
            if (selectedGlyphName === 'adieresis') {
                nextDrawingData.shapes[0].layerData =
                    makeNestedComponentDrawingData();
            }
            canvas.outlineEditor.assignDrawingData(nextDrawingData);
            canvas.outlineEditor.currentGlyphName =
                canvas.outlineEditor.parseGlyphStack().at(-1)?.glyphName ||
                selectedGlyphName;
        });
        canvas.doUIUpdateAsync = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.updatePropertiesUI = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });
        canvas.render = jest.fn();

        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [];

        selectedGlyphName = 'adieresis';
        canvas.textRunEditor.selectedGlyphIndex = 1;
        await glyphSelectedHandler(1, 0, true);
        canvas.outlineEditor.drawingData.shapes[0].layerData =
            makeNestedComponentDrawingData();

        expect(canvas.outlineEditor.selectedDrawingId).toBe(
            stationDrawingAdieresis.id
        );
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);

        await canvas.outlineEditor.enterComponentEditing(0);
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.outlineEditor.glyphStack).toBe(
            `adieresis@${stationDrawingAdieresis.id}>0:A@${stationDrawingAdieresis.id}`
        );
        expect(canvas.outlineEditor.currentGlyphName).toBe('A');
        expect(canvas.outlineEditor.selectedAnchors).toEqual([1]);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
    });

    test('first click of double-clicking another glyph does not clear the current glyph selection', () => {
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updateHoveredGlyph = jest.fn(() => {
            canvas.outlineEditor.hoveredGlyphIndex = 1;
        });

        canvas.onMouseDown({
            clientX: 10,
            clientY: 10,
            detail: 1,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false
        });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test('double-clicking a path segment selects every node on that contour without targeting the preceding component', () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.drawingData = {
            id: 'master-layer',
            width: 500,
            shapes: [
                {
                    reference: 'acute',
                    transform: [1, 0, 0, 1, 20, 30]
                },
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 100, y: 100, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredAnchorIndex = null;
        canvas.outlineEditor.hoveredComponentIndex = null;
        canvas.outlineEditor.hoveredGuideHandle = null;
        canvas.outlineEditor.hoveredSidebearingHandle = null;
        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 50,
            glyphY: 0
        }));
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        const handled = canvas.outlineEditor.onDoubleClick({ detail: 2 });

        expect(handled).toBe(true);
        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 1, nodeIndex: 0 },
            { contourIndex: 1, nodeIndex: 1 },
            { contourIndex: 1, nodeIndex: 2 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
    });

    test('clicking a path segment selects that segment’s two on-curve nodes', async () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.drawingData = {
            id: 'master-layer',
            width: 500,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 100, y: 100, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredAnchorIndex = null;
        canvas.outlineEditor.hoveredComponentIndex = null;
        canvas.outlineEditor.hoveredGuideHandle = null;
        canvas.outlineEditor.hoveredSidebearingHandle = null;
        canvas.outlineEditor.hoveredGlyphIndex = -1;
        canvas.outlineEditor.selectedPoints = [];
        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 50,
            glyphY: 0
        }));
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        await canvas.outlineEditor.onSingleClick({
            clientX: 0,
            clientY: 0,
            detail: 1,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ]);
    });

    test('shift-clicking a path segment toggles only the unshared node next to a selected neighbor', async () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.drawingData = {
            id: 'master-layer',
            width: 500,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 200, y: 0, nodetype: 'Line' },
                        { x: 300, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredAnchorIndex = null;
        canvas.outlineEditor.hoveredComponentIndex = null;
        canvas.outlineEditor.hoveredGuideHandle = null;
        canvas.outlineEditor.hoveredSidebearingHandle = null;
        canvas.outlineEditor.hoveredGlyphIndex = -1;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 150,
            glyphY: 0
        }));
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        await canvas.outlineEditor.onSingleClick({
            clientX: 0,
            clientY: 0,
            detail: 1,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ]);

        await canvas.outlineEditor.onSingleClick({
            clientX: 0,
            clientY: 0,
            detail: 1,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });

        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ]);
    });

    test('cmd-clicking a path segment inserts instead of toggling selection when something is already selected', async () => {
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.selectedDrawingId = 'master-layer';
        canvas.outlineEditor.drawingData = {
            id: 'master-layer',
            width: 500,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 200, y: 0, nodetype: 'Line' },
                        { x: 300, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: [],
            isInterpolated: false
        };
        canvas.outlineEditor.hoveredPointIndex = null;
        canvas.outlineEditor.hoveredAnchorIndex = null;
        canvas.outlineEditor.hoveredComponentIndex = null;
        canvas.outlineEditor.hoveredGuideHandle = null;
        canvas.outlineEditor.hoveredSidebearingHandle = null;
        canvas.outlineEditor.hoveredGlyphIndex = -1;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 150,
            glyphY: 0
        }));
        canvas.outlineEditor.hoveredAddPointPreview = {
            shapeIndex: 0,
            pathIndex: 0,
            segmentId: 1,
            t: 0.5,
            point: { x: 150, y: 0 },
            segments: []
        };
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        const insertSpy = jest
            .spyOn(canvas.outlineEditor, 'commitHoveredAddPointPreview')
            .mockResolvedValue(undefined);

        try {
            await canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(insertSpy).toHaveBeenCalled();
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 0 },
                { contourIndex: 0, nodeIndex: 1 }
            ]);
        } finally {
            insertSpy.mockRestore();
        }
    });

    test('keyboard glyph switching restores the original glyph selection after switching away and back', async () => {
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');
        const stationDrawingN = font
            .findGlyph('n')
            .findDrawingById('master-layer');
        let selectedGlyphName = 'A';

        canvas.getCurrentGlyphName = jest.fn(() => selectedGlyphName);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const glyph = font.findGlyph(selectedGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            canvas.outlineEditor.assignDrawingData(
                cloneDrawingData(currentDrawing)
            );
            canvas.outlineEditor.currentGlyphName = selectedGlyphName;
        });
        canvas.updatePropertiesUI = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });
        canvas.textRunEditor.isPositionRTL = jest.fn(() => false);
        canvas.textRunEditor.textBuffer = 'An';
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0, cl: 0 },
            { ax: 480, dx: 0, dy: 0, g: 1, cl: 1 }
        ];

        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];

        selectedGlyphName = 'n';
        canvas.onKeyDown({
            metaKey: true,
            ctrlKey: false,
            key: 'ArrowRight',
            code: 'ArrowRight',
            shiftKey: false,
            altKey: false,
            preventDefault: jest.fn()
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.textRunEditor.selectedGlyphIndex).toBe(1);
        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingN.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);

        selectedGlyphName = 'A';
        canvas.onKeyDown({
            metaKey: true,
            ctrlKey: false,
            key: 'ArrowLeft',
            code: 'ArrowLeft',
            shiftKey: false,
            altKey: false,
            preventDefault: jest.fn()
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.textRunEditor.selectedGlyphIndex).toBe(0);
        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingA.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test('double-click glyph switching restores the original glyph selection after switching away and back', async () => {
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');
        const stationDrawingN = font
            .findGlyph('n')
            .findDrawingById('master-layer');
        let selectedGlyphName = 'A';
        let hoveredGlyphIndex = 1;

        canvas.getCurrentGlyphName = jest.fn(() => selectedGlyphName);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.updatePropertiesUI = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const glyph = font.findGlyph(selectedGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            canvas.outlineEditor.assignDrawingData(
                cloneDrawingData(currentDrawing)
            );
            canvas.outlineEditor.currentGlyphName = selectedGlyphName;
        });
        canvas.updateHoveredGlyph = jest.fn(() => {
            canvas.outlineEditor.hoveredGlyphIndex = hoveredGlyphIndex;
        });
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 500, dx: 0, dy: 0, g: 0, cl: 0 },
            { ax: 480, dx: 0, dy: 0, g: 1, cl: 1 }
        ];

        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];

        canvas.onMouseDown({
            clientX: 10,
            clientY: 10,
            detail: 1,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false
        });
        selectedGlyphName = 'n';
        canvas.onMouseDown({
            clientX: 10,
            clientY: 10,
            detail: 2,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.textRunEditor.selectedGlyphIndex).toBe(1);
        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingN.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);

        hoveredGlyphIndex = 0;
        canvas.onMouseDown({
            clientX: 10,
            clientY: 10,
            detail: 1,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false
        });
        selectedGlyphName = 'A';
        canvas.onMouseDown({
            clientX: 10,
            clientY: 10,
            detail: 2,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.textRunEditor.selectedGlyphIndex).toBe(0);
        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingA.id);
        expect(canvas.outlineEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([1]);
    });

    test('edit-mode reshaping reloads the outline for the glyph now at the selected index', async () => {
        const renderHandler = canvas.textRunEditor.callbacks.render[0];
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');
        const stationDrawingN = font
            .findGlyph('n')
            .findDrawingById('master-layer');
        let selectedGlyphName = 'A';

        canvas.getCurrentGlyphName = jest.fn(() => selectedGlyphName);
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.updatePropertiesUI = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const glyph = font.findGlyph(selectedGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            canvas.outlineEditor.assignDrawingData(
                cloneDrawingData(currentDrawing)
            );
            canvas.outlineEditor.currentGlyphName = selectedGlyphName;
        });
        canvas.textRunEditor.shapedGlyphs = [{ ax: 500, dx: 0, dy: 0, g: 0 }];
        canvas.textRunEditor.selectedGlyphIndex = 0;

        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];

        selectedGlyphName = 'n';
        renderHandler();
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.updatePropertiesUI).toHaveBeenCalledTimes(1);
        expect(canvas.outlineEditor.fetchDrawingData).toHaveBeenCalled();
        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingN.id);
        expect(canvas.outlineEditor.glyphStack).toBe(`n@${stationDrawingN.id}`);
        expect(canvas.outlineEditor.currentGlyphName).toBe('n');
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
    });

    test('edit-mode reshaping prefers explicit token glyph names over transient .notdef gids', async () => {
        const renderHandler = canvas.textRunEditor.callbacks.render[0];
        const actualGetCurrentGlyphName =
            Object.getPrototypeOf(canvas).getCurrentGlyphName.bind(canvas);
        const cloneDrawingData = (drawing) =>
            JSON.parse(JSON.stringify(drawing.toJSON()));
        const stationDrawingA = font
            .findGlyph('A')
            .findDrawingById('master-layer');
        const stationDrawingN = font
            .findGlyph('n')
            .findDrawingById('master-layer');

        canvas.getCurrentGlyphName = actualGetCurrentGlyphName;

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.performHitDetection = jest.fn();
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.updatePropertiesUI = jest.fn(async () => {
            await canvas.outlineEditor.autoSelectMatchingDrawing();
        });
        canvas.outlineEditor.fetchDrawingData = jest.fn(async () => {
            const currentGlyphName = actualGetCurrentGlyphName();
            const glyph = font.findGlyph(currentGlyphName);
            const currentDrawing = glyph.findDrawingById(
                canvas.outlineEditor.selectedDrawingId
            );
            canvas.outlineEditor.assignDrawingData(
                cloneDrawingData(currentDrawing)
            );
            canvas.outlineEditor.currentGlyphName = currentGlyphName;
        });
        canvas.textRunEditor.glyphNameBuffer = ['n'];
        canvas.textRunEditor.shapedGlyphs = [
            {
                ax: 500,
                dx: 0,
                dy: 0,
                g: 0,
                explicitGlyphName: 'n'
            }
        ];
        canvas.textRunEditor.selectedGlyphIndex = 0;

        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = stationDrawingA.id;
        canvas.outlineEditor.glyphStack = `A@${stationDrawingA.id}`;
        canvas.outlineEditor.drawingData = cloneDrawingData(stationDrawingA);
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 },
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.selectedComponents = [1];

        expect(actualGetCurrentGlyphName()).toBe('n');

        renderHandler();
        await Promise.resolve();
        await Promise.resolve();

        expect(canvas.updatePropertiesUI).toHaveBeenCalledTimes(1);
        expect(canvas.outlineEditor.selectedDrawingId).toBe(stationDrawingN.id);
        expect(canvas.outlineEditor.glyphStack).toBe(`n@${stationDrawingN.id}`);
        expect(canvas.outlineEditor.currentGlyphName).toBe('n');
        expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        expect(canvas.outlineEditor.selectedAnchors).toEqual([]);
        expect(canvas.outlineEditor.selectedComponents).toEqual([]);
    });
});

// ==================== Keyboard Interaction Tests ====================

describe('GlyphCanvas keyboard handling', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML =
            '<div id="view-editor" class="focused"></div><div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        delete window.glyphCanvas;
        jest.restoreAllMocks();
        canvas.destroy();
    });

    test('should track Space key state for panning', () => {
        expect(canvas.outlineEditor.spaceKeyPressed).toBe(false);
        // Space key tracking happens in OutlineEditor, which manages the key state
        // This is tested through integration with onMouseDown test above
    });

    test('should handle space key for preview mode in glyph edit mode', () => {
        canvas.outlineEditor.active = true;
        canvas.spaceKeyPressed = false;

        const downEvent = new KeyboardEvent('keydown', { code: 'Space' });
        canvas.onKeyDown(downEvent);

        expect(canvas.outlineEditor.isPreviewMode).toBe(true);
    });

    test('canvas blur ends a held Space preview, since its keyup never arrives', () => {
        canvas.outlineEditor.active = true;
        canvas.onKeyDown(new KeyboardEvent('keydown', { code: 'Space' }));
        expect(canvas.outlineEditor.spaceKeyPressed).toBe(true);
        expect(canvas.outlineEditor.isPreviewMode).toBe(true);

        canvas.canvas.dispatchEvent(new Event('blur'));

        expect(canvas.outlineEditor.spaceKeyPressed).toBe(false);
        expect(canvas.outlineEditor.isPreviewMode).toBe(false);
    });

    test('background layer shortcuts are handled globally outside the canvas', () => {
        window.glyphCanvas = canvas;
        canvas.outlineEditor.active = true;
        const toggleBackground = jest
            .spyOn(canvas.outlineEditor, 'toggleBackgroundDrawingEditing')
            .mockResolvedValue();
        const togglePaired = jest.spyOn(
            canvas.outlineEditor,
            'togglePairedDrawingVisible'
        );

        const backgroundEvent = new KeyboardEvent('keydown', {
            code: 'KeyB',
            metaKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(backgroundEvent);

        const pairedVisibilityEvent = new KeyboardEvent('keydown', {
            code: 'KeyB',
            metaKey: true,
            altKey: true,
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(pairedVisibilityEvent);

        expect(backgroundEvent.defaultPrevented).toBe(true);
        expect(pairedVisibilityEvent.defaultPrevented).toBe(true);
        expect(toggleBackground).toHaveBeenCalledTimes(1);
        expect(togglePaired).toHaveBeenCalledTimes(1);
    });

    test('Cmd+F opens Find Glyph and inserts confirmed tokens at the cursor', () => {
        jest.useFakeTimers();
        const insertText = jest.spyOn(canvas.textRunEditor, 'insertText');
        const focus = jest.spyOn(canvas.canvas, 'focus');
        const open = jest.fn((options) => {
            options.onConfirm(['A', 'B']);
            options.onClose?.();
        });
        window.findGlyphDialog = { open };
        canvas.outlineEditor.active = true;
        canvas.canvas.focus();
        focus.mockClear();

        const event = new KeyboardEvent('keydown', {
            key: 'f',
            metaKey: true,
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(true);
        expect(open).toHaveBeenCalledWith(
            expect.objectContaining({
                selectionMode: 'multiple',
                confirmLabel: 'Insert',
                searchMemoryKey: 'find-glyphs',
                onClose: expect.any(Function)
            })
        );
        expect(insertText).toHaveBeenCalledWith('/A /B ');
        jest.runAllTimers();
        expect(focus).toHaveBeenCalled();
        jest.useRealTimers();
        delete window.findGlyphDialog;
    });

    test('Tab activates measurement immediately and suppresses default focus navigation', () => {
        const downEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });

        canvas.canvas.dispatchEvent(downEvent);

        expect(downEvent.defaultPrevented).toBe(true);
        expect(canvas.measurementKeyPressed).toBe(true);
        expect(canvas.measurementTool.visible).toBe(true);

        const upEvent = new KeyboardEvent('keyup', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });

        canvas.canvas.dispatchEvent(upEvent);

        expect(upEvent.defaultPrevented).toBe(true);
        expect(canvas.measurementKeyPressed).toBe(false);
        expect(canvas.measurementTool.visible).toBe(false);
    });

    test('holding Tab does not re-enable native focus traversal on key repeat', () => {
        const downEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });

        canvas.canvas.dispatchEvent(downEvent);

        const repeatEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true,
            repeat: true
        });

        canvas.canvas.dispatchEvent(repeatEvent);

        expect(repeatEvent.defaultPrevented).toBe(true);
        expect(canvas.measurementKeyPressed).toBe(true);
        expect(canvas.measurementTool.visible).toBe(true);
    });

    test('Tab is suppressed globally while the editor view is focused in text mode', () => {
        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.className = 'focused';
        document.body.appendChild(editorView);
        window.glyphCanvas = canvas;

        const downEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });

        document.dispatchEvent(downEvent);

        expect(downEvent.defaultPrevented).toBe(true);
        expect(canvas.measurementKeyPressed).toBe(true);
        expect(canvas.measurementTool.visible).toBe(true);

        const upEvent = new KeyboardEvent('keyup', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });

        document.dispatchEvent(upEvent);

        expect(upEvent.defaultPrevented).toBe(true);
        expect(canvas.measurementKeyPressed).toBe(false);
    });

    test('Tab suppression pulls focus back to the canvas inside the active editor view', () => {
        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.className = 'focused';

        const button = document.createElement('button');
        button.type = 'button';
        editorView.appendChild(button);
        document.body.appendChild(editorView);
        document.body.appendChild(canvas.canvas);
        window.glyphCanvas = canvas;

        button.focus();
        expect(document.activeElement).toBe(button);

        const downEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });

        button.dispatchEvent(downEvent);

        expect(downEvent.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(canvas.canvas);
        expect(canvas.measurementKeyPressed).toBe(true);
        expect(canvas.measurementTool.visible).toBe(true);
    });

    test('holding Tab stays suppressed globally while the editor view is focused', () => {
        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.className = 'focused';

        const button = document.createElement('button');
        button.type = 'button';
        editorView.appendChild(button);
        document.body.appendChild(editorView);
        window.glyphCanvas = canvas;

        button.focus();

        const downEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true
        });
        button.dispatchEvent(downEvent);

        const repeatEvent = new KeyboardEvent('keydown', {
            key: 'Tab',
            code: 'Tab',
            bubbles: true,
            cancelable: true,
            repeat: true
        });
        canvas.canvas.dispatchEvent(repeatEvent);

        expect(repeatEvent.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(canvas.canvas);
        expect(canvas.measurementKeyPressed).toBe(true);
    });

    test('Cmd+Alt+L clicks the summary layer-link toggle and uses the same tooltip text', async () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 700, nodetype: 'Line' },
                                        { x: 100, y: 700, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'brace-layer',
                            name: '{50}',
                            width: 520,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 50 },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 110, y: 0, nodetype: 'Line' },
                                        { x: 410, y: 0, nodetype: 'Line' },
                                        { x: 410, y: 680, nodetype: 'Line' },
                                        { x: 110, y: 680, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: {
                family_name: { en: 'Keyboard Shortcut Test' }
            },
            note: '',
            date: '2026-03-25',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
            fontModel: font,
            babelfontData: {
                glyphs: font.glyphs.map((glyph) => glyph.toJSON())
            }
        });
        jest.spyOn(fontManager, 'fetchGlyphData').mockResolvedValue({
            glyphName: 'A',
            layers: font
                .findGlyph('A')
                .drawings.map((drawing) => drawing.toJSON())
        });

        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.className = 'focused';
        document.body.appendChild(editorView);
        const propertiesSection = document.createElement('div');
        propertiesSection.id = 'glyph-properties-section';
        document.body.appendChild(propertiesSection);
        window.glyphCanvas = canvas;
        canvas.propertiesSection = propertiesSection;

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.getCurrentGlyphName = jest.fn(() => 'A');

        await canvas.displayStationsList(propertiesSection, false);

        const summaryButton = propertiesSection.querySelector(
            '.editor-drawing-link-summary-toggle'
        );

        expect(summaryButton).toBeTruthy();
        expect(summaryButton.getAttribute('title')).toBe(
            'Unlink all drawings (Cmd+Alt+L)'
        );

        const firstEvent = new KeyboardEvent('keydown', {
            key: 'l',
            code: 'KeyL',
            metaKey: true,
            altKey: true,
            bubbles: true,
            cancelable: true
        });

        document.dispatchEvent(firstEvent);

        expect(firstEvent.defaultPrevented).toBe(true);
        expect(canvas.outlineEditor.isDrawingLinked('layer-1', 'A')).toBe(
            false
        );
        expect(canvas.outlineEditor.isDrawingLinked('brace-layer', 'A')).toBe(
            false
        );
        expect(summaryButton.getAttribute('title')).toBe(
            'Link all drawings (Cmd+Alt+L)'
        );

        const secondEvent = new KeyboardEvent('keydown', {
            key: 'l',
            code: 'KeyL',
            metaKey: true,
            altKey: true,
            bubbles: true,
            cancelable: true
        });

        document.dispatchEvent(secondEvent);

        expect(secondEvent.defaultPrevented).toBe(true);
        expect(canvas.outlineEditor.isDrawingLinked('layer-1', 'A')).toBe(true);
        expect(canvas.outlineEditor.isDrawingLinked('brace-layer', 'A')).toBe(
            true
        );
        expect(summaryButton.getAttribute('title')).toBe(
            'Unlink all drawings (Cmd+Alt+L)'
        );
    });
});

// ==================== Resize Tests ====================

describe('GlyphCanvas resize handling', () => {
    const textCaretCenterY = (1000 + -300) / 2;
    let canvas;

    beforeEach(() => {
        document.body.innerHTML =
            '<div id="test-container" style="width: 800px; height: 600px;"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should update canvas size on resize', () => {
        const dpr = window.devicePixelRatio || 1;
        // Initial state should have a canvas
        expect(canvas.canvas).toBeTruthy();

        // After resize, canvas should still exist and have dimensions
        canvas.onResize();

        expect(canvas.canvas).toBeTruthy();
        expect(canvas.ctx).toBeTruthy();
    });

    function setCanvasHostSize(width, height) {
        Object.defineProperty(canvas.canvasHost, 'clientWidth', {
            configurable: true,
            get: () => width
        });
        Object.defineProperty(canvas.canvasHost, 'clientHeight', {
            configurable: true,
            get: () => height
        });
    }

    test('does not reallocate the backing store when the host size is unchanged', () => {
        const dpr = window.devicePixelRatio || 1;
        setCanvasHostSize(400, 300);
        canvas.renderSuppressed = false;
        canvas.onResize();
        expect(canvas.canvas.width).toBe(400 * dpr);
        expect(canvas.pendingCanvasBackingStoreSync).toBe(false);

        const width = canvas.canvas.width;
        const height = canvas.canvas.height;
        const ctx = canvas.ctx;
        expect(canvas.syncCanvasBackingStore()).toBe(false);
        expect(canvas.canvas.width).toBe(width);
        expect(canvas.canvas.height).toBe(height);
        expect(canvas.ctx).toBe(ctx);
        expect(canvas.pendingCanvasBackingStoreSync).toBe(false);
    });

    test('defers backing-store reallocation until the next real paint', () => {
        const dpr = window.devicePixelRatio || 1;
        setCanvasHostSize(400, 300);
        canvas.renderSuppressed = false;
        canvas.onResize();
        expect(canvas.canvas.width).toBe(400 * dpr);

        canvas.renderSuppressed = true;
        setCanvasHostSize(800, 240);
        canvas.onResize();

        expect(canvas.canvas.width).toBe(400 * dpr);
        expect(canvas.canvas.height).toBe(300 * dpr);
        expect(canvas.pendingCanvasBackingStoreSync).toBe(true);
        expect(canvas.hasDeferredRenderRequest).toBe(true);

        canvas.renderSuppressed = false;
        canvas.render();

        expect(canvas.canvas.width).toBe(800 * dpr);
        expect(canvas.canvas.height).toBe(240 * dpr);
        expect(canvas.pendingCanvasBackingStoreSync).toBe(false);
    });

    function setContainerSize(width, height) {
        Object.defineProperty(canvas.container, 'clientWidth', {
            configurable: true,
            get: () => width
        });
        Object.defineProperty(canvas.container, 'clientHeight', {
            configurable: true,
            get: () => height
        });
    }

    test('keyboard resize keeps the text caret on the same canvas point', () => {
        setContainerSize(400, 300);
        canvas.lastContainerWidth = 400;
        canvas.lastContainerHeight = 300;
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 150;
        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 200;

        const before = canvas.viewportManager.fontToScreenCoordinates(
            200,
            textCaretCenterY
        );
        canvas.beginKeyboardViewportResizePreservation();
        setContainerSize(800, 300);
        canvas.onResize();
        canvas.endKeyboardViewportResizePreservation();

        const after = canvas.viewportManager.fontToScreenCoordinates(
            200,
            textCaretCenterY
        );
        expect(after.x).toBeCloseTo(before.x * 2, 5);
        expect(after.y).toBeCloseTo(before.y, 5);
    });

    test('keyboard resize keeps the edit-mode glyph bbox center on the same canvas point', () => {
        setContainerSize(400, 300);
        canvas.lastContainerWidth = 400;
        canvas.lastContainerHeight = 300;
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 20;
        canvas.viewportManager.panY = 180;
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.getBoundingBoxCenterFontPosition = jest
            .fn()
            .mockReturnValue({ x: 120, y: 40 });

        const before = canvas.viewportManager.fontToScreenCoordinates(120, 40);
        canvas.beginKeyboardViewportResizePreservation();
        setContainerSize(800, 500);
        canvas.onResize();
        canvas.endKeyboardViewportResizePreservation();

        const after = canvas.viewportManager.fontToScreenCoordinates(120, 40);
        expect(after.x).toBeCloseTo(before.x * 2, 5);
        expect(after.y).toBeCloseTo((before.y / 300) * 500, 5);
    });

    test('reopening a collapsed editor clamps a far-side caret into the first-stage viewport', () => {
        setContainerSize(1200, 400);
        canvas.lastContainerWidth = 1200;
        canvas.lastContainerHeight = 400;
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 200;
        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 2000;

        const largeScreen = canvas.viewportManager.fontToScreenCoordinates(
            2000,
            textCaretCenterY
        );
        expect(largeScreen.x).toBeGreaterThan(1000);
        expect(largeScreen.x).toBeLessThan(1200);

        canvas.freezeViewportForCollapse(1200, 400);
        setContainerSize(80, 400);
        canvas.lastContainerWidth = 80;
        canvas.onResize();

        canvas.beginKeyboardViewportResizePreservation();
        setContainerSize(400, 400);
        canvas.onResize();
        canvas.endKeyboardViewportResizePreservation();

        const after = canvas.viewportManager.fontToScreenCoordinates(
            2000,
            textCaretCenterY
        );
        expect(after.x).toBeGreaterThanOrEqual(30);
        expect(after.x).toBeLessThanOrEqual(400 - 30);
    });

    test('zero-size editor hole keeps last cutout instead of freeze-collapsing', () => {
        canvas.container.classList.add('collapsed-width');
        canvas.lastContainerWidth = 400;
        canvas.lastContainerHeight = 300;
        canvas.lastCutoutLeft = 12;
        canvas.lastCutoutTop = 48;
        canvas.collapsedViewportSnapshot = null;
        canvas.canvas.getBoundingClientRect = () => ({
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 1200,
            bottom: 800,
            width: 1200,
            height: 800,
            toJSON() {}
        });
        canvas.container.getBoundingClientRect = () => ({
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            width: 0,
            height: 0,
            toJSON() {}
        });
        Object.defineProperty(canvas.container, 'clientWidth', {
            configurable: true,
            get: () => 0
        });
        Object.defineProperty(canvas.container, 'clientHeight', {
            configurable: true,
            get: () => 0
        });

        expect(canvas.getCanvasCutoutFrame()).toEqual({
            left: 12,
            top: 48,
            width: 400,
            height: 300
        });

        canvas.viewportManager.scale = 0.5;
        canvas.onResize();
        expect(canvas.lastContainerWidth).toBe(400);
        expect(canvas.lastContainerHeight).toBe(300);
        expect(canvas.collapsedViewportSnapshot).toBeFalsy();
    });

    test('opening the overlay property panel does not change pan or zoom', () => {
        canvas.lastContainerWidth = 800;
        canvas.lastContainerHeight = 600;
        canvas.lastCutoutLeft = 0;
        canvas.lastCutoutTop = 0;
        canvas.lastContentFrame = {
            left: 0,
            top: 0,
            width: 800,
            height: 600
        };
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 150;
        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 200;
        canvas.getCanvasCutoutFrame = () => ({
            left: 0,
            top: 0,
            width: 800,
            height: 600
        });
        canvas.getCanvasContentFrame = () => ({
            left: 0,
            top: 0,
            right: 0,
            bottom: 80,
            width: 800,
            height: 520
        });

        const before = canvas.viewportManager.fontToScreenCoordinates(
            200,
            textCaretCenterY
        );
        canvas.onResize();
        const after = canvas.viewportManager.fontToScreenCoordinates(
            200,
            textCaretCenterY
        );

        expect(canvas.viewportManager.scale).toBe(0.5);
        expect(canvas.viewportManager.panX).toBe(40);
        expect(canvas.viewportManager.panY).toBe(150);
        expect(after.x).toBeCloseTo(before.x, 5);
        expect(after.y).toBeCloseTo(before.y, 5);
    });

    test('edit-mode resize anchors a visible glyph when the active glyph is off-screen', () => {
        canvas.lastContainerWidth = 800;
        canvas.lastContainerHeight = 600;
        canvas.lastCutoutLeft = 0;
        canvas.lastCutoutTop = 0;
        canvas.lastContentFrame = {
            left: 0,
            top: 0,
            width: 800,
            height: 600
        };
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 150;
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.getBoundingBoxCenterFontPosition = jest
            .fn()
            .mockReturnValue({ x: 100, y: -2000 });
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 100, dx: 0, dy: 0, g: 1 },
            { ax: 100, dx: 0, dy: 0, g: 2 }
        ];
        canvas.textRunEditor._getGlyphPosition = jest.fn((index) => ({
            xPosition: index * 100,
            xOffset: 0,
            yOffset: 0
        }));
        canvas.glyphBounds = [];
        canvas.getCanvasCutoutFrame = () => ({
            left: 0,
            top: 0,
            width: 800,
            height: 400
        });
        canvas.getCanvasContentFrame = () => ({
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            width: 800,
            height: 400
        });

        const visibleBefore = canvas.viewportManager.fontToScreenCoordinates(
            0,
            0
        );
        const fractionY = visibleBefore.y / 600;
        canvas.onResize();
        const visibleAfter = canvas.viewportManager.fontToScreenCoordinates(
            0,
            0
        );

        expect(visibleAfter.y).toBeCloseTo(fractionY * 400, 5);
    });

    test('mouse-style resize keeps the caret at the same relative inset position', () => {
        setContainerSize(400, 300);
        canvas.lastContainerWidth = 400;
        canvas.lastContainerHeight = 300;
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 150;
        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 200;

        const before = canvas.viewportManager.fontToScreenCoordinates(
            200,
            textCaretCenterY
        );
        setContainerSize(800, 300);
        canvas.onResize();

        const after = canvas.viewportManager.fontToScreenCoordinates(
            200,
            textCaretCenterY
        );
        expect(after.x).toBeCloseTo(before.x * 2, 5);
        expect(after.y).toBeCloseTo(before.y, 5);
    });
});

// ==================== Animation Tests ====================

describe('GlyphCanvas animation setup', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.axesManager.variationSettings = { wght: 400 };
        // Mock the animateVariation method to prevent it from running
        canvas.axesManager.animateVariation = jest.fn();
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('setVariation should set up animation correctly', () => {
        canvas.axesManager._setupAnimation({ wght: 700 });
        expect(canvas.axesManager.isAnimating).toBe(true);
        expect(canvas.axesManager.animationStartValues).toEqual({ wght: 400 });
        expect(canvas.axesManager.animationTargetValues).toEqual({ wght: 700 });
        expect(canvas.axesManager.animationCurrentFrame).toBe(0);
    });

    test('should handle zoom animation state', () => {
        expect(canvas.zoomAnimation.active).toBe(false);

        canvas.startKeyboardZoom(true);

        expect(canvas.zoomAnimation.active).toBe(true);
        // currentFrame starts incrementing immediately
        expect(canvas.zoomAnimation.currentFrame).toBeGreaterThanOrEqual(0);
    });

    test('text-mode keyboard zoom keeps the caret center on the same canvas point', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const queued = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            queued.push(callback);
            return queued.length;
        });

        canvas.outlineEditor.active = false;
        canvas.textRunEditor.cursorX = 200;
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 40;
        canvas.viewportManager.panY = 150;
        canvas.render = jest.fn();

        const caretCenterY = (1000 + -300) / 2;
        const before = canvas.viewportManager.fontToScreenCoordinates(
            200,
            caretCenterY
        );
        const baselineBefore = canvas.viewportManager.fontToScreenCoordinates(
            200,
            0
        );

        canvas.startKeyboardZoom(true);
        while (queued.length > 0) {
            queued.shift()();
        }

        const after = canvas.viewportManager.fontToScreenCoordinates(
            200,
            caretCenterY
        );
        const baselineAfter = canvas.viewportManager.fontToScreenCoordinates(
            200,
            0
        );

        expect(after.x).toBeCloseTo(before.x, 5);
        expect(after.y).toBeCloseTo(before.y, 5);
        expect(baselineAfter.y).not.toBeCloseTo(baselineBefore.y, 5);
        expect(canvas.viewportManager.scale).toBeCloseTo(0.75, 5);
        expect(canvas.zoomAnimation.active).toBe(false);

        global.requestAnimationFrame = originalRequestAnimationFrame;
    });

    test('edit-mode keyboard zoom keeps the glyph bbox center on the same canvas point', () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        const queued = [];
        global.requestAnimationFrame = jest.fn((callback) => {
            queued.push(callback);
            return queued.length;
        });

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.getBoundingBoxCenterFontPosition = jest
            .fn()
            .mockReturnValue({ x: 120, y: 40 });
        canvas.viewportManager.scale = 0.5;
        canvas.viewportManager.panX = 20;
        canvas.viewportManager.panY = 180;
        canvas.render = jest.fn();

        const before = canvas.viewportManager.fontToScreenCoordinates(120, 40);

        canvas.startKeyboardZoom(true);
        while (queued.length > 0) {
            queued.shift()();
        }

        const after = canvas.viewportManager.fontToScreenCoordinates(120, 40);
        expect(after.x).toBeCloseTo(before.x, 5);
        expect(after.y).toBeCloseTo(before.y, 5);
        expect(canvas.viewportManager.scale).toBeCloseTo(0.75, 5);

        global.requestAnimationFrame = originalRequestAnimationFrame;
    });
});

describe('AxesManager coordinate fields', () => {
    let canvas;
    let getVariationAxesSpy;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        document.body.appendChild(canvas.axesManager.createAxesSection());

        window.currentFontModel = {
            axes: [
                {
                    name: { dflt: 'Weight' },
                    tag: 'wght',
                    min: 0,
                    default: 0,
                    max: 100,
                    map: [
                        [0, 100],
                        [100, 900]
                    ]
                }
            ]
        };

        getVariationAxesSpy = jest
            .spyOn(canvas.axesManager, 'getVariationAxes')
            .mockResolvedValue([
                {
                    tag: 'wght',
                    name: 'Weight',
                    min: 0,
                    max: 100,
                    default: 0
                }
            ]);
    });

    afterEach(() => {
        getVariationAxesSpy.mockRestore();
        delete window.currentFontModel;
        canvas.destroy();
    });

    test('keeps only font axes, clamped into range, in the variation location', async () => {
        // A stale axis (removed in Font Info, or from a URL) plus an
        // out-of-range value must not reach interpolation.
        canvas.axesManager.variationSettings = { wght: 500, wdth: 0 };
        await canvas.axesManager.updateAxesUI();
        expect(canvas.axesManager.variationSettings).toEqual({ wght: 100 });

        canvas.axesManager.setAxisValue('wdth', 50);
        canvas.axesManager.setAxisValue('wght', -20);
        expect(canvas.axesManager.variationSettings).toEqual({ wght: 0 });
    });

    test('keeps userspace and designspace axis inputs synchronized', async () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        global.requestAnimationFrame = (callback) => {
            callback(0);
            return 1;
        };

        try {
            await canvas.axesManager.updateAxesUI();

            const userspaceInput = document.querySelector(
                '.editor-axis-value[data-axis-tag="wght"]'
            );
            const designspaceInput = document.querySelector(
                '.editor-axis-value-designspace[data-axis-tag="wght"]'
            );
            const slider = document.querySelector(
                '.editor-axis-slider[data-axis-tag="wght"]'
            );

            expect(userspaceInput.value).toBe('0');
            expect(designspaceInput.value).toBe('100');

            expect(
                canvas.axesManager.getUserspaceValueForAxis('wght', 500)
            ).toBe(50);

            canvas.axesManager.setAxisValue('wght', 50);
            expect(userspaceInput.value).toBe('50');
            expect(designspaceInput.value).toBe('500');
            expect(slider.value).toBe('50');

            canvas.axesManager.setAxisValue('wght', 75);

            expect(userspaceInput.value).toBe('75');
            expect(designspaceInput.value).toBe('700');
            expect(slider.value).toBe('75');

            canvas.axesManager.setAxisValue('wght', 75.6);

            expect(userspaceInput.value).toBe('76');
            expect(designspaceInput.value).toBe('705');
            expect(slider.value).toBe('75.6');

            userspaceInput.value = '50.7';
            userspaceInput.dispatchEvent(
                new window.Event('input', { bubbles: true })
            );
            expect(userspaceInput.value).toBe('50');

            designspaceInput.value = '700.9';
            designspaceInput.dispatchEvent(
                new window.Event('input', { bubbles: true })
            );
            expect(designspaceInput.value).toBe('700');
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('prefers live model axis ranges over compiled-font axes for slider bounds', async () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        global.requestAnimationFrame = (callback) => {
            callback(0);
            return 1;
        };

        getVariationAxesSpy.mockRestore();
        window.currentFontModel.axes[0].max = 1000;
        canvas.axesManager.variationSettings = { wght: 1000 };

        try {
            await canvas.axesManager.updateAxesUI();
            const slider = document.querySelector(
                '.editor-axis-slider[data-axis-tag="wght"]'
            );
            expect(slider.min).toBe('0');
            expect(slider.max).toBe('1000');
            expect(slider.value).toBe('1000');
            expect(canvas.axesManager.variationSettings.wght).toBe(1000);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });

    test('snaps toward a stored layer location and releases after leaving the window', () => {
        const {
            applyAxisSliderDrawingSnap
        } = require('../js/glyph-canvas/variations');

        const approaching = applyAxisSliderDrawingSnap(49, [50], 2, []);
        expect(approaching.value).toBe(50);
        expect(approaching.disarmedValues).toEqual([]);

        const leavingRest = applyAxisSliderDrawingSnap(49, [50], 2, [50]);
        expect(leavingRest.value).toBe(49);
        expect(leavingRest.disarmedValues).toEqual([50]);

        const rearmed = applyAxisSliderDrawingSnap(47, [50], 2, [50]);
        expect(rearmed.value).toBe(47);
        expect(rearmed.disarmedValues).toEqual([]);

        const snapAgain = applyAxisSliderDrawingSnap(49, [50], 2, []);
        expect(snapAgain.value).toBe(50);
    });

    test('draws filled layer-location marks that follow the passed track color', async () => {
        const originalRequestAnimationFrame = global.requestAnimationFrame;
        global.requestAnimationFrame = (callback) => {
            callback(0);
            return 1;
        };

        window.currentFontModel.stations = [
            { id: 'light', location: { wght: 100 } },
            { id: 'regular', location: { wght: 500 } },
            { id: 'bold', location: { wght: 900 } }
        ];
        canvas.axesManager.variationSettings = { wght: 50 };

        try {
            await canvas.axesManager.updateAxesUI();
            const marks = [
                ...document.querySelectorAll('.editor-axis-drawing-mark')
            ];
            expect(marks).toHaveLength(3);
            expect(marks.map((mark) => mark.dataset.drawingLocation)).toEqual([
                '0',
                '50',
                '100'
            ]);
            expect(
                marks[0].classList.contains('editor-axis-drawing-mark-passed')
            ).toBe(true);
            expect(
                marks[1].classList.contains('editor-axis-drawing-mark-passed')
            ).toBe(true);
            expect(
                marks[2].classList.contains('editor-axis-drawing-mark-passed')
            ).toBe(false);
        } finally {
            global.requestAnimationFrame = originalRequestAnimationFrame;
        }
    });
});

// ==================== Text Run Editor Mirrored Functions ====================

describe('GlyphCanvas mirrored functions', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.textRunEditor.shapedGlyphs = [
            { cl: 0, g: 0, ax: 100, dx: 0, dy: 0 },
            { cl: 1, g: 1, ax: 100, dx: 0, dy: 0 },
            { cl: 1, g: 2, ax: 100, dx: 0, dy: 0 },
            { cl: 2, g: 3, ax: 100, dx: 0, dy: 0 }
        ];
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('findFirstGlyphAtClusterPosition should return the correct index', () => {
        expect(canvas.textRunEditor.findFirstGlyphAtClusterPosition(1)).toBe(1);
    });

    test('findLastGlyphAtClusterPosition should return the correct index', () => {
        expect(canvas.textRunEditor.findLastGlyphAtClusterPosition(1)).toBe(2);
    });

    test('findFirstGlyphAtClusterPosition should return -1 for non-existent cluster', () => {
        expect(canvas.textRunEditor.findFirstGlyphAtClusterPosition(99)).toBe(
            -1
        );
    });

    test('findLastGlyphAtClusterPosition should return -1 for non-existent cluster', () => {
        expect(canvas.textRunEditor.findLastGlyphAtClusterPosition(99)).toBe(
            -1
        );
    });
});

// ==================== Bounding Box Tests ====================

describe('GlyphCanvas bounding box calculation', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.outlineEditor.active = true;
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should return null when no layer data', () => {
        canvas.outlineEditor.drawingData = null;
        const bbox = canvas.outlineEditor.calculateGlyphBoundingBox();
        expect(bbox).toBe(null);
    });

    test('should calculate bounding box for points', () => {
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, type: 'l' },
                        { x: 100, y: 100, type: 'l' }
                    ]
                }
            ],
            anchors: []
        };
        const bbox = canvas.outlineEditor.calculateGlyphBoundingBox();
        expect(bbox).toBeTruthy();
        expect(bbox.minX).toBeLessThanOrEqual(0);
        expect(bbox.maxX).toBeGreaterThanOrEqual(100);
        expect(bbox.minY).toBeLessThanOrEqual(0);
        expect(bbox.maxY).toBeGreaterThanOrEqual(100);
    });
});

// ==================== State Management Tests ====================

describe('GlyphCanvas state management', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    afterEach(() => {
        canvas.destroy();
    });

    test('should track layer data dirty state', () => {
        expect(canvas.outlineEditor.drawingDataDirty).toBe(false);

        canvas.outlineEditor.active = true;
        canvas.outlineEditor.drawingData = {
            shapes: [
                {
                    nodes: [{ x: 0, y: 0, type: 'l' }],
                    closed: false
                }
            ],
            anchors: []
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.saveDrawingData = jest.fn();

        canvas.outlineEditor.moveSelectedPoints(10, 20);

        expect(canvas.outlineEditor.drawingDataDirty).toBe(false);
        expect(canvas.outlineEditor.saveDrawingData).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[0]).toEqual(
            expect.objectContaining({ x: 10, y: 20 })
        );
    });
});

// ==================== Cleanup Tests ====================

describe('Font interpolation feature-family cancellation', () => {
    test('cancels a pending base request when the user selects a feature family', async () => {
        defaultInterpolateGlyphSpy.mockRestore();
        const previousWorker = fontInterpolation.worker;
        const worker = { postMessage: jest.fn() };

        fontInterpolation.setWorker(worker);

        try {
            const baseRequest = fontInterpolation.interpolateGlyph(
                'dollar',
                { wght: 60 },
                true
            );
            const baseRejection = expect(baseRequest).rejects.toThrow(
                'Interpolation cancelled - newer request pending'
            );
            const featureRequest = fontInterpolation.interpolateGlyph(
                'dollar',
                { wght: 60 },
                true,
                ['dollar-feature']
            );
            const [baseMessage, featureMessage] =
                worker.postMessage.mock.calls.map(([message]) => message);

            await baseRejection;
            expect(fontInterpolation.pendingRequests.has(baseMessage.id)).toBe(
                false
            );

            fontInterpolation.handleWorkerMessage({
                data: {
                    type: 'interpolate',
                    id: baseMessage.id,
                    result: JSON.stringify({ width: 400 })
                }
            });
            expect(
                fontInterpolation.pendingRequests.has(featureMessage.id)
            ).toBe(true);

            fontInterpolation.handleWorkerMessage({
                data: {
                    type: 'interpolate',
                    id: featureMessage.id,
                    result: JSON.stringify({ width: 500 })
                }
            });
            await expect(featureRequest).resolves.toMatchObject({ width: 500 });
        } finally {
            fontInterpolation.resetRequestTracking();
            fontInterpolation.setWorker(previousWorker);
        }
    });
});

describe('GlyphCanvas cleanup', () => {
    let canvas;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
    });

    test('should clean up properly on destroy', () => {
        const container = document.getElementById('test-container');
        expect(container.children.length).toBeGreaterThan(0);

        const resizeObserver = canvas.resizeObserver;
        canvas.destroy();

        // ResizeObserver should have existed before destroy
        expect(resizeObserver).toBeTruthy();
    });

    test('should handle multiple destroy calls safely', () => {
        canvas.destroy();
        expect(() => canvas.destroy()).not.toThrow();
    });
});

describe('Linked component structural edits', () => {
    let canvas;
    let currentFontSpy;
    let dirtyIndicatorSpy;
    let syncDrawingToStorageSpy;

    const makeLinkedComponentFont = () =>
        Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'sourceA',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'sourceA-layer',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [{ name: 'top', x: 250, y: 700 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'sourceB',
                    category: 'Mark',
                    exported: true,
                    layers: [
                        {
                            id: 'sourceB-layer',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [{ name: '_top', x: 300, y: 680 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'sourceC',
                    category: 'Mark',
                    exported: true,
                    layers: [
                        {
                            id: 'sourceC-layer',
                            width: 500,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [{ name: '_top', x: 300, y: 650 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 500,
                            linked: true,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    reference: 'sourceA',
                                    transform: [1, 0, 0, 1, 0, 0],
                                    format_specific: {
                                        [GLYPHS_COMPONENT_ALIGNMENT_KEY]: 1
                                    }
                                },
                                {
                                    reference: 'sourceB',
                                    transform: [1, 0, 0, 1, 0, 0],
                                    format_specific: {
                                        [GLYPHS_COMPONENT_ALIGNMENT_KEY]: 1
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            width: 500,
                            linked: true,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'master-1'
                            },
                            location: { wght: 50 },
                            shapes: [
                                {
                                    reference: 'sourceA',
                                    transform: [1, 0, 0, 1, 0, 0],
                                    format_specific: {
                                        [GLYPHS_COMPONENT_ALIGNMENT_KEY]: 1
                                    }
                                },
                                {
                                    reference: 'sourceB',
                                    transform: [1, 0, 0, 1, 0, 0],
                                    format_specific: {
                                        [GLYPHS_COMPONENT_ALIGNMENT_KEY]: 1
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Linked Component Test' } },
            note: '',
            date: '2026-05-01',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        const font = makeLinkedComponentFont();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: font,
                documentState: { isUnsaved: false },
                isCloudBacked: () => false,
                babelfontData: { glyphs: [] }
            });
        dirtyIndicatorSpy = jest
            .spyOn(fontManager, 'updateDirtyIndicator')
            .mockResolvedValue();
        syncDrawingToStorageSpy = jest
            .spyOn(fontManager, 'syncDrawingFromModelToStorage')
            .mockReturnValue(true);
        window.currentFontModel = font;
        canvas.outlineEditor.active = true;
        canvas.outlineEditor.currentGlyphName = 'A';
        canvas.outlineEditor.selectedDrawingId = 'layer-1';
        canvas.outlineEditor.glyphStack = 'A@layer-1';
        canvas.outlineEditor.drawingData = JSON.parse(
            JSON.stringify(
                font.findGlyph('A').findDrawingById('layer-1').toJSON()
            )
        );
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.finalizeComponentPropertyPanelMutation = jest
            .fn()
            .mockResolvedValue();
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };
    });

    afterEach(() => {
        syncDrawingToStorageSpy.mockRestore();
        dirtyIndicatorSpy.mockRestore();
        currentFontSpy.mockRestore();
        canvas.destroy();
    });

    test('adds a component at the same shape index across linked layers', async () => {
        const font = fontManager.currentFont.fontModel;
        const [activeDrawing, linkedDrawing] = font.findGlyph('A').drawings;

        await canvas.addComponentToDrawing(activeDrawing, 'sourceB');

        expect(activeDrawing.shapes).toHaveLength(3);
        expect(linkedDrawing.shapes).toHaveLength(3);
        expect(activeDrawing.components[2].reference).toBe('sourceB');
        expect(linkedDrawing.components[2].reference).toBe('sourceB');
        expect(activeDrawing.components[2].toAffineArray().slice(4)).toEqual([
            -50, 20
        ]);
        expect(linkedDrawing.components[2].toAffineArray().slice(4)).toEqual([
            -50, 20
        ]);
        expect(activeDrawing.components[2].automaticAlignment).toBe(true);
        expect(linkedDrawing.components[2].automaticAlignment).toBe(true);
        expect(canvas.outlineEditor.selectedComponents).toEqual([2]);
        expect(syncDrawingToStorageSpy).toHaveBeenCalledWith('A', 'layer-1');
        expect(syncDrawingToStorageSpy).toHaveBeenCalledWith('A', 'layer-2');
    });

    test('places outlined components at the origin', async () => {
        const font = fontManager.currentFont.fontModel;
        const [activeDrawing, linkedDrawing] = font.findGlyph('A').drawings;
        const sourceDrawing = font.findGlyph('sourceA').drawings[0];
        sourceDrawing.data.shapes = [
            {
                closed: true,
                nodes: [
                    { x: 100, y: 200, nodetype: 'Line' },
                    { x: 300, y: 200, nodetype: 'Line' },
                    { x: 300, y: 600, nodetype: 'Line' },
                    { x: 100, y: 600, nodetype: 'Line' }
                ]
            }
        ];

        await canvas.addComponentToDrawing(activeDrawing, 'sourceA');

        expect(activeDrawing.components[2].toAffineArray().slice(4)).toEqual([
            0, 0
        ]);
        expect(linkedDrawing.components[2].toAffineArray().slice(4)).toEqual([
            0, 0
        ]);
    });

    test('replaces linked automatic components and recomposes their placement', async () => {
        const font = fontManager.currentFont.fontModel;
        const [activeDrawing, linkedDrawing] = font.findGlyph('A').drawings;
        const activeComponent = activeDrawing.components[1];
        canvas.outlineEditor.selectedComponents = [1];

        await canvas.commitComponentReferenceChange(
            activeDrawing,
            activeComponent,
            'sourceC'
        );

        expect(activeDrawing.components[1].reference).toBe('sourceC');
        expect(linkedDrawing.components[1].reference).toBe('sourceC');
        expect(activeDrawing.components[1].toAffineArray().slice(4)).toEqual([
            -50, 50
        ]);
        expect(linkedDrawing.components[1].toAffineArray().slice(4)).toEqual([
            -50, 50
        ]);
        expect(syncDrawingToStorageSpy).toHaveBeenCalledWith('A', 'layer-1');
        expect(syncDrawingToStorageSpy).toHaveBeenCalledWith('A', 'layer-2');
        const finalStorageSyncCall = Math.max(
            ...syncDrawingToStorageSpy.mock.invocationCallOrder
        );
        expect(
            window.patchSyncEngine.endTransaction.mock.invocationCallOrder[0]
        ).toBeGreaterThan(finalStorageSyncCall);
    });

    test.each(['Delete', 'Backspace'])(
        '%s removes selected components across linked layers',
        async (key) => {
            const font = fontManager.currentFont.fontModel;
            const [activeDrawing, linkedDrawing] = font.findGlyph('A').drawings;
            canvas.outlineEditor.selectedComponents = [1];

            const event = {
                key,
                preventDefault: jest.fn(),
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false
            };

            await canvas.outlineEditor.onKeyDown(event);

            expect(event.preventDefault).toHaveBeenCalled();
            expect(activeDrawing.shapes).toHaveLength(1);
            expect(linkedDrawing.shapes).toHaveLength(1);
            expect(activeDrawing.components[0].reference).toBe('sourceA');
            expect(linkedDrawing.components[0].reference).toBe('sourceA');
            expect(canvas.outlineEditor.selectedComponents).toEqual([]);
        }
    );

    test('PM-410: property panel edits flush pending keyboard preview commits before mutating the model', async () => {
        const font = fontManager.currentFont.fontModel;
        const [activeDrawing] = font.findGlyph('A').drawings;
        const activeComponent = activeDrawing.components[1];
        canvas.outlineEditor.selectedComponents = [1];

        const order = [];
        canvas.outlineEditor.hasPendingKeyboardPreviewCommit = jest.fn(
            () => true
        );
        canvas.outlineEditor.flushPendingKeyboardPreviewCommit = jest.fn(
            async () => {
                order.push('flush');
            }
        );
        const origCommit = canvas.commitAndFinalizeDrawingMutation.bind(canvas);
        jest.spyOn(
            canvas,
            'commitAndFinalizeDrawingMutation'
        ).mockImplementation(async (opts) => {
            order.push('mutate');
            return origCommit(opts);
        });

        await canvas.commitComponentReferenceChange(
            activeDrawing,
            activeComponent,
            'sourceC'
        );

        expect(
            canvas.outlineEditor.flushPendingKeyboardPreviewCommit
        ).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['flush', 'mutate']);

        order.length = 0;
        canvas.outlineEditor.flushPendingKeyboardPreviewCommit.mockClear();
        await canvas.commitComponentAutoAlignmentPropertyPanelValue(false);
        expect(
            canvas.outlineEditor.flushPendingKeyboardPreviewCommit
        ).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['flush', 'mutate']);
    });
});
