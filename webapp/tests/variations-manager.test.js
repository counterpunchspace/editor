jest.mock('../js/opentype-table-reader', () => ({
    ...jest.requireActual('../js/opentype-table-reader'),
    get_font_axes: jest.fn(() => JSON.stringify([]))
}));

describe('AxesManager renderGeneration (PM-43)', () => {
    let AxesManager;
    let originalRequestAnimationFrame;

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        originalRequestAnimationFrame = window.requestAnimationFrame;
        window.currentFontModel = {
            axes: [
                {
                    tag: 'wght',
                    name: { dflt: 'Weight' },
                    min: 100,
                    max: 900,
                    default: 400
                }
            ]
        };

        ({ AxesManager } = require('../js/glyph-canvas/variations'));
    });

    afterEach(() => {
        window.requestAnimationFrame = originalRequestAnimationFrame;
        delete window.currentFontModel;
    });

    test('superseded rAF cannot wipe a newer PM-41 fast-path updateAxesUI() call', async () => {
        const queuedFrames = [];
        window.requestAnimationFrame = (callback) => {
            queuedFrames.push(callback);
            return queuedFrames.length;
        };

        const manager = new AxesManager();
        document.body.appendChild(manager.createAxesSection());

        const wghtAxes = [
            { tag: 'wght', name: 'Weight', min: 100, max: 900, default: 400 }
        ];
        const getVariationAxesSpy = jest.spyOn(manager, 'getVariationAxes');

        // 1. Initial render paints the Weight slider.
        getVariationAxesSpy.mockResolvedValueOnce(wghtAxes);
        await manager.updateAxesUI();
        expect(queuedFrames.length).toBe(1);
        queuedFrames.shift()(0);

        const initialSlider = manager.axesSection.querySelector(
            'input[type="range"][data-axis-tag="wght"]'
        );
        expect(initialSlider).not.toBeNull();

        // 2. An intermediate update sees empty axes and queues a clear rAF.
        getVariationAxesSpy.mockResolvedValueOnce([]);
        await manager.updateAxesUI();
        expect(queuedFrames.length).toBe(1);

        // 3. Before the clear rAF runs, a newer updateAxesUI() hits the PM-41
        //    fast path (signature still matches and DOM still has children).
        getVariationAxesSpy.mockResolvedValueOnce(wghtAxes);
        await manager.updateAxesUI();
        expect(queuedFrames.length).toBe(1);

        // 4. Flushing the superseded clear rAF must NOT wipe the rendered axes DOM.
        queuedFrames.shift()(0);
        expect(
            manager.axesSection.querySelector(
                'input[type="range"][data-axis-tag="wght"]'
            )
        ).toBe(initialSlider);
        expect(manager.axesSection.childNodes.length).toBeGreaterThan(0);
    });

    test('createAxesSection() invalidates in-flight updateAxesUI() rAF callbacks', async () => {
        const queuedFrames = [];
        window.requestAnimationFrame = (callback) => {
            queuedFrames.push(callback);
            return queuedFrames.length;
        };

        const manager = new AxesManager();
        const firstSection = manager.createAxesSection();
        document.body.appendChild(firstSection);

        jest.spyOn(manager, 'getVariationAxes').mockResolvedValue([
            { tag: 'wght', name: 'Weight', min: 100, max: 900, default: 400 }
        ]);

        await manager.updateAxesUI();
        expect(queuedFrames.length).toBe(1);

        const secondSection = manager.createAxesSection();
        document.body.appendChild(secondSection);

        queuedFrames.shift()(0);
        expect(secondSection.childNodes.length).toBe(0);
    });

    test('stale getVariationAxes() resolution returns early when superseded', async () => {
        const queuedFrames = [];
        window.requestAnimationFrame = (callback) => {
            queuedFrames.push(callback);
            return queuedFrames.length;
        };

        const manager = new AxesManager();
        document.body.appendChild(manager.createAxesSection());

        let resolveFirst;
        const firstAxesPromise = new Promise((resolve) => {
            resolveFirst = resolve;
        });

        const getVariationAxesSpy = jest.spyOn(manager, 'getVariationAxes');
        getVariationAxesSpy
            .mockReturnValueOnce(firstAxesPromise)
            .mockResolvedValueOnce([
                {
                    tag: 'wght',
                    name: 'Weight',
                    min: 100,
                    max: 900,
                    default: 400
                }
            ]);

        const firstUpdate = manager.updateAxesUI();
        await manager.updateAxesUI();
        expect(queuedFrames.length).toBe(1);
        queuedFrames.shift()(0);

        // Now resolve the older call with empty axes; it must bail out.
        resolveFirst([]);
        await firstUpdate;

        expect(queuedFrames.length).toBe(0);
        expect(
            manager.axesSection.querySelector(
                'input[type="range"][data-axis-tag="wght"]'
            )
        ).not.toBeNull();
    });
});
