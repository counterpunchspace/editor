/**
 * PM-24: Chrome's console keeps every logged object alive. Calls that are on
 * in production may log primitives only, so a closed page element, a stopped
 * worker or an old glyph can be freed.
 */

jest.mock('../wasm-dist/babelfont_fontc_web.js', () =>
    require('./__mocks__/babelfontWasmMock')
);

function heldObjects(spies) {
    return spies
        .flatMap((spy) => spy.mock.calls)
        .flat()
        .filter(
            (value) =>
                (typeof value === 'object' && value !== null) ||
                typeof value === 'function'
        );
}

const messages = (spies) =>
    spies
        .flatMap((spy) => spy.mock.calls)
        .map((call) => call.join(' '))
        .join('\n');

describe('PM-24: console calls hold no live objects', () => {
    let spies;

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = '';
        spies = ['log', 'warn', 'error'].map((method) =>
            jest.spyOn(console, method).mockImplementation(() => {})
        );
    });

    afterEach(() => {
        for (const spy of spies) spy.mockRestore();
        document.body.innerHTML = '';
    });

    test('every way a plot is found', async () => {
        document.body.innerHTML = `
            <div id="matplotlib-modal"><div id="matplotlib-modal-body"></div>
            <button id="matplotlib-modal-close-btn"></button></div>
            <div class="terminal" id="term"></div>`;
        require('../js/matplotlib-handler');
        const terminal = document.getElementById('term');
        const canvas = () => {
            const element = document.createElement('canvas');
            element.width = 200;
            element.height = 150;
            element.getContext = () => ({
                getImageData: () => ({ data: [0, 0, 0, 255] })
            });
            return element;
        };
        const add = (parent, tag, ...children) => {
            const element = document.createElement(tag);
            element.append(...children);
            parent.append(element);
        };
        add(document.body, 'matplotlib-figure');
        add(
            document.body,
            'section',
            document.createElement('matplotlib-figure')
        );
        add(document.body, 'div', canvas());
        add(
            document.body,
            'div',
            document.createElement('p'),
            document.createElement('p')
        );
        terminal.append(canvas());
        document.body.append(canvas());
        await new Promise((resolve) => setTimeout(resolve, 0));

        const text = messages(spies);
        for (const expected of [
            'Detected matplotlib-figure element',
            'Found matplotlib-figure elements in subtree',
            'Processing matplotlib-figure element',
            'Confirmed WebAgg plot div with canvas',
            'Potential WebAgg plot div with multiple children',
            'canvas in terminal: CANVAS 200×150',
            'canvas with content: CANVAS 200×150'
        ])
            expect(text).toContain(expected);
        expect(heldObjects(spies)).toEqual([]);
    });

    test('a compile worker that failed', () => {
        const { fontCompilation } = require('../js/font-compilation');
        const worker = { terminate: jest.fn() };
        for (const spy of spies) spy.mockClear();
        fontCompilation.handleWorkerError({
            message: 'out of memory',
            filename: 'fontc-worker.js',
            lineno: 12,
            target: worker
        });
        expect(messages(spies)).toContain('out of memory');
        expect(messages(spies)).toContain('fontc-worker.js:12');
        expect(heldObjects(spies)).toEqual([]);
    });

    test('an unknown message to the compile worker', async () => {
        const originalPostMessage = global.self.postMessage;
        global.self.postMessage = jest.fn();
        require('../js/fontc-worker');
        await global.self.onmessage({ data: { type: 'init', id: 1 } });
        for (const spy of spies) spy.mockClear();
        try {
            await global.self.onmessage({
                data: { type: 'notAThing', id: 7, babelfontJson: '{}' }
            });
        } finally {
            global.self.postMessage = originalPostMessage;
        }
        expect(messages(spies)).toContain('notAThing (id 7)');
        expect(heldObjects(spies)).toEqual([]);
    });

    test('a shape that is a path and a component at once', () => {
        const { default: fontManager } = require('../js/font-manager');
        for (const spy of spies) spy.mockClear();
        fontManager.normalizeShapeForRust({ nodes: [], reference: 'A' });
        expect(messages(spies)).toContain('nodes, reference');
        expect(heldObjects(spies)).toEqual([]);
    });
});
