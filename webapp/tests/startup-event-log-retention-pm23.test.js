/**
 * PM-23: Chrome's console keeps every logged object alive. A startup log that
 * holds the font (or anything that reaches it) keeps the closed font's memory,
 * so startup events may log short primitives only.
 */
const { registerStartupEventLogging } = require('../js/startup-event-log');

const STARTUP_EVENTS = [
    'unsupportedBrowserContinue',
    'fontLoaded',
    'fontOpenLifecycle',
    'fontModelReady',
    'canvasInitialReady',
    'editingFontCompiled',
    'fontReady'
];

/** What the real events carry, with an object in every field that could hold one. */
function hostileDetail() {
    const font = { glyphs: [{ name: 'A' }] };
    return {
        path: 'Test.babelfont',
        openSessionId: 'session-1',
        phase: 'modelReady',
        openedAt: 12,
        reloaded: true,
        babelfontData: new Proxy(font, {}),
        localSparseBootstrap: { hydrate: () => font },
        residentFontData: font,
        babelfontJson: 'x'.repeat(100000),
        fontBytes: new Uint8Array(8),
        sourcePlugin: { getId: () => 'memory', font },
        fileHandle: { font },
        currentWindow: window,
        ownerDocument: document,
        load: () => font,
        futureField: { nested: { font } }
    };
}

describe('PM-23 startup event log', () => {
    /** Read from the registration, so an event added later is covered too. */
    const listeners = new Map();
    let logged;
    let logSpy;

    beforeAll(() => {
        const listenSpy = jest
            .spyOn(window, 'addEventListener')
            .mockImplementation((name, listener) => {
                listeners.set(name, listener);
            });
        registerStartupEventLogging();
        listenSpy.mockRestore();
    });

    function fire(name) {
        listeners.get(name)(new CustomEvent(name, { detail: hostileDetail() }));
    }

    beforeEach(() => {
        logged = [];
        logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
            if (String(args[0]).startsWith('[StartupEvent]')) logged.push(args);
        });
    });

    afterEach(() => logSpy.mockRestore());

    test('no event logs an object, a function or a long string', () => {
        expect([...listeners.keys()].sort()).toEqual(
            [...STARTUP_EVENTS].sort()
        );
        for (const name of listeners.keys()) fire(name);
        expect(logged).toHaveLength(STARTUP_EVENTS.length);
        const retained = [];
        for (const [label, summary, ...rest] of logged) {
            expect(rest).toEqual([]);
            for (const [key, value] of Object.entries(summary)) {
                const isObject = value !== null && typeof value === 'object';
                if (
                    isObject ||
                    typeof value === 'function' ||
                    String(value).length > 1000
                ) {
                    retained.push(`${label}: ${key}`);
                }
            }
        }
        expect(retained).toEqual([]);
    });

    test('the log still names the font, its session and its plugin', () => {
        const summaryOf = (name) => {
            fire(name);
            return logged[logged.length - 1][1];
        };
        expect(summaryOf('fontModelReady')).toEqual({ path: 'Test.babelfont' });
        expect(summaryOf('fontLoaded')).toEqual({
            path: 'Test.babelfont',
            sourcePluginId: 'memory'
        });
        expect(summaryOf('fontReady')).toMatchObject({
            path: 'Test.babelfont',
            openSessionId: 'session-1',
            openedAt: 12,
            reloaded: true
        });
    });
});
