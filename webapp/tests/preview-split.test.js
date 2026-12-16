const {
    PREVIEW_SPLIT_STORAGE_KEY,
    PreviewSplitController,
    computeCenteredPan,
    computeDefaultPreviewPointSize,
    computeFontBoundsFromFrame,
    computeFontCenterFromFrame,
    computeParentPanDelta,
    computeViewportFrameStyle,
    loadSavedPreviewSplitState,
    parseSavedPreviewSplitState,
    projectFontBoundsToScreen,
    savePreviewSplitState
} = require('../js/glyph-canvas/preview-split');
const { ViewportManager } = require('../js/glyph-canvas/viewport');
const { setPreviewArea } = require('../js/window-ui-state');

describe('preview-split geometry', () => {
    test('computeDefaultPreviewPointSize steps down by ~1/3 with sensible floor', () => {
        expect(computeDefaultPreviewPointSize(120)).toBe(40);
        expect(computeDefaultPreviewPointSize(42)).toBe(14);
        expect(computeDefaultPreviewPointSize(15)).toBe(8);
        expect(computeDefaultPreviewPointSize(0)).toBe(24);
    });

    test('centered pan keeps upper viewport frame dead-center in lower panel', () => {
        const primary = { scale: 0.2, panX: 120, panY: 260 };
        const primaryFrame = { left: 40, top: 20, width: 600, height: 300 };

        const center = computeFontCenterFromFrame(primary, primaryFrame);
        const upperBounds = computeFontBoundsFromFrame(primary, primaryFrame);

        const lowerScale = 0.05; // 4× smaller
        const lowerWidth = 600;
        const lowerHeight = 180;
        const { panX, panY } = computeCenteredPan(
            lowerScale,
            lowerWidth,
            lowerHeight,
            center.x,
            center.y
        );

        const projected = projectFontBoundsToScreen(upperBounds, {
            scale: lowerScale,
            panX,
            panY
        });

        expect(projected.width).toBeCloseTo(600 * (0.05 / 0.2), 6);
        expect(projected.height).toBeCloseTo(300 * (0.05 / 0.2), 6);
        expect(projected.left + projected.width / 2).toBeCloseTo(
            lowerWidth / 2,
            6
        );
        expect(projected.top + projected.height / 2).toBeCloseTo(
            lowerHeight / 2,
            6
        );
    });

    test('computeParentPanDelta scales drag delta by parentScale / sourceScale', () => {
        const delta = computeParentPanDelta(10, -6, 0.05, 0.2);
        expect(delta.dx).toBeCloseTo(40, 6);
        expect(delta.dy).toBeCloseTo(-24, 6);
    });

    test('computeViewportFrameStyle darkens outline and shrinks dashes for smaller frames', () => {
        const big = computeViewportFrameStyle({ width: 500, height: 340 });
        const medium = computeViewportFrameStyle({ width: 220, height: 140 });
        const small = computeViewportFrameStyle({ width: 50, height: 32 });

        expect(small.strokeAlpha).toBeGreaterThan(medium.strokeAlpha);
        expect(medium.strokeAlpha).toBeGreaterThan(big.strokeAlpha);
        expect(small.strokeAlpha).toBeGreaterThan(small.fillAlpha * 4);
        expect(small.dashOnPx).toBeLessThan(medium.dashOnPx);
        expect(medium.dashOnPx).toBeLessThan(big.dashOnPx);
        expect(small.dashOffPx).toBeLessThan(big.dashOffPx);
    });
});

describe('PreviewSplitController', () => {
    function createMockHost() {
        const container = document.createElement('div');
        container.id = 'glyph-canvas-container';
        const primarySlot = document.createElement('div');
        primarySlot.className = 'glyph-canvas-primary-slot';
        container.appendChild(primarySlot);
        document.body.appendChild(container);

        const viewportManager = new ViewportManager(0.16, 100, 200);
        const renderCalls = [];
        const renderer = {
            renderPassivePreview: jest.fn(
                (targetCanvas, viewport, upperFrameFontBounds) => {
                    renderCalls.push({
                        targetCanvas,
                        scale: viewport.scale,
                        panX: viewport.panX,
                        panY: viewport.panY,
                        upperFrameFontBounds
                    });
                }
            )
        };

        const host = {
            container,
            primarySlot,
            canvas: document.createElement('canvas'),
            viewportManager,
            renderer,
            previewChromeOpacity: 1,
            getCanvasContentFrame: () => ({
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                width: 600,
                height: 300
            }),
            onResize: jest.fn(),
            render: jest.fn(),
            clearCmdZeroStage1: jest.fn()
        };

        return {
            host,
            container,
            primarySlot,
            viewportManager,
            renderer,
            renderCalls
        };
    }

    beforeEach(() => {
        document.body.innerHTML = '';
        localStorage.clear();
        window.currentFontModel = { upm: 1000 };
        setPreviewArea('small');
    });

    afterEach(() => {
        delete window.currentFontModel;
    });

    test('transitions single -> split-2 -> split-3 and caps at 3 panels', () => {
        const { host, container } = createMockHost();
        const ctrl = new PreviewSplitController(host);

        expect(ctrl.panelCount()).toBe(1);
        expect(ctrl.getState().kind).toBe('single');

        expect(ctrl.addPanel()).toBe(true);
        expect(ctrl.panelCount()).toBe(2);
        expect(ctrl.getState().kind).toBe('split-2');
        expect(
            container.querySelectorAll('.glyph-preview-split-panel').length
        ).toBe(1);
        expect(
            container.querySelector('#glyph-preview-split-add-btn-1').hidden
        ).toBe(false);

        expect(ctrl.addPanel()).toBe(true);
        expect(ctrl.panelCount()).toBe(3);
        expect(ctrl.getState().kind).toBe('split-3');
        expect(
            container.querySelectorAll('.glyph-preview-split-panel').length
        ).toBe(2);
        expect(
            container.querySelector('#glyph-preview-split-add-btn-1').hidden
        ).toBe(true);
        // Level 2 has close button only, never a + button
        expect(
            container.querySelector('#glyph-preview-split-close-btn-2')
        ).toBeTruthy();
        expect(
            container.querySelector('#glyph-preview-split-add-btn-2')
        ).toBeNull();

        // Max 3 panels
        expect(ctrl.addPanel()).toBe(false);
        expect(ctrl.panelCount()).toBe(3);

        ctrl.destroy();
    });

    test('closing Preview 1 while Preview 2 is open promotes Preview 2 point size', () => {
        const { host } = createMockHost();
        const ctrl = new PreviewSplitController(host);

        ctrl.addPanel();
        ctrl.addPanel();
        ctrl.setPanelPointSize(1, 48);
        ctrl.setPanelPointSize(2, 14);

        expect(ctrl.closePanel(1)).toBe(true);
        expect(ctrl.panelCount()).toBe(2);
        expect(ctrl.getPanelPointSize(1)).toBeCloseTo(14, 1);
        expect(
            host.container.querySelector('#glyph-preview-split-add-btn-1')
                .hidden
        ).toBe(false);

        expect(ctrl.closePanel(1)).toBe(true);
        expect(ctrl.panelCount()).toBe(1);
        expect(
            host.container.querySelectorAll('.glyph-preview-split-panel').length
        ).toBe(0);

        ctrl.destroy();
    });

    test('setting preview point size does not emit global glyphCanvasViewportChanged', () => {
        const { host, viewportManager } = createMockHost();
        const ctrl = new PreviewSplitController(host);
        const onViewportChanged = jest.fn();
        window.addEventListener(
            'glyphCanvasViewportChanged',
            onViewportChanged
        );

        ctrl.addPanel();
        const primaryScaleBefore = viewportManager.scale;
        ctrl.setPanelPointSize(1, 36);

        expect(viewportManager.scale).toBe(primaryScaleBefore);
        expect(ctrl.getPanelPointSize(1)).toBeCloseTo(36, 1);
        expect(onViewportChanged).not.toHaveBeenCalled();

        window.removeEventListener(
            'glyphCanvasViewportChanged',
            onViewportChanged
        );
        ctrl.destroy();
    });

    test('renders lower panels with divider lines and no viewport box during small, medium, and full preview', () => {
        const { host, renderer } = createMockHost();
        host.canvas.getBoundingClientRect = () => ({
            left: 0,
            top: 0,
            right: 1200,
            bottom: 800,
            width: 1200,
            height: 800,
            x: 0,
            y: 0,
            toJSON: () => ({})
        });
        const ctrl = new PreviewSplitController(host);
        ctrl.addPanel();
        ctrl.addPanel();

        const previewCanvases = host.container.querySelectorAll(
            '.glyph-preview-split-canvas'
        );
        previewCanvases.forEach((c) => {
            c.getBoundingClientRect = () => ({
                left: 200,
                top: 400,
                right: 800,
                bottom: 580,
                width: 600,
                height: 180,
                x: 200,
                y: 400,
                toJSON: () => ({})
            });
        });

        // Medium preview: both lower panels render onto host.canvas clipped bands with top divider line & no viewport box
        setPreviewArea('medium');
        host.previewChromeOpacity = 0;
        ctrl.render();
        expect(renderer.renderPassivePreview).toHaveBeenCalledTimes(2);
        const mediumCall1 = renderer.renderPassivePreview.mock.calls[0];
        const mediumCall2 = renderer.renderPassivePreview.mock.calls[1];
        expect(mediumCall1[0]).toBe(host.canvas);
        expect(mediumCall1[2]).toBeNull();
        expect(mediumCall1[3]).toMatchObject({
            showViewportFrame: false,
            drawTopDividerLine: true
        });
        expect(mediumCall1[3].clipRect.width).toBe(1200);
        expect(mediumCall2[0]).toBe(host.canvas);
        expect(mediumCall2[2]).toBeNull();
        expect(mediumCall2[3]).toMatchObject({
            showViewportFrame: false,
            drawTopDividerLine: true
        });

        // Full preview: same expanded band rendering
        renderer.renderPassivePreview.mockClear();
        setPreviewArea('full');
        host.previewChromeOpacity = 0;
        ctrl.render();
        expect(renderer.renderPassivePreview).toHaveBeenCalledTimes(2);
        expect(renderer.renderPassivePreview.mock.calls[0][0]).toBe(
            host.canvas
        );
        expect(renderer.renderPassivePreview.mock.calls[0][3]).toMatchObject({
            showViewportFrame: false,
            drawTopDividerLine: true
        });

        // Expanded pan and wheel hit-testing routes by Y band to panel 1 and panel 2
        const band1 = ctrl.getState().panel1.expandedBand;
        const band2 = ctrl.getState().panel2.expandedBand;
        expect(ctrl.hitTestExpandedPreviewPanel(band1.top + 10)).toBe(
            ctrl.getState().panel1
        );
        expect(ctrl.hitTestExpandedPreviewPanel(band2.top + 10)).toBe(
            ctrl.getState().panel2
        );
        expect(ctrl.hitTestExpandedPreviewPanel(10)).toBeNull();

        // Small preview: renders onto panel canvases with viewport box removed
        renderer.renderPassivePreview.mockClear();
        setPreviewArea('small');
        host.previewChromeOpacity = 0;
        ctrl.render();
        expect(renderer.renderPassivePreview).toHaveBeenCalledTimes(2);
        expect(renderer.renderPassivePreview.mock.calls[0][0]).toBe(
            previewCanvases[0]
        );
        expect(renderer.renderPassivePreview.mock.calls[0][2]).toBeNull();
        expect(renderer.renderPassivePreview.mock.calls[0][3]).toMatchObject({
            showViewportFrame: false
        });

        ctrl.destroy();
    });

    test('shows paragraph width handles on preview panels only when hovering text and allows dragging', () => {
        const { host, renderer } = createMockHost();
        let columnWidth = 4000;
        let columnLeft = 0;
        host.textRunEditor = {
            paragraphLayouts: [
                {
                    paragraphIndex: 0,
                    start: 0,
                    end: 20,
                    newlineIndex: null,
                    firstVisualLineIndex: 0,
                    lastVisualLineIndex: 1,
                    naturalWidth: 4000,
                    maxVisualLineWidth: 4000,
                    isEmpty: false
                }
            ],
            get paragraphWidth() {
                return columnWidth;
            },
            getEffectiveParagraphColumn: () => ({
                left: columnLeft,
                width: columnWidth,
                right: columnLeft + columnWidth,
                isExplicit: true
            }),
            getUsedLineHeight: () => 1000,
            setParagraphColumn: jest.fn((w, x) => {
                columnWidth = w;
                columnLeft = x;
            }),
            setParagraphWidth: jest.fn((w) => {
                columnWidth = w;
            }),
            call: jest.fn()
        };
        host.getTextModeVerticalMetricsBand = () => ({
            lowest: -250,
            highest: 800
        });

        const ctrl = new PreviewSplitController(host);
        ctrl.addPanel();
        const panel1 = ctrl.getState().panel1;
        panel1.canvas.getBoundingClientRect = () => ({
            left: 0,
            top: 0,
            right: 600,
            bottom: 300,
            width: 600,
            height: 300,
            x: 0,
            y: 0,
            toJSON: () => ({})
        });

        // At rest (pointer not hovering text): no paragraph handles passed
        renderer.renderPassivePreview.mockClear();
        ctrl.render();
        expect(
            renderer.renderPassivePreview.mock.calls[0][3].paragraphHandles
        ).toBeUndefined();

        // Compute screen position of the paragraph text center inside panel 1
        const textCenterScreen = panel1.viewport.fontToScreenCoordinates(
            2000,
            200
        );
        panel1.canvas.dispatchEvent(
            new MouseEvent('pointermove', {
                clientX: textCenterScreen.x,
                clientY: textCenterScreen.y,
                bubbles: true
            })
        );
        expect(panel1.textHovered).toBe(true);

        renderer.renderPassivePreview.mockClear();
        ctrl.render();
        const handles =
            renderer.renderPassivePreview.mock.calls[0][3].paragraphHandles;
        expect(handles).toHaveLength(2);

        // Hover & drag the right handle leftwards by 50px
        const rightHandle = handles.find((h) => h.side === 'right');
        panel1.canvas.dispatchEvent(
            new MouseEvent('pointerdown', {
                clientX: rightHandle.screenX,
                clientY: rightHandle.screenY,
                button: 0,
                bubbles: true
            })
        );
        panel1.canvas.dispatchEvent(
            new MouseEvent('pointermove', {
                clientX: rightHandle.screenX - 50,
                clientY: rightHandle.screenY,
                bubbles: true
            })
        );
        panel1.canvas.dispatchEvent(
            new MouseEvent('pointerup', {
                clientX: rightHandle.screenX - 50,
                clientY: rightHandle.screenY,
                bubbles: true
            })
        );
        expect(host.textRunEditor.setParagraphColumn).toHaveBeenCalled();
        expect(columnWidth).toBeLessThan(4000);
        expect(columnLeft).toBe(0);
        expect(host.textRunEditor.call).toHaveBeenCalledWith('layoutchanged');

        // Leaving canvas clears hover and hides handles again
        panel1.canvas.dispatchEvent(new MouseEvent('pointerleave'));
        expect(panel1.textHovered).toBe(false);
        renderer.renderPassivePreview.mockClear();
        ctrl.render();
        expect(
            renderer.renderPassivePreview.mock.calls[0][3].paragraphHandles
        ).toBeUndefined();

        ctrl.destroy();
    });

    test('persists and restores open panels, relative ratios, and point sizes across reloads', () => {
        const { host: host1 } = createMockHost();
        const ctrl1 = new PreviewSplitController(host1);
        ctrl1.addPanel();
        ctrl1.addPanel();
        ctrl1.setPanelPointSize(1, 36);
        ctrl1.setPanelPointSize(2, 12);

        // Simulate custom divider ratios saved
        const raw = JSON.parse(localStorage.getItem(PREVIEW_SPLIT_STORAGE_KEY));
        expect(raw.pointSizes).toEqual([36, 12]);
        expect(raw.ratios.length).toBe(3);

        savePreviewSplitState({
            ratios: [0.5, 0.3, 0.2],
            pointSizes: [36, 12]
        });
        ctrl1.destroy();

        // Restore into a fresh controller (even with a different font UPM)
        window.currentFontModel = { upm: 2048 };
        const { host: host2 } = createMockHost();
        const ctrl2 = new PreviewSplitController(host2);
        ctrl2.restore();

        expect(ctrl2.panelCount()).toBe(3);
        expect(ctrl2.getPanelPointSize(1)).toBeCloseTo(36, 1);
        expect(ctrl2.getPanelPointSize(2)).toBeCloseTo(12, 1);
        const restored = ctrl2.getState();
        expect(restored.ratio0).toBeCloseTo(0.5, 4);
        expect(restored.ratio1).toBeCloseTo(0.3, 4);
        expect(restored.ratio2).toBeCloseTo(0.2, 4);

        // Closing back to single clears storage
        ctrl2.closePanel(2);
        ctrl2.closePanel(1);
        expect(loadSavedPreviewSplitState()).toBeNull();
        expect(localStorage.getItem(PREVIEW_SPLIT_STORAGE_KEY)).toBeNull();

        ctrl2.destroy();
    });

    test('parseSavedPreviewSplitState rejects malformed storage cleanly', () => {
        expect(parseSavedPreviewSplitState(null)).toBeNull();
        expect(parseSavedPreviewSplitState('not json')).toBeNull();
        expect(
            parseSavedPreviewSplitState(
                JSON.stringify({ ratios: [0.5, 0.5], pointSizes: [12, 8] })
            )
        ).toBeNull();
        expect(
            parseSavedPreviewSplitState(
                JSON.stringify({ ratios: [0.5, -0.5], pointSizes: [12] })
            )
        ).toBeNull();
    });
});
