/**
 * PM-C9: derived entry fields (glyphName, touchedPaths, …) must not cost a set
 * of closures per entry, and must stay invisible to everything that copies or
 * sends an entry.
 */
const v8 = require('v8');
const { createLogEntry, normalizeChangeLogEntry } = require('../js/change-log');
const {
    unwrapRustDocProxiesForStructuredClone
} = require('../js/rust-doc-store');
const { cloneJsonValue } = require('../js/model-helpers');

const DERIVED_KEYS = [
    'glyphName',
    'layerId',
    'objectType',
    'objectId',
    'property',
    'touchedPaths',
    'touchedGlyphNames',
    'touchedDrawingKeys'
];

function entryFor(glyphName, extra = {}) {
    return createLogEntry({
        timestamp: 1,
        windowId: 'w',
        windowRoleLabel: 'Main',
        transactionLabel: null,
        transactionId: null,
        op: 'set',
        path: `glyphs.${glyphName}:layers.L1:width`,
        oldValue: 1,
        newValue: 2,
        ...extra
    });
}

describe('PM-C9 change-log entry accessors', () => {
    test('all entries share the same getter functions', () => {
        const a = entryFor('A');
        const b = normalizeChangeLogEntry(entryFor('B'));
        for (const key of DERIVED_KEYS) {
            const own = Object.getOwnPropertyDescriptor(a, key);
            expect(own).toMatchObject({
                configurable: true,
                enumerable: false,
                get: expect.any(Function)
            });
            expect(Object.getOwnPropertyDescriptor(b, key).get).toBe(own.get);
        }
    });

    test('each entry derives from its own, current path', () => {
        const a = entryFor('A');
        const b = entryFor('B.alt');
        expect([a.glyphName, b.glyphName]).toEqual(['A', 'B.alt']);
        expect(a.layerId).toBe('L1');
        expect(a.property).toBe('width');
        expect(a.touchedPaths).toEqual([a.path]);
        expect(a.touchedGlyphNames).toEqual(['A']);
        expect(b.touchedDrawingKeys).toHaveLength(1);
        a.path = 'glyphs.C:layers.L2:width';
        expect([a.glyphName, a.layerId]).toEqual(['C', 'L2']);
    });

    test('copies and messages carry no derived field and lose no real one', () => {
        const entry = entryFor('A', { oldValue: { x: 1 } });
        const realKeys = Object.keys(entry);
        for (const key of DERIVED_KEYS) expect(realKeys).not.toContain(key);

        // structuredClone and postMessage share this algorithm; jsdom has neither.
        const received = v8.deserialize(v8.serialize(entry));
        for (const copy of [received, { ...entry }]) {
            expect(Object.getOwnPropertyNames(copy)).toEqual(realKeys);
            expect(copy.oldValue).toEqual({ x: 1 });
        }
        const json = JSON.parse(JSON.stringify(entry));
        expect(cloneJsonValue(entry)).toEqual(json);
        for (const key of DERIVED_KEYS) expect(json).not.toHaveProperty(key);
    });

    test('window messages still unwrap model values held by an entry', () => {
        // The unwrapper walks only objects with a plain prototype.
        const entry = entryFor('A');
        expect(Object.getPrototypeOf(entry)).toBe(Object.prototype);
        expect(unwrapRustDocProxiesForStructuredClone([entry])[0]).toBe(entry);
    });
});
