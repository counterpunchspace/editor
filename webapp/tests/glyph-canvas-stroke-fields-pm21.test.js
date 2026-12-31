/** PM-21: pen point and stroke fields write only text the user typed. */
const { GlyphCanvas } = require('../js/glyph-canvas.ts');

const penPoint = (values) => ({
    width: 40,
    height: null,
    angle: 0,
    position: 0.25,
    progIn: 1,
    progOut: 1,
    ...values
});

describe('PM-21 number fields of the stroke cells', () => {
    let canvas;
    let write;
    let cell;
    const show = (el) => {
        cell = el;
        document.body.appendChild(cell);
    };
    const field = (name) => cell.querySelector(`[data-property-field=${name}]`);
    const press = (input, key) =>
        input.dispatchEvent(new KeyboardEvent('keydown', { key }));

    beforeEach(() => {
        write = jest.fn();
        canvas = Object.assign(Object.create(GlyphCanvas.prototype), {
            canvas: document.createElement('canvas'),
            // Chrome blurs a focused input that the rebuild removes.
            updatePropertyPanel: jest.fn(() => document.activeElement.blur()),
            outlineEditor: {
                setSelectedNodesPenPoint: write,
                setSelectedPathsStroke: write
            }
        });
        canvas.canvas.tabIndex = 0;
        document.body.appendChild(canvas.canvas);
    });
    afterEach(() => (document.body.innerHTML = ''));

    test.each([
        ['one pen point', [penPoint()], '0.25'],
        [
            'different pen points',
            [penPoint(), penPoint({ position: 0.75 })],
            ''
        ],
        ['a node without a pen point', [penPoint(), null], '0.25']
    ])('leaving an untouched field: %s', (_name, points, text) => {
        show(canvas.createPenPointPropertyCell(points, 40));
        const input = field('pen-point-pos');
        expect(input.value).toBe(text);
        input.focus();
        input.blur();
        input.focus();
        press(input, 'Enter');
        expect(write).not.toHaveBeenCalled();
    });

    test('Enter, then leaving, writes a typed value once', () => {
        show(canvas.createPenPointPropertyCell([penPoint()], 40));
        const input = field('pen-point-pos');
        input.focus();
        input.value = '0.333';
        press(input, 'Enter');
        expect(document.activeElement).toBe(canvas.canvas);
        expect(write.mock.calls).toEqual([[{ position: 0.333 }]]);
    });

    test('an arrow step is not written again on leaving', () => {
        show(canvas.createPenPointPropertyCell([penPoint()], 40));
        const input = field('pen-point-width');
        input.focus();
        press(input, 'ArrowUp');
        input.blur();
        expect(write.mock.calls).toEqual([[{ width: 41 }]]);
    });

    test('a held arrow key is one edit burst (PM-26)', () => {
        const engine = window.patchSyncEngine;
        const bursts = [];
        window.patchSyncEngine = {
            runInEditBurst: (key, step) => {
                bursts.push(key);
                return step();
            }
        };
        canvas.outlineEditor.selectedDrawingId = 'm1';
        try {
            show(canvas.createPenPointPropertyCell([penPoint()], 40));
            const input = field('pen-point-width');
            press(input, 'ArrowUp');
            press(input, 'ArrowUp');
        } finally {
            window.patchSyncEngine = engine;
        }
        expect(write.mock.calls).toEqual([[{ width: 41 }], [{ width: 42 }]]);
        expect(bursts).toHaveLength(2);
        expect(new Set(bursts).size).toBe(1);
    });

    test('Escape writes nothing', () => {
        show(canvas.createPenPointPropertyCell([penPoint()], 40));
        const input = field('pen-point-width');
        input.focus();
        input.value = '99';
        press(input, 'Escape');
        expect(write).not.toHaveBeenCalled();
    });

    test('clearing a typed field still clears the value', () => {
        show(canvas.createPenPointPropertyCell([penPoint({ height: 9 })], 40));
        const input = field('pen-point-height');
        input.focus();
        input.value = '';
        input.blur();
        expect(write.mock.calls).toEqual([[{ height: null }]]);
    });

    test('stroke width: untouched Enter writes nothing, a typed one once', () => {
        const stroke = {
            strokeWidth: 33.3333,
            strokeHeight: 33.3333,
            strokePos: 0.5,
            lineCapStart: 0,
            lineCapEnd: 0,
            lineJoin: 0
        };
        show(
            canvas.createPathStrokePropertyCell(
                [
                    {
                        stroke: { enabled: true },
                        _hasAnyPenPoints: () => false,
                        _readStrokeSettings: () => stroke
                    }
                ],
                false
            )
        );
        const input = field('path-stroke-width');
        input.focus();
        press(input, 'Enter');
        expect(write).not.toHaveBeenCalled();
        input.focus();
        input.value = '50';
        press(input, 'Enter');
        input.dispatchEvent(new Event('change'));
        expect(write).toHaveBeenCalledTimes(1);
    });
});
