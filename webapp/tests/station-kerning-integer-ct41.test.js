/** CT-41: kerning is stored as 16-bit integers, as Rust and Python read it. */
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { setKerningPairValueOnStation } = require('../js/kerning-utils');

describe.each(['kerning', 'kerning_rtl'])('CT-41 station.%s', (prop) => {
    let engine;
    let station;
    const saved = {};
    const stored = () => ({
        ...engine.captureYDocFontJson().masters[0][prop]
    });

    beforeEach(() => {
        engine = new PatchSyncEngine('win-test');
        engine.initFromJson({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'm1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { 'A:V': -80 },
                    kerning_rtl: { 'A:V': -80 }
                }
            ],
            glyphs: [],
            features: { classes: {}, prefixes: {}, features: [] }
        });
        for (const key of [
            'currentFontModel',
            'patchSyncEngine',
            'changeBridge'
        ])
            saved[key] = window[key];
        const font = Font.fromData(engine.getDocView());
        window.currentFontModel = font;
        window.patchSyncEngine = engine;
        window.changeBridge = engine;
        station = font.stations[0];
    });
    afterEach(() => {
        Object.assign(window, saved);
        engine.destroy();
    });

    test('rounds and clamps a pair written directly', () => {
        station[prop]['A:V'] = -80.6;
        station[prop]['A:T'] = 40000;
        station[prop]['A:Y'] = -40000;
        expect(station[prop]['A:V']).toBe(-81);
        expect(stored()).toEqual({ 'A:V': -81, 'A:T': 32767, 'A:Y': -32768 });
    });

    test('rounds and clamps a whole map, below and above the per-key limit', () => {
        station[prop] = { 'A:V': -80.2, 'A:T': 12.7 };
        expect(stored()).toEqual({ 'A:V': -80, 'A:T': 13 });
        const many = {};
        for (let i = 0; i < 100; i++) many[`A:g${i}`] = i + 0.25;
        station[prop] = many;
        expect(Object.values(stored()).sort((a, b) => a - b)).toEqual(
            Array.from({ length: 100 }, (_, i) => i)
        );
    });

    test('rounds a pair the kerning tools write', () => {
        setKerningPairValueOnStation(
            station,
            'A',
            'V',
            -10.4,
            prop === 'kerning_rtl'
        );
        expect(stored()).toEqual({ 'A:V': -10 });
    });

    test('refuses a value that is not a number', () => {
        expect(() => {
            station[prop]['A:V'] = NaN;
        }).toThrow('must be a number');
        expect(() => {
            station[prop] = { 'A:V': NaN };
        }).toThrow('must be a number');
        expect(stored()).toEqual({ 'A:V': -80 });
    });
});
