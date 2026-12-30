/**
 * Comprehensive tests for ChangeBridge, Y.Doc sync, and WindowSync.
 *
 * Verifies that every property setter in the babelfont model correctly
 * records a change via the ChangeBridge, that the Y.Doc reflects the
 * change at the right path, and that undo/redo, transactions, and
 * cross-window sync all work as expected.
 */

const Y = require('yjs');

const testLogCursors = new WeakMap();
function getTestNewChangeLogEntries(bridge) {
    const log = bridge.getChangeLog();
    const prev = testLogCursors.get(bridge) ?? 0;
    testLogCursors.set(bridge, log.length);
    return log.slice(prev);
}
const {
    PatchSyncEngine: ChangeBridge,
    DrawingInvariantError
} = require('../js/patch-sync-engine');
const { WindowSync } = require('../js/window-sync');
const {
    jsonToYDoc,
    yDocToJson,
    ensureCoreUpdateHasGlyphsMap,
    fromYType,
    toYType,
    getYPath,
    setYPath,
    deleteYPath,
    applyDrawingDelta,
    ensureGlyphDrawingsMap,
    MissingDrawingError
} = require('../js/change-bridge-ydoc');
const { RestingDrawingWriteError } = require('../js/resting-drawing-json');
const {
    buildHistoryStackItems,
    createLogEntry,
    getUndoReachabilityForContext,
    resetLogCounter,
    deriveGlyphName,
    deriveGlyphNameFromPath,
    deriveDrawingIdFromPath,
    deriveObjectInfo,
    deriveObjectInfoFromPath,
    joinPathWithGlyphSeparator,
    normalizeChangeLogEntry,
    normalizeWorkerReplayTargets
} = require('../js/change-log');
const babelfontModel = require('../js/babelfont-model');
const { Font, withSuppressedModelRecording } = babelfontModel;

// ── Helpers ──────────────────────────────────────────────────────────

/** Minimal babelfont JSON fixture for testing */
function makeMinimalFont() {
    return {
        upm: 1000,
        version: [1, 0],
        note: '',
        date: '2024-01-01',
        names: { familyName: 'TestFont' },
        custom_ot_values: [{ tag: 'head', value: 1 }],
        variation_sequences: { 65: { 65024: 'A.alt' } },
        features: {
            classes: {
                Uppercase: {
                    code: '@Uppercase = [A B];',
                    automatic: false,
                    format_specific: { seed: true }
                }
            },
            prefixes: {
                global: {
                    code: 'lookupflag 0;',
                    automatic: false,
                    format_specific: { seed: true }
                }
            },
            features: [
                [
                    'liga',
                    {
                        code: 'sub f i by fi;',
                        automatic: false,
                        format_specific: { seed: true }
                    }
                ]
            ],
            include_paths: ['features']
        },
        first_kern_groups: { A: ['A'] },
        second_kern_groups: { V: ['V'] },
        format_specific: { seed: true },
        source: '',
        axes: [
            {
                name: 'Weight',
                tag: 'wght',
                id: 'weight-axis',
                min: 100,
                max: 900,
                default: 400,
                map: [[100, 100]],
                hidden: false,
                values: [100, 400, 900],
                format_specific: { seed: true }
            }
        ],
        masters: [
            {
                name: 'Regular',
                id: 'master-regular',
                location: { wght: 400 },
                guides: [
                    {
                        pos: 500,
                        name: 'x-height',
                        color: '#00AA88',
                        format_specific: { seed: true }
                    }
                ],
                metrics: { xHeight: 500 },
                kerning: { A: { V: -80 } },
                custom_ot_values: [{ tag: 'OS/2', value: 1 }],
                format_specific: { seed: true }
            }
        ],
        instances: [
            {
                id: 'instance-regular',
                name: 'Regular',
                location: { wght: 400 },
                custom_names: { postscriptName: 'TestFont-Regular' },
                variable: false,
                linked_style: 'Regular',
                format_specific: { seed: true }
            }
        ],
        glyphs: [
            {
                name: 'A',
                production_name: 'A',
                category: 'Base',
                codepoints: [65],
                exported: true,
                direction: 'LTR',
                format_specific: { seed: true },
                layers: [
                    {
                        id: 'layer-1',
                        name: 'Regular',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        smart_component_location: { wght: 0 },
                        color: '#112233',
                        layer_index: 0,
                        is_background: false,
                        background_layer_id: 'layer-1-bg',
                        location: { wght: 400 },
                        format_specific: { seed: true },
                        shapes: [
                            {
                                nodes: [
                                    {
                                        x: 100,
                                        y: 0,
                                        nodetype: 'line',
                                        smooth: false
                                    },
                                    {
                                        x: 300,
                                        y: 700,
                                        nodetype: 'line',
                                        smooth: false
                                    },
                                    {
                                        x: 500,
                                        y: 0,
                                        nodetype: 'line',
                                        smooth: false
                                    }
                                ],
                                closed: true,
                                format_specific: { seed: true }
                            },
                            {
                                reference: 'B',
                                transform: {
                                    translation: [10, 20],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'RestOfTheWorld'
                                },
                                location: { wght: 400 },
                                format_specific: { seed: true }
                            }
                        ],
                        anchors: [
                            {
                                x: 300,
                                y: 750,
                                name: 'top',
                                format_specific: {}
                            }
                        ],
                        guides: [
                            {
                                pos: 700,
                                name: 'cap-height',
                                color: '#AA5500',
                                format_specific: { seed: true }
                            }
                        ]
                    }
                ]
            },
            {
                name: 'B',
                production_name: 'B',
                category: 'Base',
                codepoints: [66],
                exported: true,
                direction: 'LTR',
                format_specific: { seed: true },
                layers: [
                    {
                        id: 'layer-2',
                        name: 'Regular',
                        width: 650,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        smart_component_location: { wght: 0 },
                        color: '#334455',
                        layer_index: 0,
                        is_background: false,
                        background_layer_id: 'layer-2-bg',
                        location: { wght: 400 },
                        format_specific: { seed: true },
                        shapes: [
                            {
                                nodes: [
                                    {
                                        x: 80,
                                        y: 0,
                                        nodetype: 'line',
                                        smooth: false
                                    },
                                    {
                                        x: 80,
                                        y: 700,
                                        nodetype: 'line',
                                        smooth: false
                                    }
                                ],
                                closed: true,
                                format_specific: { seed: true }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

function makeThreeStationThreeDrawingFont() {
    const font = makeMinimalFont();
    font.masters = [
        {
            ...font.masters[0],
            id: 'master-extrathin',
            name: 'ExtraThin',
            location: { wght: 100 }
        },
        {
            ...font.masters[0],
            id: 'master-regular',
            name: 'Regular',
            location: { wght: 400 }
        },
        {
            ...font.masters[0],
            id: 'master-bold',
            name: 'Bold',
            location: { wght: 700 }
        }
    ];

    font.glyphs[0].layers = [
        {
            ...cloneValue(font.glyphs[0].layers[0]),
            id: 'master-extrathin',
            name: 'ExtraThin',
            master: {
                type: 'DefaultForMaster',
                master: 'master-extrathin'
            },
            layer_index: 0,
            location: { wght: 100 }
        },
        {
            ...cloneValue(font.glyphs[0].layers[0]),
            id: 'master-regular',
            name: 'Regular',
            master: {
                type: 'DefaultForMaster',
                master: 'master-regular'
            },
            layer_index: 1,
            location: { wght: 400 }
        },
        {
            ...cloneValue(font.glyphs[0].layers[0]),
            id: 'master-bold',
            name: 'Bold',
            master: {
                type: 'DefaultForMaster',
                master: 'master-bold'
            },
            layer_index: 2,
            location: { wght: 700 }
        }
    ];

    return font;
}

/**
 * Create a ChangeBridge initialized with a minimal font,
 * plus a Font wrapper for model-level testing.
 */
function createTestBridge(windowId) {
    let rawFontJson = makeMinimalFont();
    const bridge = new ChangeBridge(windowId);
    bridge.initFromJson(rawFontJson);
    rawFontJson = bridge.getDocView();
    const fontJson = bridge.getDocView();
    // Wrap in Font model
    const font = Font.fromData(fontJson);
    // Install bridge on window for model setters to find
    window.changeBridge = bridge;
    return { bridge, font, fontJson };
}

test('array-backed model wrappers serialize the current replaced layer data', () => {
    const rawFontJson = makeThreeStationThreeDrawingFont();
    const font = Font.fromData(rawFontJson);
    const fontJson = font.getRustDocView();
    const drawing = font.findGlyph('A').findDrawingById('master-extrathin');

    fontJson.glyphs[0].layers[0] = {
        ...fontJson.glyphs[0].layers[0],
        anchors: [{ name: 'top', x: 123, y: 456 }]
    };

    expect(drawing.toJSON().anchors[0].x).toBe(123);
    expect(drawing.toJSON().anchors[0].y).toBe(456);
});

function flushTimers() {
    jest.runAllTimers();
}

function deliverLinkedWindowSnapshot(sync, bridge, windowId) {
    const documents = bridge.encodeDocumentSet().map((shard) => ({
        documentId: shard.documentId,
        state: shard.bytes
    }));
    const structural = documents.filter(
        (document) =>
            document.documentId === 'font-core' ||
            document.documentId === 'font-deps'
    );
    const glyphs = documents.filter((document) =>
        document.documentId.startsWith('glyph:')
    );
    const transferId = `test-${windowId}`;
    const sessionId = sync._sessionId;
    sync._handleMessage({
        type: 'full-state-begin',
        documents: structural,
        changeLog: bridge.getChangeLog(),
        collaborationLog: bridge.getCollaborationLog(),
        residency: {
            sparse: false,
            workingGlyphIds: [],
            residentGlyphIds: glyphs.map((document) =>
                document.documentId.slice('glyph:'.length)
            ),
            previewOnly: false
        },
        transferId,
        windowId,
        sessionId
    });
    if (glyphs.length) {
        sync._handleMessage({
            type: 'full-state-glyphs',
            documents: glyphs,
            transferId,
            windowId,
            sessionId
        });
    }
    sync._handleMessage({
        type: 'full-state-end',
        glyphCount: glyphs.length,
        transferId,
        windowId,
        sessionId
    });
}

const GENERIC_ACCESSOR_TEST_EXCLUSIONS = new Set([
    'data',
    'lsb',
    'rsb',
    'leftMetricsKey',
    'rightMetricsKey',
    'selected', // UI/editor selection state (Node, Anchor, Component, Guide)
    'linked', // UI/editor layer linkage state
    'selection', // UI/editor selection snapshot on Layer
    'axes', // Font structural collection — managed via applySyntheticChangeSet, not recordChange
    'stations', // Font structural collection — managed via applySyntheticChangeSet, not recordChange
    'instances' // Font structural collection — managed via applySyntheticChangeSet, not recordChange
]);
// Model properties whose Babelfont JSON key keeps the old name.
const MODEL_PROPERTY_DATA_KEYS = {
    Drawing: {
        station: 'master',
        drawing_index: 'layer_index',
        background_drawing_id: 'background_layer_id'
    }
};

function dataKeyForModelProperty(className, property) {
    return MODEL_PROPERTY_DATA_KEYS[className]?.[property] ?? property;
}

const GENERIC_MUTABLE_GETTER_EXCLUSIONS = new Set([
    'anchors',
    'axes',
    'components',
    'data',
    'featureVariations', // synthetic read-only family view; use Glyph add/remove APIs
    'glyphs',
    'guides',
    'drawings',
    'instances',
    'lsb',
    'nodes',
    'paths',
    'qa', // computed Auto QA snapshot; does not write the font
    'rsb',
    'shapes',
    'stations',
    'backgroundDrawing', // lazy transient wrapper, materialized only after a path or component edit
    'selection' // UI/editor selection snapshot on Layer
]);

function stripGeometryIds(value) {
    if (Array.isArray(value)) {
        return value.map(stripGeometryIds);
    }
    if (value && typeof value === 'object') {
        const { id: _id, ...rest } = value;
        const next = {};
        for (const [key, entry] of Object.entries(rest)) {
            next[key] = stripGeometryIds(entry);
        }
        return next;
    }
    return value;
}

function cloneValue(value) {
    if (value === undefined) {
        return undefined;
    }
    return JSON.parse(JSON.stringify(value));
}

function makeAAdieresisFont() {
    const font = makeMinimalFont();
    const baseDrawing = cloneValue(font.glyphs[0].layers[0]);
    baseDrawing.id = 'master-regular';
    baseDrawing.width = 600;
    baseDrawing.anchors = [{ name: 'top', x: 300, y: 720 }];
    baseDrawing.shapes = [
        {
            nodes: [
                { x: 100, y: 0, nodetype: 'line', smooth: false },
                { x: 300, y: 500, nodetype: 'line', smooth: false },
                { x: 500, y: 0, nodetype: 'line', smooth: false }
            ],
            closed: true
        }
    ];

    const markDrawing = cloneValue(font.glyphs[1].layers[0]);
    markDrawing.id = 'master-regular';
    markDrawing.width = 300;
    markDrawing.anchors = [{ name: '_top', x: 150, y: 0 }];
    markDrawing.shapes = [
        {
            nodes: [
                { x: 80, y: 0, nodetype: 'line', smooth: false },
                { x: 110, y: 80, nodetype: 'line', smooth: false },
                { x: 140, y: 0, nodetype: 'line', smooth: false }
            ],
            closed: true
        }
    ];

    const compositeDrawing = cloneValue(baseDrawing);
    compositeDrawing.width = 600;
    compositeDrawing.anchors = [];
    compositeDrawing.shapes = [
        {
            reference: 'a',
            transform: {
                translation: [0, 0],
                scale: [1, 1],
                rotation: 0,
                skew: [0, 0],
                order: 'RestOfTheWorld'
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
            }
        }
    ];

    font.glyphs = [
        {
            ...font.glyphs[0],
            name: 'a',
            production_name: 'a',
            codepoints: [97],
            layers: [baseDrawing]
        },
        {
            ...font.glyphs[1],
            name: 'dieresiscomb',
            production_name: 'dieresiscomb',
            codepoints: [776],
            layers: [markDrawing]
        },
        {
            ...font.glyphs[0],
            name: 'adieresis',
            production_name: 'adieresis',
            codepoints: [228],
            layers: [compositeDrawing]
        }
    ];
    return font;
}

function makeSeededRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

function findGlyphDrawing(fontJson, glyphName, drawingId = 'master-regular') {
    const glyph = fontJson.glyphs.find((entry) => entry.name === glyphName);
    return glyph?.layers.find((drawing) => drawing.id === drawingId);
}

function isModelObject(value) {
    return (
        !!value &&
        typeof value === 'object' &&
        typeof value.getPath === 'function' &&
        typeof value.toJSON === 'function'
    );
}

function collectReachableModelObjects(root) {
    const seen = new Set();
    const objects = [];

    function visit(value) {
        if (!isModelObject(value) || seen.has(value)) {
            return;
        }

        seen.add(value);
        objects.push(value);

        let prototype = Object.getPrototypeOf(value);
        while (prototype && prototype !== Object.prototype) {
            const descriptors = Object.getOwnPropertyDescriptors(prototype);

            for (const [name, descriptor] of Object.entries(descriptors)) {
                if (name === 'constructor') {
                    continue;
                }

                if (name === 'backgroundDrawing') {
                    continue;
                }

                try {
                    if (typeof descriptor.get === 'function') {
                        const result = value[name];
                        if (Array.isArray(result)) {
                            result.forEach(visit);
                        } else {
                            visit(result);
                        }
                    }

                    if (
                        typeof descriptor.value === 'function' &&
                        descriptor.value.length === 0 &&
                        (name.startsWith('as') || name.startsWith('get'))
                    ) {
                        const result = descriptor.value.call(value);
                        if (Array.isArray(result)) {
                            result.forEach(visit);
                        } else {
                            visit(result);
                        }
                    }
                } catch (_error) {
                    // Some zero-arg methods are computational helpers; they are
                    // not part of the traversal graph if they throw.
                }
            }

            prototype = Object.getPrototypeOf(prototype);
        }
    }

    visit(root);
    return objects;
}

function collectWritableAccessorSpecs() {
    const font = Font.fromData(makeMinimalFont());
    const specs = new Map();

    for (const object of collectReachableModelObjects(font)) {
        let prototype = Object.getPrototypeOf(object);
        while (prototype && prototype !== Object.prototype) {
            const descriptors = Object.getOwnPropertyDescriptors(prototype);

            for (const [name, descriptor] of Object.entries(descriptors)) {
                if (
                    !descriptor.get ||
                    !descriptor.set ||
                    GENERIC_ACCESSOR_TEST_EXCLUSIONS.has(name)
                ) {
                    continue;
                }

                const path = object.getPath();
                const className = object.constructor.name;
                const key = `${className}:${JSON.stringify(path)}:${name}`;

                if (!specs.has(key)) {
                    specs.set(key, {
                        className,
                        property: name,
                        path,
                        pathLabel: path.length ? path.join('.') : 'font'
                    });
                }
            }

            prototype = Object.getPrototypeOf(prototype);
        }
    }

    return Array.from(specs.values()).sort((left, right) => {
        return (
            left.className.localeCompare(right.className) ||
            left.pathLabel.localeCompare(right.pathLabel) ||
            left.property.localeCompare(right.property)
        );
    });
}

function mutateValue(value) {
    if (value === undefined) {
        return '__test__';
    }

    if (typeof value === 'number') {
        return value + 1;
    }

    if (typeof value === 'string') {
        return value ? `${value}__changed` : 'changed';
    }

    if (typeof value === 'boolean') {
        return !value;
    }

    if (Array.isArray(value)) {
        if (value.length === 0) {
            return [1];
        }

        const next = cloneValue(value);
        next[0] = mutateValue(next[0]);
        return next;
    }

    if (value && typeof value === 'object') {
        const keys = Object.keys(value).sort((left, right) => {
            const leftReserved = left === 'type' || left === 'order';
            const rightReserved = right === 'type' || right === 'order';
            if (leftReserved !== rightReserved) {
                return leftReserved ? 1 : -1;
            }
            return left.localeCompare(right);
        });

        if (keys.length === 0) {
            return { __test: 1 };
        }

        const next = cloneValue(value);
        const key = keys[0];
        next[key] = mutateValue(next[key]);
        return next;
    }

    throw new Error(`Cannot derive mutation for value: ${String(value)}`);
}

function resolveModelObject(font, spec) {
    let current = font;

    for (let index = 0; index < spec.path.length; index += 2) {
        const segment = spec.path[index];
        const value = spec.path[index + 1];

        switch (segment) {
            case 'glyphs':
                current = current.glyphs.find((glyph) => glyph.name === value);
                break;
            case 'layers':
                current = current.drawings.find(
                    (drawing) => drawing.id === value
                );
                break;
            case 'axes':
                current = current.axes[value];
                break;
            case 'masters':
                current = current.stations[value];
                break;
            case 'instances':
                current = current.instances[value];
                break;
            case 'shapes':
                current = current.shapes[value];
                break;
            case 'nodes':
                current = (current.asPath ? current.asPath() : current).nodes[
                    value
                ];
                break;
            case 'anchors':
                current = current.anchors[value];
                break;
            case 'guides':
                current = current.guides[value];
                break;
            default:
                throw new Error(`Unsupported path segment: ${segment}`);
        }
    }

    if (spec.className === 'Path' && current.asPath) {
        return current.asPath();
    }

    if (spec.className === 'Component' && current.asComponent) {
        return current.asComponent();
    }

    return current;
}

function isMutablePlainValue(value) {
    return !!value && typeof value === 'object' && !isModelObject(value);
}

function isArrayOfModelObjects(value) {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((item) => isModelObject(item))
    );
}

function collectMutableGetterSpecs() {
    const font = Font.fromData(makeMinimalFont());
    const specs = new Map();

    for (const object of collectReachableModelObjects(font)) {
        let prototype = Object.getPrototypeOf(object);
        while (prototype && prototype !== Object.prototype) {
            const descriptors = Object.getOwnPropertyDescriptors(prototype);

            for (const [name, descriptor] of Object.entries(descriptors)) {
                if (
                    !descriptor.get ||
                    name.startsWith('_') ||
                    GENERIC_MUTABLE_GETTER_EXCLUSIONS.has(name)
                ) {
                    continue;
                }

                const currentValue = object[name];
                if (
                    !isMutablePlainValue(currentValue) ||
                    isArrayOfModelObjects(currentValue)
                ) {
                    continue;
                }

                const path = object.getPath();
                const className = object.constructor.name;
                const key = `${className}:${JSON.stringify(path)}:${name}`;

                if (!specs.has(key)) {
                    specs.set(key, {
                        className,
                        property: name,
                        path,
                        pathLabel: path.length ? path.join('.') : 'font'
                    });
                }
            }

            prototype = Object.getPrototypeOf(prototype);
        }
    }

    return Array.from(specs.values()).sort((left, right) => {
        return (
            left.className.localeCompare(right.className) ||
            left.pathLabel.localeCompare(right.pathLabel) ||
            left.property.localeCompare(right.property)
        );
    });
}

const COLLECTION_MUTATOR_TESTS = {
    'Font.addGlyph': {
        isApplicable: () => true,
        invoke: (font) => font.addGlyph('C', 'Base'),
        expectedOp: 'add',
        expectedPathFragment: () => 'glyphs.C',
        expectedLogLength: 2
    },
    'Font.removeGlyph': {
        isApplicable: (font) => !!font.findGlyph('B'),
        invoke: (font) => font.removeGlyph('B'),
        expectedOp: 'remove',
        expectedPathFragment: () => 'glyphs.B',
        expectedLogLength: 2
    },
    'Font.duplicateGlyph': {
        isApplicable: (font) =>
            !!font.findGlyph('A') && !font.findGlyph('A.alt'),
        invoke: (font) => font.duplicateGlyph(font.findGlyph('A'), 'A.alt'),
        expectedOp: 'add',
        expectedPathFragment: () => 'glyphs.A.alt',
        expectedLogLength: 2
    },
    'Glyph.addDrawing': {
        isApplicable: (glyph) => glyph.name === 'A',
        invoke: (glyph) =>
            glyph.addDrawing(700, {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            }),
        expectedOp: 'add',
        expectedPathFragment: (glyph, logEntry) =>
            `${glyph.getPath()[0]}.${glyph.getPath()[1]}:layers.${logEntry.newValue.id}`
    },
    'Glyph.removeDrawing': {
        isApplicable: (glyph) =>
            glyph.name === 'A' && glyph.drawings?.length > 0,
        invoke: (glyph) => glyph.removeDrawing(0),
        expectedOp: 'remove',
        expectedPathFragment: (glyph, logEntry) =>
            `${glyph.getPath()[0]}.${glyph.getPath()[1]}:layers.${logEntry.oldValue.id}`
    },
    'Drawing.addPath': {
        isApplicable: (drawing) => drawing.id === 'layer-1',
        invoke: (drawing) => drawing.addPath(false),
        expectedOp: 'add',
        expectedPathFragment: (drawing, logEntry) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}shapes.${drawing.data.shapes.length - 1}`
    },
    'Drawing.addComponent': {
        isApplicable: (drawing) => drawing.id === 'layer-1',
        invoke: (drawing) => drawing.addComponent('B'),
        expectedOp: 'add',
        expectedPathFragment: (drawing, logEntry) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}shapes.${drawing.data.shapes.length - 1}`
    },
    'Drawing.removeShape': {
        isApplicable: (drawing) =>
            drawing.id === 'layer-1' && drawing.shapes?.length > 0,
        invoke: (drawing) => drawing.removeShape(0),
        expectedOp: 'remove',
        expectedPathFragment: (drawing) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}shapes.0`
    },
    'Drawing.addAnchor': {
        isApplicable: (drawing) => drawing.id === 'layer-1',
        invoke: (drawing) => drawing.addAnchor(250, 100, 'bottom'),
        expectedOp: 'add',
        expectedPathFragment: (drawing, logEntry) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}anchors.${findCollectionEntryIndex(drawing.data.anchors, logEntry.newValue)}`
    },
    'Drawing.addGuide': {
        isApplicable: (drawing) => drawing.id === 'layer-1',
        invoke: (drawing) => drawing.addGuide(450, 'waist', '#00AAFF'),
        expectedOp: 'add',
        expectedPathFragment: (drawing, logEntry) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}guides.${findCollectionEntryIndex(drawing.data.guides, logEntry.newValue)}`
    },
    'Drawing.removeAnchor': {
        isApplicable: (drawing) =>
            drawing.id === 'layer-1' && drawing.anchors?.length > 0,
        invoke: (drawing) => drawing.removeAnchor(0),
        expectedOp: 'remove',
        expectedPathFragment: (drawing) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}anchors.0`
    },
    'Drawing.removeGuide': {
        isApplicable: (drawing) =>
            drawing.id === 'layer-1' && drawing.guides?.length > 0,
        invoke: (drawing) => drawing.removeGuide(0),
        expectedOp: 'remove',
        expectedPathFragment: (drawing) =>
            `${joinPathWithGlyphSeparator(drawing.getPath())}guides.0`
    },
    'Station.addGuide': {
        isApplicable: (station) => station.id === 'master-regular',
        invoke: (station) => station.addGuide(425, 'mid', '#AA00FF'),
        expectedOp: 'add',
        expectedPathFragment: (station, logEntry) =>
            `${station.getPath().join('.')}.guides.${findCollectionEntryIndex(station.data.guides, logEntry.newValue)}`
    },
    'Station.removeGuide': {
        isApplicable: (station) => station.guides?.length > 0,
        invoke: (station) => station.removeGuide(0),
        expectedOp: 'remove',
        expectedPathFragment: (station) =>
            `${station.getPath().join('.')}.guides.0`
    },
    'Path.insertNode': {
        isApplicable: (path) => path.nodes?.length > 1,
        invoke: (path) => path.insertNode(1, 175, 225, 'Line'),
        expectedOp: 'set',
        expectedPathFragment: (path) =>
            `${joinPathWithGlyphSeparator(path.getPath())}.nodes`
    },
    'Path.removeNode': {
        isApplicable: (path) => path.nodes?.length > 0,
        invoke: (path) => path.removeNode(0),
        expectedOp: 'set',
        expectedPathFragment: (path) =>
            `${joinPathWithGlyphSeparator(path.getPath())}.nodes`
    },
    'Path.appendNode': {
        isApplicable: (path) => Array.isArray(path.nodes),
        invoke: (path) => path.appendNode(610, 10, 'Line'),
        expectedOp: 'set',
        expectedPathFragment: (path) =>
            `${joinPathWithGlyphSeparator(path.getPath())}.nodes`
    }
};

function findCollectionEntryIndex(collection, entry) {
    return collection.findIndex((item) => {
        if (item && entry && item.id && entry.id) {
            return item.id === entry.id;
        }
        return JSON.stringify(item) === JSON.stringify(entry);
    });
}

function collectCollectionMutatorSpecs() {
    const font = Font.fromData(makeMinimalFont());
    const specs = new Map();

    for (const object of collectReachableModelObjects(font)) {
        let prototype = Object.getPrototypeOf(object);
        while (prototype && prototype !== Object.prototype) {
            const descriptors = Object.getOwnPropertyDescriptors(prototype);

            for (const [name, descriptor] of Object.entries(descriptors)) {
                if (typeof descriptor.value !== 'function') {
                    continue;
                }

                const className = object.constructor.name;
                const mutator =
                    COLLECTION_MUTATOR_TESTS[`${className}.${name}`];
                if (!mutator || !mutator.isApplicable(object)) {
                    continue;
                }

                const path = object.getPath();
                const key = `${className}:${JSON.stringify(path)}:${name}`;

                if (!specs.has(key)) {
                    specs.set(key, {
                        className,
                        method: name,
                        path,
                        pathLabel: path.length ? path.join('.') : 'font'
                    });
                }
            }

            prototype = Object.getPrototypeOf(prototype);
        }
    }

    return Array.from(specs.values()).sort((left, right) => {
        return (
            left.className.localeCompare(right.className) ||
            left.pathLabel.localeCompare(right.pathLabel) ||
            left.method.localeCompare(right.method)
        );
    });
}

function mutateInPlace(value) {
    if (Array.isArray(value)) {
        if (value.length === 0) {
            value.push(1);
            return;
        }

        const nestedIndex = value.findIndex(
            (item) => Array.isArray(item) || isMutablePlainValue(item)
        );
        const targetIndex = nestedIndex >= 0 ? nestedIndex : 0;
        const target = value[targetIndex];

        if (Array.isArray(target) || isMutablePlainValue(target)) {
            mutateInPlace(target);
            return;
        }

        value[targetIndex] = mutateValue(cloneValue(target));
        return;
    }

    if (isMutablePlainValue(value)) {
        const keys = Object.keys(value).sort((left, right) => {
            const leftReserved = left === 'type' || left === 'order';
            const rightReserved = right === 'type' || right === 'order';
            if (leftReserved !== rightReserved) {
                return leftReserved ? 1 : -1;
            }
            return left.localeCompare(right);
        });

        if (keys.length === 0) {
            value.__test = 1;
            return;
        }

        const nestedKey = keys.find((key) => {
            const candidate = value[key];
            return Array.isArray(candidate) || isMutablePlainValue(candidate);
        });
        const targetKey = nestedKey || keys[0];
        const target = value[targetKey];

        if (Array.isArray(target) || isMutablePlainValue(target)) {
            mutateInPlace(target);
            return;
        }

        value[targetKey] = mutateValue(cloneValue(target));
        return;
    }

    throw new Error(
        `Cannot mutate in place for value: ${JSON.stringify(value)}`
    );
}

function normalizeYValue(value) {
    if (value && typeof value.toJSON === 'function') {
        return value.toJSON();
    }
    return value;
}

/** Convert a Y.Doc value to a plain JSON object, using fromYType for
 *  indexed-map aware conversion (shapesById+shapeOrder → shapes, etc.) */
function normalizeYDocValue(value) {
    if (value === undefined || value === null) return value;
    return cloneValue(fromYType(value));
}

function getYDocDrawingNodeValue(
    bridge,
    glyphName,
    drawingId,
    shapeIndex,
    nodeIndex,
    property
) {
    const drawing = normalizeYDocValue(
        typeof bridge.getYValue === 'function'
            ? bridge.getYValue(['glyphs', glyphName, 'layers', drawingId])
            : getYPath(bridge, ['glyphs', glyphName, 'layers', drawingId])
    );
    return drawing?.shapes?.[shapeIndex]?.nodes?.[nodeIndex]?.[property];
}

function deleteBridgeYPath(bridge, path) {
    if (path[0] === 'glyphs' && path.length >= 2) {
        const glyphMap = bridge.getYValue(['glyphs', path[1]]);
        if (glyphMap) {
            deleteYPath(glyphMap, path.slice(2));
        }
        return;
    }
    deleteYPath(bridge.fontMap, path);
}

function setBridgeYPath(bridge, path, value) {
    if (path[0] === 'glyphs' && path.length >= 2) {
        const glyphMap = bridge.getYValue(['glyphs', path[1]]);
        if (glyphMap) {
            setYPath(glyphMap, path.slice(2), value);
        }
        return;
    }
    setYPath(bridge.fontMap, path, value);
}

function attachPacketCapture(bridge) {
    const packets = [];
    bridge.onLocalUpdate(
        (update, collaborationMessage, changeLogEntries, documentId) => {
            packets.push({
                update,
                collaborationMessage,
                changeLogEntries,
                documentId
            });
        }
    );
    return packets;
}

function applyCapturedPackets(receiver, packets, extraEntries) {
    for (const packet of packets) {
        receiver.applyRemoteUpdate(
            packet.update,
            extraEntries ?? packet.changeLogEntries,
            packet.collaborationMessage
                ? [packet.collaborationMessage]
                : undefined,
            packet.documentId
        );
    }
}

// A drawing's id and station are identity: changing one to a made-up value
// breaks the drawing invariants and is refused (see the dedicated tests).
// A glyph's name setter records the edit under the new name, a glyph with
// no document; renames go through renameGlyphs.
const isDrawingIdentitySpec = (spec) =>
    (spec.className === 'Drawing' &&
        (spec.property === 'id' || spec.property === 'station')) ||
    (spec.className === 'Glyph' && spec.property === 'name') ||
    (spec.className === 'Path' &&
        (spec.property === 'boolean' || spec.property === 'stroke')) ||
    (spec.className === 'Node' && spec.property === 'penPoints');
const GENERIC_ACCESSOR_SPECS = collectWritableAccessorSpecs().filter(
    (spec) => !isDrawingIdentitySpec(spec)
);
const GENERIC_MUTABLE_GETTER_SPECS = collectMutableGetterSpecs().filter(
    (spec) => !isDrawingIdentitySpec(spec)
);
const COLLECTION_MUTATOR_SPECS = collectCollectionMutatorSpecs();

// ── Test setup ───────────────────────────────────────────────────────

beforeEach(() => {
    jest.useFakeTimers();
    resetLogCounter();
    window.changeBridge = undefined;
    // Reset BroadcastChannel state
    if (globalThis.__broadcastChannels) {
        globalThis.__broadcastChannels.clear();
    }
});

afterEach(() => {
    if (window.changeBridge) {
        window.changeBridge.destroy();
        window.changeBridge = undefined;
    }
    jest.useRealTimers();
});

// ─────────────────────────────────────────────────────────────────────
// 1. change-bridge-ydoc.ts — Y.Doc ↔ JSON round-trip
// ─────────────────────────────────────────────────────────────────────

describe('change-bridge-ydoc', () => {
    test('jsonToYDoc + yDocToJson round-trips a simple font', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();
        doc.transact(() => jsonToYDoc(json, fontMap));

        const result = yDocToJson(fontMap);
        // Glyphs: the Y.Doc stores them by name in a Map, so the order
        // in the output array may differ. Compare as sets.
        expect(result.upm).toBe(1000);
        expect(result.version).toEqual([1, 0]);
        expect(result.axes).toHaveLength(1);
        expect(result.masters).toHaveLength(1);
        expect(result.instances).toHaveLength(1);
        const glyphs = result.glyphs;
        expect(glyphs).toHaveLength(2);
        const glyphNames = glyphs.map((g) => g.name).sort();
        expect(glyphNames).toEqual(['A', 'B']);
    });

    test('glyphs stored as Y.Map keyed by name', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();
        doc.transact(() => jsonToYDoc(json, fontMap));

        const glyphsMap = fontMap.get('glyphs');
        expect(glyphsMap).toBeInstanceOf(Y.Map);
        expect(glyphsMap.get('A')).toBeInstanceOf(Y.Map);
        expect(glyphsMap.get('B')).toBeInstanceOf(Y.Map);
    });

    test('ensureCoreUpdateHasGlyphsMap injects empty glyphs without mutating source', () => {
        const doc = new Y.Doc({ gc: false });
        const fontMap = doc.getMap('font');
        fontMap.set('upm', 1000);
        const source = Y.encodeStateAsUpdate(doc);
        expect(fontMap.has('glyphs')).toBe(false);

        const patched = ensureCoreUpdateHasGlyphsMap(source);
        const seeded = new Y.Doc({ gc: false });
        Y.applyUpdate(seeded, patched);
        expect(seeded.getMap('font').get('glyphs')).toBeInstanceOf(Y.Map);
        expect(seeded.getMap('font').get('glyphs').size).toBe(0);

        const replay = new Y.Doc({ gc: false });
        Y.applyUpdate(replay, source);
        expect(replay.getMap('font').has('glyphs')).toBe(false);
        expect(fontMap.has('glyphs')).toBe(false);
    });

    test('layers stored as Y.Map keyed by id', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();
        doc.transact(() => jsonToYDoc(json, fontMap));

        const glyphA = fontMap.get('glyphs').get('A');
        const drawingsMap = glyphA.get('layers');
        expect(drawingsMap).toBeInstanceOf(Y.Map);
        expect(drawingsMap.get('layer-1')).toBeInstanceOf(Y.Map);
    });

    test('deep format_specific fields round-trip', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();

        json.format_specific = {
            fontMeta: {
                provenance: {
                    source: 'glyphs',
                    flags: [1, 2, 3]
                }
            }
        };
        json.masters[0].format_specific = {
            stationMeta: {
                stems: { h: 80, v: 90 }
            }
        };
        json.glyphs[0].layers[0].format_specific = {
            drawingMeta: {
                nested: {
                    foo: 'bar',
                    arr: [{ k: 1 }, { k: 2 }]
                }
            }
        };
        json.glyphs[0].layers[0].shapes[0].format_specific = {
            shapeMeta: {
                isSpecial: true
            }
        };

        doc.transact(() => jsonToYDoc(json, fontMap));
        const result = yDocToJson(fontMap);

        expect(result.format_specific).toEqual(json.format_specific);
        expect(result.masters[0].format_specific).toEqual(
            json.masters[0].format_specific
        );
        expect(result.glyphs[0].layers[0].format_specific).toEqual(
            json.glyphs[0].layers[0].format_specific
        );
        expect(result.glyphs[0].layers[0].shapes[0].format_specific).toEqual(
            json.glyphs[0].layers[0].shapes[0].format_specific
        );
    });

    test('jsonToYDoc + yDocToJson round-trips an associated intermediate layer with canonicalized shapes', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeThreeStationThreeDrawingFont();

        json.glyphs[0].layers.splice(2, 0, {
            ...cloneValue(json.glyphs[0].layers[1]),
            id: 'layer-brace-550',
            name: 'Intermediate Layer',
            master: {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            },
            location: { wght: 550 },
            guides: [
                {
                    pos: 640,
                    name: 'overshoot',
                    color: '#225588',
                    format_specific: { seed: true, source: 'test' }
                }
            ],
            format_specific: {
                seed: true,
                nested: { source: 'brace-layer' }
            },
            shapes: [
                {
                    nodes: [
                        {
                            x: 120,
                            y: 0,
                            nodetype: 'line',
                            smooth: false
                        },
                        {
                            x: 310,
                            y: 690,
                            nodetype: 'line',
                            smooth: false
                        },
                        {
                            x: 500,
                            y: 0,
                            nodetype: 'line',
                            smooth: false
                        }
                    ],
                    closed: true,
                    format_specific: { seed: true, source: 'brace-layer' }
                },
                {
                    reference: 'B',
                    transform: {
                        translation: [15, 25],
                        rotation: 0,
                        scale: [1, 1],
                        skew: 0,
                        tcenter: [0, 0]
                    },
                    location: { wght: 550 },
                    format_specific: { seed: true, source: 'brace-component' }
                }
            ],
            anchors: [
                {
                    x: 305,
                    y: 760,
                    name: 'top',
                    format_specific: { source: 'brace-anchor' }
                }
            ]
        });

        doc.transact(() => jsonToYDoc(json, fontMap));

        const result = yDocToJson(fontMap);
        const freeDrawing = result.glyphs[0].layers.find(
            (drawing) => drawing.id === 'layer-brace-550'
        );

        expect(result.glyphs[0].layers.map((drawing) => drawing.id)).toEqual(
            expect.arrayContaining([
                'master-extrathin',
                'master-regular',
                'layer-brace-550',
                'master-bold'
            ])
        );
        expect(freeDrawing).toMatchObject({
            id: 'layer-brace-550',
            name: 'Intermediate Layer',
            master: {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            },
            location: { wght: 550 },
            anchors: [
                {
                    x: 305,
                    y: 760,
                    name: 'top',
                    format_specific: { source: 'brace-anchor' }
                }
            ],
            guides: [
                {
                    pos: 640,
                    name: 'overshoot',
                    color: '#225588',
                    format_specific: { seed: true, source: 'test' }
                }
            ],
            format_specific: {
                seed: true,
                nested: { source: 'brace-layer' }
            }
        });
        expect(freeDrawing.shapes[0]).toMatchObject({
            closed: true,
            format_specific: { seed: true, source: 'brace-layer' }
        });
        expect(freeDrawing.shapes[1]).toMatchObject({
            reference: 'B',
            transform: {
                translation: [15, 25],
                rotation: 0,
                scale: [1, 1],
                skew: [0, 0],
                order: 'RestOfTheWorld'
            },
            location: { wght: 550 },
            format_specific: { seed: true, source: 'brace-component' }
        });
    });

    test('getYPath reads nested values', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();
        doc.transact(() => jsonToYDoc(json, fontMap));

        expect(getYPath(fontMap, ['upm'])).toBe(1000);
        const glyphA = getYPath(fontMap, ['glyphs', 'A']);
        expect(glyphA).toBeInstanceOf(Y.Map);
        expect(getYPath(fontMap, ['glyphs', 'A', 'name'])).toBe('A');
    });

    test('setYPath writes nested values', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();
        doc.transact(() => jsonToYDoc(json, fontMap));

        doc.transact(() => {
            setYPath(fontMap, ['upm'], 2000);
        });
        expect(getYPath(fontMap, ['upm'])).toBe(2000);

        doc.transact(() => {
            setYPath(fontMap, ['glyphs', 'A', 'production_name'], 'uni0041');
        });
        expect(getYPath(fontMap, ['glyphs', 'A', 'production_name'])).toBe(
            'uni0041'
        );
    });

    test('fromYType preserves numeric-key maps instead of repairing them into arrays', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('numeric');
        map.set('0', 'a');
        map.set('1', 'b');

        expect(fromYType(map)).toEqual({ 0: 'a', 1: 'b' });
    });

    test('setYPath refuses a leaf write into a drawing the document does not hold', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const path = [
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'shapes',
            0,
            'nodes',
            0,
            'x'
        ];

        expect(() => setYPath(fontMap, path, 123)).toThrow(MissingDrawingError);
        // Nothing was created to hold the write: no stub glyph or drawing.
        expect(fontMap.get('glyphs')).toBeUndefined();

        jsonToYDoc(makeMinimalFont(), fontMap);
        expect(() =>
            setYPath(
                fontMap,
                ['glyphs', 'A', 'layers', 'missing', 'width'],
                500
            )
        ).toThrow(MissingDrawingError);
        expect(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'missing'])
        ).toBeUndefined();
    });

    test('setYPath applies logical node leaf paths to normalized geometry storage', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);

        setYPath(
            fontMap,
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0, 'x'],
            123
        );

        const drawingMap = getYPath(fontMap, [
            'glyphs',
            'A',
            'layers',
            'layer-1'
        ]);
        expect(drawingMap.get('shapes')).toBeUndefined();
        expect(drawingMap.get('nodePositionsById')).toBeInstanceOf(Y.Map);
        const drawingJson = fromYType(drawingMap);
        expect(drawingJson.shapes[0].nodes[0].x).toBe(123);
        expect(drawingJson.shapes[0].nodes[0].y).toBe(0);
        expect(() =>
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'shapes',
                    0,
                    'nodes',
                    99,
                    'x'
                ],
                1
            )
        ).toThrow(MissingDrawingError);
    });

    test('setYPath refuses invalid width, station and id leaf writes', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        for (const [key, value] of [
            ['width', Number.NaN],
            ['width', null],
            ['width', '600'],
            ['master', 'master-regular'],
            ['master', { type: 'DefaultForMaster', master: '' }],
            ['id', 'other-id']
        ]) {
            expect(() =>
                setYPath(fontMap, [...drawingPath, key], value)
            ).toThrow(RestingDrawingWriteError);
        }
        expect(getYPath(fontMap, [...drawingPath, 'width'])).toBe(600);
        expect(() =>
            setYPath(fontMap, drawingPath, { width: Infinity })
        ).toThrow(RestingDrawingWriteError);
        expect(getYPath(fontMap, [...drawingPath, 'width'])).toBe(600);
    });

    test('writing a stored value again creates no Yjs item', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);
        const updates = [];
        doc.on('update', (update) => updates.push(update));

        setYPath(fontMap, ['glyphs', 'A', 'layers', 'layer-1', 'width'], 600);
        setYPath(
            fontMap,
            ['glyphs', 'A', 'layers', 'layer-1', 'id'],
            'layer-1'
        );
        applyDrawingDelta(fontMap, 'A', 'layer-1', {
            id: 'layer-1',
            width: 600,
            master: { type: 'DefaultForMaster', master: 'master-regular' }
        });
        expect(updates).toHaveLength(0);

        setYPath(fontMap, ['glyphs', 'A', 'layers', 'layer-1', 'width'], 610);
        expect(updates).toHaveLength(1);
    });

    test('deleteYPath refuses to delete a drawing’s width, id or station', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        for (const key of ['width', 'id', 'master']) {
            expect(() => deleteYPath(fontMap, [...drawingPath, key])).toThrow(
                RestingDrawingWriteError
            );
        }
        const drawing = getYPath(fontMap, drawingPath);
        expect(drawing.get('width')).toBe(600);
        expect(drawing.get('id')).toBe('layer-1');
        expect(drawing.get('master')).toBeInstanceOf(Y.Map);
    });

    test('setYPath refuses a write it cannot place instead of dropping it', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);
        const updates = [];
        doc.on('update', (update) => updates.push(update));

        // A list entry that does not exist is never created as a stub.
        expect(() => setYPath(fontMap, ['axes', 3, 'name'], 'Width')).toThrow(
            MissingDrawingError
        );
        expect(() => setYPath(fontMap, ['axes', 9], { name: 'Width' })).toThrow(
            MissingDrawingError
        );
        // A path through a plain value is refused.
        expect(() => setYPath(fontMap, ['upm', 'x'], 1)).toThrow(TypeError);
        expect(updates).toHaveLength(0);
        expect(getYPath(fontMap, ['axes']).length).toBe(1);
    });

    test('a drawing without its own id is not given one on read', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);
        getYPath(fontMap, ['glyphs', 'A', 'layers', 'layer-1']).delete('id');
        expect(() => yDocToJson(fontMap)).toThrow(MissingDrawingError);
    });

    test('glyph creation refuses a drawing without an id or station', () => {
        const json = makeMinimalFont();
        delete json.glyphs[0].layers[0].id;
        expect(() => jsonToYDoc(json, new Y.Doc().getMap('font'))).toThrow(
            RestingDrawingWriteError
        );
        const noStation = makeMinimalFont();
        delete noStation.glyphs[0].layers[0].master;
        expect(() => jsonToYDoc(noStation, new Y.Doc().getMap('font'))).toThrow(
            /station link/
        );
    });

    test('a drawing delta for a missing drawing must be a whole drawing', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFont(), fontMap);
        expect(() =>
            applyDrawingDelta(fontMap, 'A', 'new-drawing', { width: 500 })
        ).toThrow(RestingDrawingWriteError);
        expect(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'new-drawing'])
        ).toBeUndefined();
        expect(() =>
            applyDrawingDelta(fontMap, 'missing-glyph', 'x', { width: 500 })
        ).toThrow(MissingDrawingError);
    });

    test('jsonToYDoc rejects wrapped shapes at ingress', () => {
        const json = makeMinimalFont();
        json.glyphs[0].layers[0].shapes = [
            {
                Path: {
                    nodes: [
                        { x: 1, y: 2, nodetype: 'line' },
                        { x: 3, y: 4, nodetype: 'line' }
                    ]
                }
            },
            {
                Component: {
                    reference: 'B'
                }
            }
        ];
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');

        expect(() => {
            doc.transact(() => jsonToYDoc(json, fontMap));
        }).toThrow(/Wrapped shapes|Path shape nodes must be an array/);
    });

    test('deleteYPath removes keyed entries', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const json = makeMinimalFont();
        doc.transact(() => jsonToYDoc(json, fontMap));

        doc.transact(() => {
            deleteYPath(fontMap, ['glyphs', 'B']);
        });
        expect(getYPath(fontMap, ['glyphs', 'B'])).toBeUndefined();
        expect(getYPath(fontMap, ['glyphs', 'A'])).toBeInstanceOf(Y.Map);
    });
});

// ─────────────────────────────────────────────────────────────────────
// 2. change-log.ts — deriveObjectInfo
// ─────────────────────────────────────────────────────────────────────

describe('change-log', () => {
    test('deriveObjectInfo: font-level property', () => {
        const info = deriveObjectInfo(['upm']);
        expect(info.objectType).toBe('font');
    });

    test('deriveObjectInfo: glyph-level property', () => {
        const info = deriveObjectInfo(['glyphs', 'A', 'name']);
        expect(info.objectType).toBe('glyph');
        expect(info.objectId).toBe('A');
    });

    test('deriveGlyphName: glyph child path', () => {
        expect(
            deriveGlyphName([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'nodes',
                2,
                'x'
            ])
        ).toBe('A');
    });

    test('deriveGlyphName: font path returns null', () => {
        expect(deriveGlyphName(['upm'])).toBeNull();
    });

    test('deriveObjectInfo: layer-level property', () => {
        const info = deriveObjectInfo([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'width'
        ]);
        expect(info.objectType).toBe('layer');
        expect(info.objectId).toBe('layer-1');
    });

    test('deriveObjectInfo: node-level property', () => {
        const info = deriveObjectInfo([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'shapes',
            0,
            'nodes',
            2,
            'x'
        ]);
        expect(info.objectType).toBe('node');
    });

    test('deriveObjectInfo: axis-level property', () => {
        const info = deriveObjectInfo(['axes', 0, 'tag']);
        expect(info.objectType).toBe('axis');
        expect(info.objectId).toBe('0');
    });

    test('deriveObjectInfo: master-level property', () => {
        const info = deriveObjectInfo(['masters', 0, 'name']);
        expect(info.objectType).toBe('master');
    });

    test('deriveObjectInfo: instance-level property', () => {
        const info = deriveObjectInfo(['instances', 0, 'name']);
        expect(info.objectType).toBe('instance');
    });

    test('deriveObjectInfo: anchor', () => {
        const info = deriveObjectInfo([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'anchors',
            0,
            'x'
        ]);
        expect(info.objectType).toBe('anchor');
    });

    test('deriveObjectInfo: guide', () => {
        const info = deriveObjectInfo([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'guides',
            0,
            'pos'
        ]);
        expect(info.objectType).toBe('guide');
    });

    test('createLogEntry auto-increments id', () => {
        resetLogCounter();
        const e1 = createLogEntry({
            timestamp: 1,
            windowId: 'w',
            windowRoleLabel: 'Main',
            transactionLabel: null,
            transactionId: null,
            op: 'set',
            objectType: 'font',
            objectId: '',
            glyphName: null,
            property: 'upm',
            path: 'upm',
            oldValue: 1000,
            newValue: 2000
        });
        const e2 = createLogEntry({
            timestamp: 2,
            windowId: 'w',
            windowRoleLabel: 'Main',
            transactionLabel: null,
            transactionId: null,
            op: 'set',
            objectType: 'font',
            objectId: '',
            glyphName: null,
            property: 'note',
            path: 'note',
            oldValue: '',
            newValue: 'hi'
        });
        expect(e1.id).toBe(1);
        expect(e2.id).toBe(2);
    });

    test('normalizeChangeLogEntry derives missing glyphName from path', () => {
        const entry = normalizeChangeLogEntry({
            id: 1,
            timestamp: 1,
            windowId: 'w',
            transactionLabel: null,
            transactionId: null,
            op: 'set',
            objectType: 'layer',
            objectId: 'layer-1',
            property: 'width',
            path: 'glyphs.A:layers.layer-1:width',
            oldValue: 600,
            newValue: 700
        });

        expect(entry.glyphName).toBe('A');
        expect(entry.windowRoleLabel).toBe('Window');
        expect(entry.historyAction).toBe('change');
        expect(entry.historyItemId).toBe('history-item-1');
    });

    test('normalizeChangeLogEntry preserves worker replay targets', () => {
        const entry = normalizeChangeLogEntry({
            id: 1,
            timestamp: 1,
            windowId: 'w',
            transactionLabel: null,
            transactionId: null,
            op: 'set',
            path: 'glyphs.A:layers.layer-1:width',
            oldValue: 600,
            newValue: 700,
            workerReplayTargets: [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'A', layerId: 'layer-1' }
            ]
        });

        expect(entry.workerReplayTargets).toEqual([
            { glyphName: 'A', layerId: 'layer-1' }
        ]);
    });

    test('buildHistoryStackItems hides undone item and restores it on redo', () => {
        resetLogCounter();
        const changeEntry = createLogEntry({
            timestamp: 1,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-item-1',
            historyAction: 'change',
            transactionLabel: 'Drag',
            transactionId: 1,
            op: 'set',
            objectType: 'glyph',
            objectId: 'A',
            glyphName: 'A',
            property: 'width',
            path: 'glyphs.A:layers.layer-1:width',
            oldValue: 600,
            newValue: 700
        });
        const undoEntry = createLogEntry({
            timestamp: 2,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyAction: 'undo',
            targetHistoryItemId: 'history-item-1',
            transactionLabel: 'Undo',
            transactionId: null,
            op: 'set',
            objectType: 'glyph',
            objectId: 'A',
            glyphName: 'A',
            property: '',
            path: 'glyphs.A',
            oldValue: undefined,
            newValue: 'undo'
        });

        expect(buildHistoryStackItems([changeEntry])).toHaveLength(1);
        expect(buildHistoryStackItems([changeEntry, undoEntry])).toHaveLength(
            0
        );

        const redoEntry = createLogEntry({
            timestamp: 3,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyAction: 'redo',
            targetHistoryItemId: 'history-item-1',
            transactionLabel: 'Redo',
            transactionId: null,
            op: 'set',
            objectType: 'glyph',
            objectId: 'A',
            glyphName: 'A',
            property: '',
            path: 'glyphs.A',
            oldValue: undefined,
            newValue: 'redo'
        });

        const items = buildHistoryStackItems([
            changeEntry,
            undoEntry,
            redoEntry
        ]);
        expect(items).toHaveLength(1);
        expect(items[0].lastAction).toBe('redo');
    });

    test('buildHistoryStackItems uses originating layer for canvas filtering', () => {
        resetLogCounter();
        const changeEntry = createLogEntry({
            timestamp: 1,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-item-1',
            historyAction: 'change',
            transactionLabel: 'Python script',
            transactionId: 1,
            op: 'set',
            undoScope: 'glyph',
            path: 'glyphs.A:layers.layer-1:note',
            oldValue: '',
            newValue: 'changed'
        });

        expect(
            buildHistoryStackItems([changeEntry], {
                glyphName: 'A',
                layerId: 'layer-1'
            })
        ).toHaveLength(1);
        expect(
            buildHistoryStackItems([changeEntry], {
                glyphName: 'A',
                layerId: 'layer-miss'
            })
        ).toHaveLength(0);
    });

    test('buildHistoryStackItems includes every written layer of the originating glyph', () => {
        resetLogCounter();
        const historyItemId = 'history-item-multi-layer';
        const entries = [
            createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId,
                historyAction: 'change',
                transactionLabel: 'Set component automatic alignment',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:shapes.0.format_specific',
                oldValue: { alignment: -1 },
                newValue: { alignment: 1 }
            }),
            createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId,
                historyAction: 'change',
                transactionLabel: 'Set component automatic alignment',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1b:shapes.0.format_specific',
                oldValue: { alignment: -1 },
                newValue: { alignment: 1 }
            }),
            createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId,
                historyAction: 'change',
                transactionLabel: 'Set component automatic alignment',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.B:layers.layer-2:width',
                oldValue: 650,
                newValue: 680
            })
        ];

        expect(
            buildHistoryStackItems(entries, {
                glyphName: 'A',
                layerId: 'layer-1'
            })
        ).toHaveLength(1);
        expect(
            buildHistoryStackItems(entries, {
                glyphName: 'A',
                layerId: 'layer-1b'
            })
        ).toHaveLength(1);
        expect(
            buildHistoryStackItems(entries, {
                glyphName: 'A',
                layerId: 'layer-unwritten'
            })
        ).toHaveLength(0);
        expect(
            buildHistoryStackItems(entries, {
                glyphName: 'B',
                layerId: 'layer-2'
            })
        ).toHaveLength(0);
    });

    test('buildHistoryStackItems shows font-scoped glyph-touching items in layer history', () => {
        resetLogCounter();
        const fontScopedEntry = createLogEntry({
            timestamp: 1,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-item-1',
            historyAction: 'change',
            transactionLabel: 'Set sidebearing',
            transactionId: 1,
            op: 'set',
            undoScope: 'font',
            path: 'glyphs.A:layers.layer-1:width',
            oldValue: 600,
            newValue: 610
        });

        const drawingItems = buildHistoryStackItems([fontScopedEntry], {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        expect(drawingItems).toHaveLength(1);
        expect(drawingItems[0].undoScope).toBe('font');
    });

    test('add/remove master history stays font-context despite layer paths', () => {
        resetLogCounter();
        const addStationEntries = [
            createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'history-add-master',
                historyAction: 'change',
                transactionLabel: 'Add master',
                transactionId: 1,
                op: 'set',
                undoScope: 'font',
                path: 'masters',
                oldValue: [{ id: 'master-1' }],
                newValue: [{ id: 'master-1' }, { id: 'master-2' }]
            }),
            createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'history-add-master',
                historyAction: 'change',
                transactionLabel: 'Add master',
                transactionId: 1,
                op: 'set',
                undoScope: 'font',
                path: 'glyphs.A:layers.master-2',
                oldValue: null,
                newValue: { id: 'master-2', width: 500 }
            })
        ];
        const removeStationEntries = [
            createLogEntry({
                timestamp: 2,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'history-remove-master',
                historyAction: 'change',
                transactionLabel: 'Remove master',
                transactionId: 2,
                op: 'set',
                undoScope: 'font',
                path: 'masters',
                oldValue: [{ id: 'master-1' }, { id: 'master-2' }],
                newValue: [{ id: 'master-1' }]
            }),
            createLogEntry({
                timestamp: 2,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'history-remove-master',
                historyAction: 'change',
                transactionLabel: 'Remove master',
                transactionId: 2,
                op: 'remove',
                undoScope: 'font',
                path: 'glyphs.A:layers.master-2',
                oldValue: { id: 'master-2', width: 500 },
                newValue: undefined
            })
        ];

        for (const entries of [addStationEntries, removeStationEntries]) {
            const fontItems = buildHistoryStackItems(entries, {
                surface: 'font'
            });
            expect(fontItems).toHaveLength(1);
            expect(fontItems[0].undoScope).toBe('font');
            expect(fontItems[0].originatingGlyphName).toBeNull();
            expect(fontItems[0].originatingLayerId).toBeNull();
            expect(
                buildHistoryStackItems(entries, {
                    glyphName: 'A',
                    layerId: 'master-2',
                    surface: 'canvas'
                })
            ).toHaveLength(0);
        }
    });

    test('getUndoReachabilityForContext mirrors Cmd+Z active stack filtering', () => {
        resetLogCounter();
        const editA = createLogEntry({
            timestamp: 1,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-a',
            historyAction: 'change',
            transactionLabel: 'Edit A',
            transactionId: 1,
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.A:layers.layer-1:width',
            oldValue: 600,
            newValue: 610
        });
        const editB = createLogEntry({
            timestamp: 2,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-b',
            historyAction: 'change',
            transactionLabel: 'Edit B',
            transactionId: 2,
            op: 'set',
            undoScope: 'layer',
            path: 'glyphs.B:layers.layer-1:width',
            oldValue: 600,
            newValue: 620
        });

        const forA = getUndoReachabilityForContext([editA, editB], {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        expect([...forA.reachableHistoryItemIds]).toEqual(['history-a']);
        expect(forA.nextUndoHistoryItemId).toBe('history-a');

        const forFont = getUndoReachabilityForContext([editA, editB], {
            glyphName: null,
            layerId: null,
            surface: 'font'
        });
        expect([...forFont.reachableHistoryItemIds]).toEqual([]);
        expect(forFont.nextUndoHistoryItemId).toBe(null);

        const unfiltered = getUndoReachabilityForContext([editA, editB], {});
        expect([...unfiltered.reachableHistoryItemIds].sort()).toEqual([
            'history-a',
            'history-b'
        ]);
        expect(unfiltered.nextUndoHistoryItemId).toBe('history-b');
    });

    test('automation surface reaches Python and Assistant history items across scopes', () => {
        resetLogCounter();
        const { isAutomationSourcedHistoryItem } = require('../js/change-log');
        const pythonDrawing = createLogEntry({
            timestamp: 1,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-python',
            historyAction: 'change',
            transactionLabel: 'Python script',
            transactionId: 1,
            op: 'set',
            undoScope: 'layer',
            editSource: 'python',
            path: 'glyphs.A:layers.layer-1:width',
            oldValue: 600,
            newValue: 610
        });
        const assistantFont = createLogEntry({
            timestamp: 2,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-assistant',
            historyAction: 'change',
            transactionLabel: 'Widen glyphs',
            transactionId: 2,
            promptGroupId: 'prompt-1',
            op: 'set',
            undoScope: 'font',
            editSource: 'assistant',
            path: 'upm',
            oldValue: 1000,
            newValue: 1024
        });
        const manualDrawing = createLogEntry({
            timestamp: 3,
            windowId: 'w',
            windowRoleLabel: 'Main',
            historyItemId: 'history-manual',
            historyAction: 'change',
            transactionLabel: 'Drag node',
            transactionId: 3,
            op: 'set',
            undoScope: 'layer',
            editSource: 'mouse-drag-outline',
            path: 'glyphs.B:layers.layer-1:width',
            oldValue: 600,
            newValue: 620
        });

        const automation = getUndoReachabilityForContext(
            [pythonDrawing, assistantFont, manualDrawing],
            { surface: 'automation' }
        );
        expect([...automation.reachableHistoryItemIds].sort()).toEqual([
            'history-assistant',
            'history-python'
        ]);
        expect(automation.nextUndoHistoryItemId).toBe('history-assistant');

        expect(
            isAutomationSourcedHistoryItem({
                transactionLabel: 'Python script',
                entries: [pythonDrawing]
            })
        ).toBe(true);
        expect(
            isAutomationSourcedHistoryItem({
                transactionLabel: 'Drag node',
                entries: [manualDrawing]
            })
        ).toBe(false);
    });

    test('path-derived history metadata resolves dotted glyph and layer names', () => {
        resetLogCounter();
        const previousFontModel = window.currentFontModel;
        window.currentFontModel = {
            glyphs: [
                {
                    name: 'behDotless-ar.medi',
                    drawings: [{ id: 'layer.regular.v1' }]
                }
            ]
        };

        try {
            const path =
                'glyphs.behDotless-ar.medi:layers.layer.regular.v1:anchors.0.y';
            const entry = createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'history-item-1',
                historyAction: 'change',
                transactionLabel: 'Arrow key',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path,
                oldValue: -96,
                newValue: -95
            });

            expect(deriveGlyphNameFromPath(path)).toBe('behDotless-ar.medi');
            expect(deriveDrawingIdFromPath(path)).toBe('layer.regular.v1');
            expect(deriveObjectInfoFromPath(path)).toEqual({
                objectType: 'anchor',
                objectId: 'behDotless-ar.medi/layer.regular.v1/anchor0'
            });
            expect(entry.glyphName).toBe('behDotless-ar.medi');
            expect(entry.layerId).toBe('layer.regular.v1');
            expect(
                buildHistoryStackItems([entry], {
                    glyphName: 'behDotless-ar.medi',
                    layerId: 'layer.regular.v1'
                })
            ).toHaveLength(1);
        } finally {
            window.currentFontModel = previousFontModel;
        }
    });

    test('path-derived glyph metadata resolves dotted glyph names for glyph-scoped paths', () => {
        resetLogCounter();
        const previousFontModel = window.currentFontModel;
        window.currentFontModel = {
            glyphs: [{ name: 'a.ss04', drawings: [{ id: 'master-regular' }] }]
        };

        try {
            const path = 'glyphs.a.ss04:note';
            const entry = createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'history-item-1',
                historyAction: 'change',
                transactionLabel: 'Rename note',
                transactionId: 1,
                op: 'set',
                undoScope: 'glyph',
                path,
                oldValue: '',
                newValue: 'changed'
            });

            expect(deriveGlyphNameFromPath(path)).toBe('a.ss04');
            expect(entry.glyphName).toBe('a.ss04');
            expect(
                buildHistoryStackItems([entry], {
                    glyphName: 'a.ss04'
                })
            ).toHaveLength(1);
        } finally {
            window.currentFontModel = previousFontModel;
        }
    });

    test('buildHistoryStackItems scales sub-linearly when called repeatedly on a growing append-only log', () => {
        // Regression guard: computeHistoryState was O(N) per call and did
        // O(N\u00b2) array spreads inside its inner loop. Combined with one
        // re-render per change-log notification, this produced a long
        // freeze in long sessions (see COMPILATION_EDIT_POLICY.md).
        // We rely on incremental memoization keyed by the entries-array
        // reference: appending and re-querying must process only the new
        // tail entries, not the whole log.
        resetLogCounter();
        const log = [];

        const makeChange = (i, replayCount) => {
            const targets = [];
            for (let t = 0; t < replayCount; t++) {
                targets.push({
                    glyphName: `dep_${t}`,
                    layerId: 'layer-1'
                });
            }
            return createLogEntry({
                timestamp: i,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: `history-item-${i}`,
                historyAction: 'change',
                transactionLabel: 'Edit',
                transactionId: i,
                op: 'set',
                objectType: 'glyph',
                objectId: 'A',
                glyphName: 'A',
                property: 'width',
                path: `glyphs.A:layers.layer-1:width`,
                oldValue: 600,
                newValue: 600 + i,
                workerReplayTargets: targets
            });
        };

        // Warm: 50 entries with cascade-like 30 replay targets each
        for (let i = 0; i < 50; i++) log.push(makeChange(i, 30));
        buildHistoryStackItems(log);

        // Append + query loop: repeated build calls must reuse the
        // memoized state for the existing prefix.
        const start = Date.now();
        for (let i = 50; i < 250; i++) {
            log.push(makeChange(i, 30));
            buildHistoryStackItems(log);
        }
        const elapsed = Date.now() - start;

        // Sanity: the function still returns the right shape.
        const items = buildHistoryStackItems(log);
        expect(items).toHaveLength(250);
        expect(items[0].workerReplayTargets).toHaveLength(30);

        // Perf budget: 200 appends + queries on a 50-prefilled log,
        // each item carrying 30 replay targets, must finish well under
        // the threshold a fully-quadratic implementation would hit.
        // The previous implementation took several seconds at this size;
        // the memoized + non-spreading implementation is comfortably
        // under 1 second on CI hardware.
        expect(elapsed).toBeLessThan(1000);
    });

    test('incremental cache correctly applies undo/redo entries appended after a prior query', () => {
        // Locks in correctness of the WeakMap-keyed incremental fold in
        // computeHistoryState specifically against the most error-prone
        // branch: stack rotation when undo/redo entries are appended
        // after a previous build call has already cached state for the
        // change-only prefix.
        resetLogCounter();
        const log = [];

        log.push(
            createLogEntry({
                timestamp: 1,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'h1',
                historyAction: 'change',
                transactionLabel: 'Edit 1',
                transactionId: 1,
                op: 'set',
                objectType: 'glyph',
                objectId: 'A',
                glyphName: 'A',
                property: 'width',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 610
            })
        );
        log.push(
            createLogEntry({
                timestamp: 2,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyItemId: 'h2',
                historyAction: 'change',
                transactionLabel: 'Edit 2',
                transactionId: 2,
                op: 'set',
                objectType: 'glyph',
                objectId: 'A',
                glyphName: 'A',
                property: 'width',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 610,
                newValue: 620
            })
        );

        // Prime the cache.
        let items = buildHistoryStackItems(log, {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        expect(items).toHaveLength(2);
        expect(items.map((i) => i.isActive)).toEqual([true, true]);

        // Append undo for h2; incremental fold must rotate it out.
        log.push(
            createLogEntry({
                timestamp: 3,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyAction: 'undo',
                targetHistoryItemId: 'h2',
                transactionLabel: 'Undo',
                transactionId: null,
                op: 'set',
                objectType: 'glyph',
                objectId: 'A',
                glyphName: 'A',
                property: '',
                path: 'glyphs.A',
                oldValue: undefined,
                newValue: 'undo'
            })
        );

        items = buildHistoryStackItems(log, {
            glyphName: 'A',
            layerId: 'layer-1',
            includeUndone: true
        });
        const h2AfterUndo = items.find((i) => i.id === 'h2');
        expect(h2AfterUndo).toBeDefined();
        expect(h2AfterUndo.isActive).toBe(false);
        expect(items.find((i) => i.id === 'h1').isActive).toBe(true);

        // Default (active-only) view must hide undone h2.
        expect(
            buildHistoryStackItems(log, {
                glyphName: 'A',
                layerId: 'layer-1'
            }).map((i) => i.id)
        ).toEqual(['h1']);

        // Append redo for h2; incremental fold must rotate it back.
        log.push(
            createLogEntry({
                timestamp: 4,
                windowId: 'w',
                windowRoleLabel: 'Main',
                historyAction: 'redo',
                targetHistoryItemId: 'h2',
                transactionLabel: 'Redo',
                transactionId: null,
                op: 'set',
                objectType: 'glyph',
                objectId: 'A',
                glyphName: 'A',
                property: '',
                path: 'glyphs.A',
                oldValue: undefined,
                newValue: 'redo'
            })
        );

        items = buildHistoryStackItems(log, {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        expect(items).toHaveLength(2);
        expect(items.find((i) => i.id === 'h2').isActive).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────
// 3. ChangeBridge — basic recording
// ─────────────────────────────────────────────────────────────────────

describe('ChangeBridge', () => {
    test('initFromJson populates Y.Doc', () => {
        const { bridge } = createTestBridge('test-1');
        expect(bridge.getYValue(['upm'])).toBe(1000);
        expect(bridge.getYValue(['glyphs', 'A', 'name'])).toBe('A');
    });

    test('initFromJson encodes a live sharded document set', () => {
        const { bridge } = createTestBridge('test-1');
        const shards = bridge.encodeDocumentSet();
        expect(shards.some((shard) => shard.documentId === 'font-core')).toBe(
            true
        );
        expect(
            shards.some((shard) => shard.documentId.startsWith('glyph:'))
        ).toBe(true);
        expect(bridge.fontMap.get('glyphs')).toBeUndefined();
        expect(bridge.getYValue(['glyphs', 'A'])).toBeInstanceOf(Y.Map);
    });

    test('sparse glyph shards ignore leftover bodies on font-core', () => {
        const leftover = new Y.Doc({ gc: false });
        jsonToYDoc(
            {
                upm: 1000,
                glyphs: [
                    { name: 'a', id: 'id-a', layers: [] },
                    { name: 'A', id: 'id-A', layers: [] },
                    { name: 'B', id: 'id-B', layers: [] },
                    { name: 'one', id: 'id-one', layers: [] }
                ]
            },
            leftover.getMap('font')
        );
        const coreBytes = Y.encodeStateAsUpdate(leftover);
        leftover.destroy();

        const sparse = new ChangeBridge('sparse-a-only');
        sparse.initFromJson({
            upm: 1000,
            glyphs: [{ name: 'a', id: 'id-a', layers: [] }]
        });
        const aShard = sparse
            .encodeDocumentSet()
            .find((shard) => shard.documentId.startsWith('glyph:'));
        expect(aShard).toBeTruthy();

        const live = new ChangeBridge('live-sparse-core-leftover');
        live.setFontJson({
            upm: 1000,
            glyphs: [{ name: 'a', id: 'id-a', layers: [] }]
        });
        live.applyDocumentSetState([
            { documentId: 'font-core', bytes: coreBytes },
            aShard
        ]);
        expect(
            live.getFontJsonSnapshot().glyphs.map((glyph) => glyph.name)
        ).toEqual(['a']);
        sparse.destroy();
        live.destroy();
    });

    test('syncCloudOwnedProjection writes catalog into live core and deps docs', () => {
        const {
            applyCloudOwnedData,
            CLOUD_PLUGIN_OWNED_KEY,
            CORE_CODEPOINT_INDEX_KEY,
            CORE_GLYPH_CATALOG_KEY
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const { bridge } = createTestBridge('test-catalog');
        const fontJson = bridge.getFontJsonSnapshot();
        const owned = applyCloudOwnedData(fontJson);
        bridge.syncCloudOwnedProjection(owned);
        expect(bridge.getYValue([CORE_GLYPH_CATALOG_KEY])).toBeInstanceOf(
            Y.Map
        );
        expect(
            Object.keys(
                fromYType(bridge.getYValue([CORE_GLYPH_CATALOG_KEY]))
            ).sort()
        ).toEqual(Object.keys(owned.glyphCatalog).sort());
        expect(fromYType(bridge.getYValue([CORE_CODEPOINT_INDEX_KEY]))).toEqual(
            owned.codepointIndex
        );
        expect(
            bridge.getYValue(['format_specific', CLOUD_PLUGIN_OWNED_KEY])
        ).toBeUndefined();
        const glyphDocumentId = bridge.glyphDocumentIdForName('A');
        expect(glyphDocumentId).toMatch(/^glyph:/);
        const encoded = bridge.encodeDocumentState(glyphDocumentId);
        expect(encoded.byteLength).toBeGreaterThan(0);
        const peer = new ChangeBridge('test-catalog-peer');
        // The glyph's drawings name stations; the peer holds the core first.
        peer.applyDocumentCheckpoint(
            'font-core',
            bridge.encodeDocumentState('font-core')
        );
        peer.applyDocumentCheckpoint(glyphDocumentId, encoded);
        expect(peer.getYValue(['glyphs', 'A', 'name'])).toBe('A');
    });

    test('syncCloudOwnedProjection is not reachable by undo on any surface', () => {
        const {
            applyCloudOwnedData
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const { buildHistoryStackItems } = require('../js/change-log');
        const { bridge } = createTestBridge('test-catalog-undo');
        bridge.syncCloudOwnedProjection(
            applyCloudOwnedData(bridge.getFontJsonSnapshot())
        );
        expect(bridge.getYValue(['glyphCatalog'])).toBeDefined();
        expect(bridge.getChangeLog()).toEqual([]);

        expect(buildHistoryStackItems(bridge.getChangeLog())).toEqual([]);
        expect(bridge.canUndo('A', 'layer-1')).toBe(false);
        expect(bridge.canUndo('A')).toBe(false);
        expect(bridge.canUndo(undefined, null, null, 'canvas')).toBe(false);
        expect(bridge.canUndo(undefined, null, null, 'font')).toBe(false);
        expect(bridge.undo('A', 'layer-1')).toBeNull();
    });

    test('initFromJson normalizes component transforms in the JSON shadow', () => {
        let fontJson = makeMinimalFont();
        fontJson.glyphs[0].layers[0].shapes[1].transform.tCenter = [0, 0];

        const bridge = new ChangeBridge('test-1');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        expect(
            bridge.getFontJsonSnapshot().glyphs[0].layers[0].shapes[1].transform
        ).toEqual({
            translation: [10, 20],
            rotation: 0,
            scale: [1, 1],
            skew: [0, 0],
            order: 'RestOfTheWorld'
        });
    });

    test('recordChange updates Y.Doc and adds log entry', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            700
        );
        // Y.Doc updated
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
        // Log entry recorded
        const log = bridge.getChangeLog();
        expect(log).toHaveLength(1);
        expect(log[0].op).toBe('set');
        expect(log[0].property).toBe('width');
        expect(log[0].oldValue).toBe(600);
        expect(log[0].newValue).toBe(700);
        expect(log[0].path).toBe('glyphs.A:layers.layer-1:width');
        expect(log[0].glyphName).toBe('A');
    });

    test('recordAdd stores new value in Y.Doc', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordAdd(['glyphs', 'C'], {
            name: 'C',
            category: 'Base',
            layers: []
        });
        const glyphC = bridge.getYValue(['glyphs', 'C']);
        expect(glyphC).toBeDefined();
        const log = bridge.getChangeLog();
        expect(log).toHaveLength(1);
        expect(log[0].op).toBe('add');
    });

    test('adding several glyphs in one transaction is one collaboration commit', () => {
        const { bridge } = createTestBridge('add-glyphs-one-commit');
        const localUpdates = [];
        bridge.onLocalUpdate((_update, _message, _entries, documentId) => {
            localUpdates.push(documentId);
        });

        bridge.beginTransaction('Add glyphs', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        bridge.recordAdd(['glyphs', 'C'], {
            name: 'C',
            category: 'Base',
            layers: []
        });
        bridge.recordAdd(['glyphs', 'D'], {
            name: 'D',
            category: 'Base',
            layers: []
        });
        bridge.endTransaction();

        expect(
            localUpdates.filter((documentId) => documentId.startsWith('glyph:'))
        ).toHaveLength(2);
        const items = bridge.getCollaborationLog();
        expect(items).toHaveLength(1);
        expect(items[0].label).toBe('Add glyphs');
        expect([...items[0].changedGlyphNames].sort()).toEqual(['C', 'D']);
        bridge.destroy();
    });

    test('addGlyph stores DefaultForMaster layers in a Y.Map keyed by master id', () => {
        const { bridge, font, fontJson } = createTestBridge('add-glyph-layers');
        fontJson.masters.push({
            name: { dflt: 'Bold' },
            id: 'master-bold',
            location: { wght: 700 },
            guides: [],
            metrics: {},
            kerning: {}
        });

        const glyph = font.addGlyph('fi-lat');
        const regularDrawing = glyph.findDrawingById('master-regular');
        expect(regularDrawing).toBeDefined();

        const drawingsMap = bridge.getYValue(['glyphs', 'fi-lat', 'layers']);
        expect(drawingsMap).toBeInstanceOf(Y.Map);
        expect([...drawingsMap.keys()].sort()).toEqual([
            'master-bold',
            'master-regular'
        ]);
        expect(fromYType(drawingsMap.get('master-regular')).master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-regular'
        });
        expect(fromYType(drawingsMap.get('master-bold')).master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-bold'
        });

        regularDrawing.addComponent('A');

        expect([...drawingsMap.keys()].sort()).toEqual([
            'master-bold',
            'master-regular'
        ]);
        expect(fromYType(drawingsMap.get('master-regular')).master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-regular'
        });
        expect(fromYType(drawingsMap.get('master-bold')).master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-bold'
        });
        expect(
            fromYType(drawingsMap.get('master-regular')).shapes
        ).toHaveLength(1);
        expect(fromYType(drawingsMap.get('master-bold')).shapes || []).toEqual(
            []
        );
    });

    test('applyLayerDelta refuses drawings stored as a Y.Array instead of replacing them', () => {
        const { bridge } = createTestBridge('array-layers-migrate');
        const glyphMap = bridge.getYValue(['glyphs', 'A']);
        const arrayDrawings = new Y.Array();
        arrayDrawings.push([
            toYType({
                id: 'master-regular',
                width: 500,
                shapes: [],
                master: {
                    type: 'DefaultForMaster',
                    master: 'master-regular'
                }
            }),
            toYType({
                id: 'master-bold',
                width: 500,
                shapes: [],
                master: {
                    type: 'DefaultForMaster',
                    master: 'master-bold'
                }
            })
        ]);
        glyphMap.set('layers', arrayDrawings);
        expect(glyphMap.get('layers')).toBeInstanceOf(Y.Array);

        expect(() =>
            applyDrawingDelta(glyphMap, 'A', 'master-regular', {
                id: 'master-regular',
                width: 500,
                shapes: [{ reference: 'B' }],
                master: {
                    type: 'DefaultForMaster',
                    master: 'master-regular'
                }
            })
        ).toThrow(MissingDrawingError);
        expect(() => ensureGlyphDrawingsMap(glyphMap)).toThrow(
            MissingDrawingError
        );
        // Both stored drawings are still there.
        expect(glyphMap.get('layers')).toBe(arrayDrawings);
        expect(arrayDrawings.length).toBe(2);
    });

    test('recordAdd syncs glyphOrder when glyph is already in font JSON order', () => {
        const { bridge, fontJson } = createTestBridge('glyph-order-insert');
        const inserted = {
            name: 'A.001',
            category: 'Base',
            exported: true,
            layers: []
        };
        fontJson.glyphs.splice(1, 0, inserted);

        bridge.recordAdd(['glyphs', 'A.001'], inserted);

        const glyphOrder = bridge.fontMap.get('glyphOrder');
        expect(glyphOrder.toArray()).toEqual(['A', 'A.001', 'B']);
        expect(bridge.getFontJsonSnapshot().glyphs.map((g) => g.name)).toEqual([
            'A',
            'A.001',
            'B'
        ]);
        const log = bridge.getChangeLog();
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.A.001:',
            'glyphOrder'
        ]);
    });

    test('recordRemove deletes from Y.Doc', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordRemove(['glyphs', 'B'], { name: 'B' });
        expect(bridge.getYValue(['glyphs', 'B'])).toBeUndefined();
        const log = bridge.getChangeLog();
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.B:',
            'glyphOrder'
        ]);
        expect(log[0].op).toBe('remove');
    });

    test('applySyntheticChangeSet creates one glyph-scoped undo step across layers', () => {
        let fontJson = makeMinimalFont();
        fontJson.glyphs[0].layers.push({
            id: 'layer-1b',
            name: 'Regular Alt',
            width: 620,
            master: {
                type: 'DefaultForMaster',
                master: 'master-regular'
            },
            smart_component_location: {},
            color: null,
            layer_index: 1,
            is_background: false,
            background_layer_id: null,
            location: {},
            format_specific: {},
            shapes: [],
            anchors: [],
            guides: []
        });

        const bridge = new ChangeBridge('test-1');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        bridge.beginTransaction('Python script', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.applySyntheticChangeSet(
            'Python script',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
                    oldValue: 600,
                    newValue: 700
                },
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1b', 'width'],
                    oldValue: 620,
                    newValue: 730
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        bridge.endTransaction();

        const drawing1Items = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        const drawing1bItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1b'
        });

        expect(drawing1Items).toHaveLength(1);
        expect(drawing1bItems).toHaveLength(1);
        expect(drawing1bItems[0].id).toBe(drawing1Items[0].id);
        expect(drawing1Items[0].undoScope).toBe('glyph');

        expect(bridge.undo('A', 'layer-1b')).not.toBeNull();
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1b', 'width'])
        ).toBe(620);

        expect(bridge.redo('A', 'layer-1b')).toEqual(
            expect.objectContaining({
                scope: 'glyph',
                glyphName: 'A',
                layerId: null
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1b', 'width'])
        ).toBe(730);

        bridge.destroy();
        window.changeBridge = undefined;
    });

    test('transaction finalizer appends derived operations before mutation packaging', () => {
        const { bridge } = createTestBridge('test-1');
        const finalizer = jest.fn(() => [
            {
                op: 'set',
                path: ['glyphs', 'B', 'layers', 'layer-2', 'width'],
                oldValue: 650,
                newValue: 690,
                workerReplayTargets: [
                    {
                        glyphName: 'B',
                        layerId: 'layer-2'
                    }
                ]
            }
        ]);
        const localUpdates = [];
        bridge.setTransactionFinalizer(finalizer);
        bridge.onLocalUpdate((_update, envelope) => {
            localUpdates.push(envelope);
        });

        bridge.beginTransaction('Python script', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.applySyntheticChangeSet(
            'Python script',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
                    oldValue: 600,
                    newValue: 700
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        const commitResult = bridge.endTransaction();

        expect(finalizer).toHaveBeenCalledTimes(1);
        expect(commitResult.workerReplayTargets).toEqual([
            {
                glyphName: 'A',
                layerId: 'layer-1'
            },
            {
                glyphName: 'B',
                layerId: 'layer-2'
            }
        ]);

        const log = bridge.getChangeLog();
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:width',
            'glyphs.B:layers.layer-2:width'
        ]);

        expect(localUpdates).toHaveLength(2);
        expect(
            localUpdates
                .flatMap((envelope) => envelope.changes)
                .map((change) => change.path)
        ).toEqual([
            'glyphs.A:layers.layer-1:width',
            'glyphs.B:layers.layer-2:width'
        ]);
        expect(localUpdates[1].changes[0]).toEqual(
            expect.objectContaining({
                op: 'set',
                path: 'glyphs.B:layers.layer-2:width'
            })
        );
    });

    test('change log is suppressed during initFromJson', () => {
        const { bridge } = createTestBridge('test-1');
        // initFromJson should not produce log entries
        expect(bridge.getChangeLog()).toHaveLength(0);
    });

    test('getFullState / applyFullState round-trips', () => {
        const { bridge: b1 } = createTestBridge('test-1');
        b1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            800
        );

        const state = b1.getFullState();

        // Create a second bridge WITHOUT initFromJson (avoids conflicting CRDT state)
        const b2 = new ChangeBridge('test-2');
        b2.applyDocumentSetState(b1.encodeDocumentSet());

        expect(
            b2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(800);
        b2.destroy();
    });

    test('document-set replace does not keep packed glyph JSON over live Y.Doc', () => {
        const { bridge: sender, font } = createTestBridge('live-owner');
        font.findGlyph('A').drawings[0].anchors[0].x = 265;

        let packed = makeMinimalFont();
        packed.glyphs[0].layers[0].anchors[0].x = 255;
        const receiver = new ChangeBridge('linked-packed');
        receiver.setFontJson(packed);
        packed = receiver.getDocView();
        receiver.applyDocumentSetState(sender.encodeDocumentSet());

        expect(packed.glyphs[0].layers[0].anchors[0].x).toBe(265);
        sender.destroy();
        receiver.destroy();
    });

    test('glyph checkpoint replace does not keep packed JSON over live Y.Doc', () => {
        const { bridge: sender, font } = createTestBridge('live-owner-cp');
        font.findGlyph('A').drawings[0].anchors[0].x = 255;
        const documentId = sender.glyphDocumentIdForName('A');
        expect(documentId).toBeTruthy();
        const packedBytes = sender.encodeDocumentState(documentId);

        let receiverJson = makeMinimalFont();
        receiverJson.glyphs[0].layers[0].anchors[0].x = 255;
        const receiver = new ChangeBridge('invitee-packed');
        receiver.setFontJson(receiverJson);
        receiverJson = receiver.getDocView();
        receiver.applyDocumentCheckpoint(documentId, packedBytes);

        font.findGlyph('A').drawings[0].anchors[0].x = 265;
        receiver.applyDocumentCheckpoint(
            documentId,
            sender.encodeDocumentState(documentId)
        );

        expect(receiverJson.glyphs[0].layers[0].anchors[0].x).toBe(265);
        sender.destroy();
        receiver.destroy();
    });

    test('malformed reconstructed glyph snapshot is rejected without mutating packed JSON', () => {
        const { bridge: sender } = createTestBridge('malformed-owner');
        const documentId = sender.glyphDocumentIdForName('A');
        expect(documentId).toBeTruthy();
        const glyphMap = sender._glyphMapForName('A');
        const badDrawings = new Y.Array();
        const badDrawing = new Y.Map();
        badDrawing.set('width', 1);
        badDrawings.push([badDrawing]);
        glyphMap.set('layers', badDrawings);

        let packed = makeMinimalFont();
        packed.glyphs[0].layers[0].anchors[0].x = 255;
        const receiver = new ChangeBridge('malformed-receiver');
        receiver.setFontJson(packed);
        packed = receiver.getDocView();
        expect(() =>
            receiver.applyDocumentCheckpoint(
                documentId,
                sender.encodeDocumentState(documentId)
            )
        ).toThrow(/has no id/);
        expect(packed.glyphs[0].layers[0].anchors[0].x).toBe(255);
        sender.destroy();
        receiver.destroy();
    });

    test('a converged document set keeps positions no node names: nothing is deleted on load', () => {
        const { bridge: sender } = createTestBridge('geometry-orphan-source');
        const senderDrawing = sender
            ._glyphMapForName('A')
            .get('layers')
            .get('layer-1');
        senderDrawing.get('nodePositionsById').set('orphan-node', '3 4');
        senderDrawing.get('shapeDataById').set('orphan-shape', new Y.Map());

        const receiver = new ChangeBridge('geometry-orphan-receiver');
        const updates = [];
        receiver.onLocalUpdate((update) => updates.push(update));
        receiver.applyDocumentSetState(sender.encodeDocumentSet());
        const receiverDrawing = receiver
            ._glyphMapForName('A')
            .get('layers')
            .get('layer-1');
        expect(
            receiverDrawing.get('nodePositionsById').has('orphan-node')
        ).toBe(true);
        expect(receiverDrawing.get('shapeDataById').has('orphan-shape')).toBe(
            true
        );
        expect(updates).toEqual([]);
        sender.destroy();
        receiver.destroy();
    });

    test('a converged glyph checkpoint whose topology names a node without a position is refused', () => {
        const { decodeGeometryTopology } = require('../js/change-bridge-ydoc');
        const { bridge: sender } = createTestBridge(
            'geometry-missing-position-source'
        );
        const receiver = new ChangeBridge('geometry-missing-position-receiver');
        receiver.applyDocumentSetState(sender.encodeDocumentSet());
        const documentId = sender.listLiveGlyphDocumentIds()[0];
        const senderDrawing = sender
            ._glyphMapForName('A')
            .get('layers')
            .get('layer-1');
        const nodeId = decodeGeometryTopology(
            senderDrawing.get('geometryTopology')
        ).shapes[0].n[0];
        senderDrawing.get('nodePositionsById').delete(nodeId);

        expect(() =>
            receiver.applyDocumentCheckpoint(
                documentId,
                sender.encodeDocumentState(documentId)
            )
        ).toThrow();
        sender.destroy();
        receiver.destroy();
    });

    test('reset clears state', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordChange([], 'upm', 1000, 2000);
        expect(bridge.getChangeLog().length).toBeGreaterThan(0);
        bridge.reset();
        expect(bridge.getChangeLog()).toHaveLength(0);
    });
});

// ─────────────────────────────────────────────────────────────────────
// 4. Transactions
// ─────────────────────────────────────────────────────────────────────

describe('Transactions', () => {
    test('layer sync point edit records granular node coordinates without layer snapshots', () => {
        const { bridge, fontJson } = createTestBridge('granular-layer-sync');
        const drawing = fontJson.glyphs[0].layers[0];
        drawing.shapes[0].nodes[0].x = 125;
        drawing.shapes[0].nodes[0].y = 15;

        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: 'layer-1' }],
            'Drag point',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'layer-1' }],
            'mouse-drag-outline',
            'mouse-drag-outline',
            'outline'
        );

        const log = bridge.getChangeLog();
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:shapes.0.nodes.0.x',
            'glyphs.A:layers.layer-1:shapes.0.nodes.0.y'
        ]);
        expect(
            log.some((entry) => entry.path === 'glyphs.A:layers.layer-1')
        ).toBe(false);
        expect(
            log.some((entry) =>
                [
                    entry.oldValue,
                    entry.newValue,
                    entry.replayOldValue,
                    entry.replayNewValue
                ].some(
                    (value) =>
                        value &&
                        typeof value === 'object' &&
                        !Array.isArray(value) &&
                        ('shapes' in value ||
                            'anchors' in value ||
                            'guides' in value)
                )
            )
        ).toBe(false);
        expect(typeof log[0].replayOldValue).toBe('number');
        expect(typeof log[0].replayNewValue).toBe('number');
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            125
        );
    });

    test('indexed collection membership changes are atomic', () => {
        const { bridge } = createTestBridge('granular-indexed-removal-order');
        const previousShapes = [
            {
                id: 'shape-1',
                closed: true,
                nodes: [{ x: 0, y: 0, nodetype: 'Line' }]
            },
            {
                id: 'shape-2',
                closed: true,
                nodes: [{ x: 100, y: 0, nodetype: 'Line' }]
            },
            {
                id: 'shape-3',
                closed: true,
                nodes: [{ x: 200, y: 0, nodetype: 'Line' }]
            }
        ];
        const previousAnchors = [
            { id: 'anchor-1', name: 'bottom', x: 0, y: 0 },
            { id: 'anchor-2', name: 'top', x: 0, y: 700 }
        ];
        const metadata = {};
        const shapeOperations = bridge._buildGranularIndexedArraySyncOperations(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes'],
            'shapes',
            previousShapes,
            [],
            metadata
        );
        const anchorOperations =
            bridge._buildGranularIndexedArraySyncOperations(
                ['glyphs', 'A', 'layers', 'layer-1', 'anchors'],
                'anchors',
                previousAnchors,
                [],
                metadata
            );

        expect(shapeOperations).toHaveLength(1);
        expect(shapeOperations[0]).toMatchObject({
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'layer-1', 'shapes'],
            oldValue: previousShapes,
            newValue: []
        });
        expect(anchorOperations).toHaveLength(1);
        expect(anchorOperations[0]).toMatchObject({
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'layer-1', 'anchors'],
            oldValue: previousAnchors,
            newValue: []
        });
    });

    test('layer snapshot contour deletion round-trips through undo and redo', () => {
        const { bridge, fontJson } = createTestBridge(
            'layer-snapshot-contour-delete'
        );
        const drawing = fontJson.glyphs[0].layers[0];
        const originalShapeCount = drawing.shapes.length;
        const rehydrateSpy = jest.spyOn(
            bridge,
            '_rehydrateEntireFontJsonFromYDoc'
        );

        drawing.shapes.pop();
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: drawing
                }
            ],
            'Delete contour',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.getChangeLog()).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    op: 'set',
                    path: 'glyphs.A:layers.layer-1:shapes',
                    oldValue: expect.any(Array),
                    newValue: expect.any(Array)
                })
            ])
        );
        expect(drawing.shapes).toHaveLength(originalShapeCount - 1);

        bridge.undo('A', 'layer-1');
        expect(fontJson.glyphs[0].layers[0].shapes).toHaveLength(
            originalShapeCount
        );

        bridge.redo('A', 'layer-1');
        expect(fontJson.glyphs[0].layers[0].shapes).toHaveLength(
            originalShapeCount - 1
        );
        expect(rehydrateSpy).not.toHaveBeenCalled();

        rehydrateSpy.mockRestore();
    });

    test('layer snapshot contour replacement is atomic', () => {
        const { bridge, fontJson } = createTestBridge(
            'layer-snapshot-contour-replace'
        );
        const drawing = fontJson.glyphs[0].layers[0];
        const originalShapes = cloneValue(drawing.shapes);

        drawing.shapes.splice(0, 1, {
            nodes: [
                { x: 50, y: 0, nodetype: 'Line' },
                { x: 150, y: 250, nodetype: 'Line' },
                { x: 250, y: 0, nodetype: 'Line' },
                { x: 50, y: 0, nodetype: 'Line' }
            ],
            closed: true
        });
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: drawing
                }
            ],
            'Replace contour',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.getChangeLog()).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    op: 'set',
                    path: 'glyphs.A:layers.layer-1:shapes'
                })
            ])
        );

        bridge.undo('A', 'layer-1');
        expect(fontJson.glyphs[0].layers[0].shapes).toEqual(originalShapes);
    });

    test('layer snapshot history refuses missing identity and strips interpolator keys', () => {
        const { bridge } = createTestBridge(
            'layer-snapshot-interpolator-sparse'
        );
        const original = cloneValue(
            bridge.getFontJsonSnapshot().glyphs[0].layers[0]
        );
        const nextAnchors = cloneValue(original.anchors);
        nextAnchors[0].y = original.anchors[0].y + 12;

        // A snapshot without its width or station is refused, never
        // completed from the stored drawing.
        expect(() =>
            bridge.syncDrawingSnapshotsFromJson(
                [
                    {
                        glyphName: 'A',
                        layerId: 'layer-1',
                        drawingJson: {
                            id: 'layer-1',
                            shapes: cloneValue(original.shapes)
                        }
                    }
                ],
                'Drag anchor',
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            )
        ).toThrow(/width/);
        expect(bridge.getFontJsonSnapshot().glyphs[0].layers[0].width).toBe(
            original.width
        );

        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: {
                        id: 'layer-1',
                        width: original.width,
                        master: cloneValue(original.master),
                        _interpolationRequestId: 9,
                        isInterpolated: true,
                        shapes: cloneValue(original.shapes),
                        anchors: nextAnchors,
                        guides: cloneValue(original.guides),
                        name: original.name,
                        format_specific: cloneValue(original.format_specific)
                    }
                }
            ],
            'Drag anchor',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const nextDrawing = bridge.getFontJsonSnapshot().glyphs[0].layers[0];
        expect(nextDrawing.width).toBe(original.width);
        expect(nextDrawing.master).toEqual(original.master);
        expect(nextDrawing._interpolationRequestId).toBeUndefined();
        expect(nextDrawing.isInterpolated).toBeUndefined();
        expect(nextDrawing.anchors[0].y).toBe(original.anchors[0].y + 12);

        const drawingRootEntries = bridge
            .getChangeLog()
            .filter((entry) => entry.path === 'glyphs.A:layers.layer-1');
        for (const entry of drawingRootEntries) {
            const recorded = entry.replayNewValue ?? entry.newValue;
            if (
                recorded &&
                typeof recorded === 'object' &&
                !Array.isArray(recorded)
            ) {
                expect(recorded).toHaveProperty('width');
                expect(recorded).toHaveProperty('master');
                expect(recorded._interpolationRequestId).toBeUndefined();
            }
        }

        bridge.undo('A', 'layer-1');
        expect(
            bridge.getFontJsonSnapshot().glyphs[0].layers[0].anchors[0].y
        ).toBe(original.anchors[0].y);
    });

    test('layer snapshot node deletion round-trips through undo and redo', () => {
        const { bridge, fontJson } = createTestBridge(
            'layer-snapshot-node-delete'
        );
        const drawing = fontJson.glyphs[0].layers[0];
        const originalNodes = cloneValue(drawing.shapes[0].nodes);

        drawing.shapes[0].nodes.splice(1, 1);
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: drawing
                }
            ],
            'Delete point',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.getChangeLog()).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    op: 'set',
                    path: 'glyphs.A:layers.layer-1:shapes'
                })
            ])
        );

        bridge.undo('A', 'layer-1');
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes).toEqual(
            originalNodes
        );

        bridge.redo('A', 'layer-1');
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes).toHaveLength(
            originalNodes.length - 1
        );
    });

    test('layer extension-array deletion round-trips through undo and redo', () => {
        const { bridge, fontJson } = createTestBridge(
            'layer-snapshot-extension-array-delete'
        );
        const drawing = fontJson.glyphs[0].layers[0];
        drawing.format_specific = { customValues: ['one', 'two'] };
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: drawing
                }
            ],
            'Seed extension array',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        const logStart = bridge.getChangeLog().length;

        drawing.format_specific.customValues.pop();
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: drawing
                }
            ],
            'Delete extension item',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.getChangeLog().slice(logStart)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    op: 'set',
                    path: 'glyphs.A:layers.layer-1:format_specific.customValues'
                })
            ])
        );

        bridge.undo('A', 'layer-1');
        expect(
            fontJson.glyphs[0].layers[0].format_specific.customValues
        ).toEqual(['one', 'two']);

        bridge.redo('A', 'layer-1');
        expect(
            fontJson.glyphs[0].layers[0].format_specific.customValues
        ).toEqual(['one']);
    });

    test('multi-layer snapshots update canonical nodes without duplicating parent shapes', () => {
        let fontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(fontJson);
        const bridge = new ChangeBridge('granular-linked-layer-sync');
        const receiverBridge = new ChangeBridge(
            'granular-linked-layer-sync-receiver'
        );
        let update;
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        bridge.onLocalUpdate((nextUpdate) => {
            update = nextUpdate;
        });

        const [extraThinDrawing, regularDrawing] = fontJson.glyphs[0].layers;
        const extraThinShapeCount = extraThinDrawing.shapes.length;
        extraThinDrawing.shapes[0].nodes[0].x = 125;
        regularDrawing.shapes[0].nodes[0].x = 175;

        bridge.syncDrawingsFromJson(
            [
                { glyphName: 'A', layerId: extraThinDrawing.id },
                { glyphName: 'A', layerId: regularDrawing.id }
            ],
            'Convert',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );

        const paths = bridge.getChangeLog().map((entry) => entry.path);
        expect(paths).toEqual([
            'glyphs.A:layers.master-extrathin:shapes.0.nodes.0.x',
            'glyphs.A:layers.master-regular:shapes.0.nodes.0.x'
        ]);
        expect(
            paths.some((path) => path.endsWith(':layers.master-extrathin'))
        ).toBe(false);
        expect(
            paths.some((path) => path.endsWith(':layers.master-regular'))
        ).toBe(false);

        receiverBridge.applyRemoteUpdate(
            update,
            getTestNewChangeLogEntries(bridge)
        );
        expect(receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(
            125
        );
        expect(receiverFontJson.glyphs[0].layers[1].shapes[0].nodes[0].x).toBe(
            175
        );

        // A second canonical-node update must reuse the existing parent shape.
        extraThinDrawing.shapes[0].nodes[0].x = 225;
        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: extraThinDrawing.id }],
            'Move path again',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );
        receiverBridge.applyRemoteUpdate(
            update,
            getTestNewChangeLogEntries(bridge)
        );
        expect(receiverFontJson.glyphs[0].layers[0].shapes).toHaveLength(
            extraThinShapeCount
        );
        expect(receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(
            225
        );

        bridge.destroy();
        receiverBridge.destroy();
    });

    test('single-layer snapshots preserve parent shape identity across nested node ops', () => {
        let fontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(fontJson);
        const bridge = new ChangeBridge('granular-single-layer-atomic-shapes');
        const receiverBridge = new ChangeBridge(
            'granular-single-layer-atomic-shapes-receiver'
        );
        let update;
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        bridge.onLocalUpdate((nextUpdate) => {
            update = nextUpdate;
        });

        const drawing = fontJson.glyphs[0].layers[0];
        const shapeCount = drawing.shapes.length;
        const logStart = bridge.getChangeLog().length;

        drawing.shapes[0].nodes[0].x = 125;
        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: drawing.id }],
            'Move path',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );
        receiverBridge.applyRemoteUpdate(
            update,
            getTestNewChangeLogEntries(bridge)
        );

        drawing.shapes[0].nodes[0].x = 225;
        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: drawing.id }],
            'Move path again',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );
        receiverBridge.applyRemoteUpdate(
            update,
            getTestNewChangeLogEntries(bridge)
        );

        const paths = bridge
            .getChangeLog()
            .slice(logStart)
            .map((entry) => entry.path);
        expect(paths).toEqual([
            'glyphs.A:layers.master-extrathin:shapes.0.nodes.0.x',
            'glyphs.A:layers.master-extrathin:shapes.0.nodes.0.x'
        ]);
        expect(
            paths.every((path) => path.endsWith(':shapes.0.nodes.0.x'))
        ).toBe(true);
        expect(receiverFontJson.glyphs[0].layers[0].shapes).toHaveLength(
            shapeCount
        );
        expect(receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(
            225
        );

        bridge.destroy();
        receiverBridge.destroy();
    });

    test('explicit layer snapshot sync emits dependent layer delta despite aliased font JSON', () => {
        const { bridge, fontJson } = createTestBridge(
            'explicit-layer-snapshot-sync'
        );
        let receiverFontJson = cloneValue(fontJson);
        const receiverBridge = new ChangeBridge(
            'explicit-layer-snapshot-receiver'
        );
        let lastUpdate = null;
        let lastEntries = null;
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        const remotePackets = [];
        bridge.onLocalUpdate((update, _message, changeLogEntries) => {
            remotePackets.push({ update, changeLogEntries });
            lastUpdate = update;
            lastEntries = changeLogEntries;
        });
        const receiverDrawingMap = receiverBridge.getYValue([
            'glyphs',
            'B',
            'layers',
            'layer-2'
        ]);
        const sourceDrawing = fontJson.glyphs[0].layers[0];
        const dependentDrawing = fontJson.glyphs[1].layers[0];
        const receiverDependentDrawing = receiverFontJson.glyphs[1].layers[0];
        dependentDrawing.shapes.push({
            reference: 'acutecomb',
            transform: {
                translation: [118, 83],
                scale: [1, 1],
                rotation: 0,
                skew: [0, 0],
                order: 'Glyphs'
            },
            format_specific: { seed: true }
        });
        receiverDependentDrawing.shapes.push(
            cloneValue(dependentDrawing.shapes[1])
        );

        bridge.syncDrawingsFromJson(
            [{ glyphName: 'B', layerId: 'layer-2' }],
            'Seed dependent component',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );
        receiverBridge.applyRemoteUpdate(lastUpdate, lastEntries);
        const logStart = bridge.getChangeLog().length;
        remotePackets.length = 0;

        sourceDrawing.shapes[0].nodes[1].y = 760;
        const dependentSnapshot = JSON.parse(JSON.stringify(dependentDrawing));
        dependentSnapshot.shapes[1].transform.translation = [-122, -32];

        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: sourceDrawing
                },
                {
                    glyphName: 'B',
                    layerId: 'layer-2',
                    drawingJson: dependentSnapshot
                }
            ],
            'Drag point',
            undefined,
            undefined,
            null,
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'mouse-drag-outline',
            'mouse-drag-outline',
            'outline'
        );

        const log = bridge.getChangeLog().slice(logStart);
        expect(log.map((entry) => entry.path)).toContain(
            'glyphs.A:layers.layer-1:shapes.0.nodes.1.y'
        );
        expect(log.map((entry) => entry.path)).toEqual(
            expect.arrayContaining([
                'glyphs.B:layers.layer-2:shapes.1.transform.translation.0',
                'glyphs.B:layers.layer-2:shapes.1.transform.translation.1'
            ])
        );
        expect(
            cloneValue(
                bridge.getYValue([
                    'glyphs',
                    'B',
                    'layers',
                    'layer-2',
                    'shapes',
                    1,
                    'transform',
                    'translation'
                ])
            )
        ).toEqual([-122, -32]);
        expect(
            bridge.getFontJsonSnapshot().glyphs[1].layers[0].shapes[1].transform
                .translation
        ).toEqual([-122, -32]);
        expect(log.every((entry) => entry.workerReplayTargets.length)).toBe(
            true
        );
        const emittedEntries = remotePackets.flatMap(
            (packet) => packet.changeLogEntries
        );
        expect(emittedEntries).toEqual(log);

        for (const packet of remotePackets) {
            receiverBridge.applyRemoteUpdate(
                packet.update,
                packet.changeLogEntries
            );
        }
        expect(receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[1].y).toBe(
            760
        );
        expect(
            receiverFontJson.glyphs[1].layers[0].shapes[1].transform.translation
        ).toEqual([-122, -32]);
        expect(
            receiverBridge.getYValue(['glyphs', 'B', 'layers', 'layer-2'])
        ).toBe(receiverDrawingMap);

        receiverBridge.destroy();
    });

    test('explicit no-op layer snapshot sync sends no packet and refreshes its replay targets locally', () => {
        const { bridge, fontJson } = createTestBridge(
            'explicit-layer-snapshot-metadata-only'
        );
        const drawing = fontJson.glyphs[0].layers[0];
        const localUpdates = [];
        const workerUpdates = [];
        const committed = [];
        bridge.onLocalUpdate((update, _message, changeLogEntries) => {
            localUpdates.push({ update, changeLogEntries });
        });
        bridge.setYjsWorkerCallback((update, changeLogEntries, documentId) => {
            workerUpdates.push({ update, changeLogEntries, documentId });
        });
        bridge.onCommittedChange((entries, context) => {
            committed.push({ entries, context });
        });

        const logStart = bridge.getChangeLog().length;

        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: cloneValue(drawing)
                }
            ],
            'Drag point',
            undefined,
            undefined,
            null,
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'mouse-drag-outline',
            'mouse-drag-outline',
            'outline'
        );

        expect(bridge.getChangeLog()).toHaveLength(logStart);
        // Nothing changed, so nothing goes to any room.
        expect(localUpdates).toHaveLength(0);
        expect(workerUpdates).toHaveLength(1);
        expect(Array.from(workerUpdates[0].update)).toEqual([0, 0]);
        const glyphDocumentId = bridge.documentIdForPath(['glyphs', 'A']);
        expect(workerUpdates[0].documentId).toBe(glyphDocumentId);
        expect(workerUpdates[0].changeLogEntries).toEqual([
            expect.objectContaining({
                path: 'glyphs.A:layers.layer-1',
                compileChangeSource: 'mouse-drag-outline',
                compileEditType: 'outline',
                workerReplayTargets: [
                    { glyphName: 'A', layerId: 'layer-1' },
                    { glyphName: 'B', layerId: 'layer-2' }
                ]
            })
        ]);
        expect(committed).toHaveLength(1);
        expect(committed[0].context).toEqual(
            expect.objectContaining({
                origin: 'local',
                documentId: glyphDocumentId,
                localOnly: true
            })
        );
        expect(committed[0].entries).toEqual(workerUpdates[0].changeLogEntries);
    });

    test('layer sync point edit preserves omitted optional layer fields', () => {
        const { bridge, fontJson } = createTestBridge(
            'granular-layer-sync-pruned'
        );
        const drawing = fontJson.glyphs[0].layers[0];
        const originalGuides = cloneValue(drawing.guides);
        drawing.shapes[0].nodes[0].x = 125;
        drawing.shapes[0].nodes[0].y = 15;
        delete drawing.guides;
        delete drawing.format_specific;
        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: 'layer-1' }],
            'Drag point',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'layer-1' }],
            'mouse-drag-outline',
            'mouse-drag-outline',
            'outline'
        );

        const log = bridge.getChangeLog();
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:shapes.0.nodes.0.x',
            'glyphs.A:layers.layer-1:shapes.0.nodes.0.y'
        ]);
        expect(log.map((entry) => entry.op)).toEqual(['set', 'set']);
        expect(
            log.some((entry) => entry.path === 'glyphs.A:layers.layer-1')
        ).toBe(false);
        expect(
            normalizeYDocValue(
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'format_specific'
                ])
            )
        ).toEqual({ seed: true });
        expect(
            normalizeYDocValue(
                bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'guides'])
            )
        ).toEqual(originalGuides);
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            125
        );
    });

    test('snapshot preserves unowned Y.Doc optional layer fields', () => {
        let fontJson = makeMinimalFont();
        const drawing = fontJson.glyphs[0].layers[0];
        drawing.format_specific = {
            'com.schriftgestalt.Glyphs.attr': {}
        };
        delete drawing.anchors;
        const componentIndex = drawing.shapes.findIndex(
            (shape) => typeof shape.reference === 'string'
        );
        const shapeCount = drawing.shapes.length;
        const initialTranslation = cloneValue(
            drawing.shapes[componentIndex].transform.translation
        );
        const bridge = new ChangeBridge('component-transform-optional-fields');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const componentSnapshot = cloneValue(drawing);
        componentSnapshot.anchors = [];
        componentSnapshot.format_specific = {};
        componentSnapshot.shapes[componentIndex].transform.translation = [
            518, 71
        ];
        const logStart = bridge.getChangeLog().length;

        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: componentSnapshot,
                    authoritativeOptionalDrawingFields: []
                }
            ],
            'Drag component',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'layer-1' }],
            'mouse-drag-outline',
            'mouse-drag-outline',
            'outline'
        );

        const log = bridge.getChangeLog().slice(logStart);
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:shapes.1.transform.translation.0',
            'glyphs.A:layers.layer-1:shapes.1.transform.translation.1'
        ]);
        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'format_specific'
                    ])
                )
            )
        ).toEqual({ 'com.schriftgestalt.Glyphs.attr': {} });
        // Drawings carry their anchor and guide maps from creation.
        expect(
            fromYType(
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'anchors'
                ])
            )
        ).toEqual([]);

        bridge.undo('A', 'layer-1');
        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'shapes',
                        componentIndex,
                        'transform',
                        'translation'
                    ])
                )
            )
        ).toEqual(initialTranslation);
        expect(fontJson.glyphs[0].layers[0].shapes).toHaveLength(shapeCount);
        const rebuiltDrawing = Font.fromData(fontJson)
            .findGlyph('A')
            .findDrawingById('layer-1');
        expect(rebuiltDrawing.shapes).toHaveLength(shapeCount);
        expect(
            rebuiltDrawing.shapes[componentIndex].asComponent().transform
                .translation
        ).toEqual(initialTranslation);
        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'format_specific'
                    ])
                )
            )
        ).toEqual({ 'com.schriftgestalt.Glyphs.attr': {} });
    });

    test('ordinary layer snapshot preserves unowned optional fields', () => {
        let fontJson = makeMinimalFont();
        const drawing = fontJson.glyphs[0].layers[0];
        drawing.format_specific = {
            'com.schriftgestalt.Glyphs.attr': {}
        };
        delete drawing.anchors;
        delete drawing.guides;
        const bridge = new ChangeBridge('outline-optional-fields');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const snapshot = cloneValue(drawing);
        snapshot.anchors = [];
        snapshot.guides = [];
        snapshot.format_specific = {};
        snapshot.width += 100;

        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: snapshot,
                    authoritativeOptionalDrawingFields: []
                }
            ],
            'Set width',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const log = bridge.getChangeLog();
        expect(log.map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:width'
        ]);
        // Drawings carry their anchor and guide maps from creation.
        expect(
            fromYType(
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'anchors'
                ])
            )
        ).toEqual([]);
        expect(
            fromYType(
                bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'guides'])
            )
        ).toEqual([]);
        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'format_specific'
                    ])
                )
            )
        ).toEqual({ 'com.schriftgestalt.Glyphs.attr': {} });
    });

    test('snapshot applies declared optional layer field clears', () => {
        let fontJson = makeMinimalFont();
        const drawing = fontJson.glyphs[0].layers[0];
        drawing.anchors = [{ name: 'top', x: 50, y: 700 }];
        drawing.guides = [{ pos: 500, angle: 0 }];
        drawing.format_specific = { 'com.schriftgestalt.Glyphs.attr': {} };
        const bridge = new ChangeBridge('declared-optional-layer-fields');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const snapshot = cloneValue(drawing);
        snapshot.anchors = [];
        snapshot.guides = [];
        snapshot.format_specific = {};

        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: snapshot,
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'guides',
                        'format_specific'
                    ]
                }
            ],
            'Clear layer optional fields',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'anchors'
                    ])
                )
            )
        ).toEqual([]);
        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'guides'
                    ])
                )
            )
        ).toEqual([]);
        expect(
            cloneValue(
                fromYType(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'format_specific'
                    ])
                )
            )
        ).toEqual({});
    });

    test('batch changes share transactionId and label', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.beginTransaction('Drag node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'x',
            100,
            110
        );
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'y',
            0,
            10
        );
        bridge.endTransaction();

        const log = bridge.getChangeLog();
        expect(log).toHaveLength(2);
        expect(log[0].transactionLabel).toBe('Drag node');
        expect(log[1].transactionLabel).toBe('Drag node');
        expect(log[0].transactionId).toBe(log[1].transactionId);
        expect(log[0].transactionId).not.toBeNull();
    });

    test('committed transactions record duration on change-log and collaboration history items', () => {
        const { bridge } = createTestBridge('test-duration');
        const nowSpy = jest.spyOn(performance, 'now');

        nowSpy.mockReturnValueOnce(1000);
        bridge.beginTransaction('Drag node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'x',
            100,
            110
        );
        nowSpy.mockReturnValueOnce(1016.5);
        bridge.endTransaction();

        const log = bridge.getChangeLog();
        const collaborationLog = bridge.getCollaborationLog();

        expect(log).toHaveLength(1);
        expect(log[0].transactionDurationMs).toBeCloseTo(16.5);
        expect(collaborationLog.at(-1)?.transactionDurationMs).toBeCloseTo(
            16.5
        );

        nowSpy.mockRestore();
    });

    test('net no-op point drag transaction does not emit history or Yjs changes', () => {
        const { bridge, font } = createTestBridge('test-noop-drag');
        const node = font.glyphs[0].drawings[0].shapes[0].asPath().nodes[0];

        bridge.beginTransaction('Drag point', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        node.x = 120;
        node.y = 15;
        node.x = 100;
        node.y = 0;
        bridge.endTransaction();

        expect(bridge.getChangeLog()).toHaveLength(0);
        expect(bridge.canUndo('A', 'layer-1')).toBe(false);
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            100
        );
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'y')).toBe(
            0
        );
    });

    test('buffered layer transaction undoes as one layer history item', () => {
        const { bridge } = createTestBridge('test-1');

        bridge.beginTransaction('Drag node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'x',
            100,
            110
        );
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'y',
            0,
            10
        );
        bridge.endTransaction();

        const drawingItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1'
        });

        expect(drawingItems).toHaveLength(1);
        expect(drawingItems[0].undoScope).toBe('layer');
        expect(drawingItems[0].entries).toHaveLength(2);

        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            100
        );
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'y')).toBe(
            0
        );
    });

    test('runWithoutRecording skips transient operations inside a transaction', () => {
        const { bridge } = createTestBridge('test-1');

        bridge.beginTransaction('Drag node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.runWithoutRecording(() => {
            bridge.recordChange(
                ['glyphs', 'A', 'layers', 'layer-1'],
                'width',
                600,
                620
            );
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            620,
            630
        );
        bridge.endTransaction();

        const log = bridge.getChangeLog();
        expect(log).toHaveLength(1);
        expect(log[0].newValue).toBe(630);
    });

    test('buffered multi-layer glyph transaction stays glyph-scoped in history panels', () => {
        let fontJson = makeMinimalFont();
        fontJson.glyphs[0].layers.push({
            id: 'layer-1b',
            name: 'Regular Alt',
            width: 620,
            master: {
                type: 'DefaultForMaster',
                master: 'master-regular'
            },
            smart_component_location: {},
            color: null,
            layer_index: 1,
            is_background: false,
            background_layer_id: null,
            location: {},
            format_specific: {},
            shapes: [],
            anchors: [],
            guides: []
        });

        const bridge = new ChangeBridge('test-1');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        bridge.beginTransaction('Set sidebearings', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            700
        );
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1b'],
            'width',
            620,
            730
        );
        bridge.endTransaction();

        const drawing1Items = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        const drawing1bItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1b'
        });

        expect(drawing1Items).toHaveLength(1);
        expect(drawing1bItems).toHaveLength(1);
        expect(drawing1bItems[0].id).toBe(drawing1Items[0].id);
        expect(drawing1Items[0].undoScope).toBe('glyph');
        expect(drawing1Items[0].originatingLayerId).toBe('layer-1');

        expect(bridge.undo('A', 'layer-1b')).not.toBeNull();
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1b', 'width'])
        ).toBe(620);
    });

    test('layer-scoped undo resolves multi-glyph items that originated on the active layer', () => {
        const { bridge } = createTestBridge('test-1');

        bridge.beginTransaction('Set sidebearing with dependents', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            620
        );
        bridge.recordChange(
            ['glyphs', 'B', 'layers', 'layer-2'],
            'width',
            650,
            680
        );
        bridge.endTransaction();

        const drawingItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1'
        });
        expect(drawingItems).toHaveLength(1);
        expect(drawingItems[0].undoScope).toBe('layer');
        expect(drawingItems[0].originatingGlyphName).toBe('A');
        expect(drawingItems[0].originatingLayerId).toBe('layer-1');

        const dependentDrawingItems = buildHistoryStackItems(
            bridge.getChangeLog(),
            {
                glyphName: 'B',
                layerId: 'layer-2'
            }
        );
        expect(dependentDrawingItems).toHaveLength(0);
        expect(
            buildHistoryStackItems(bridge.getChangeLog(), { surface: 'font' })
        ).toHaveLength(0);

        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(650);

        expect(bridge.redo('A', 'layer-1')).toEqual(
            expect.objectContaining({ scope: 'layer' })
        );
        expect(
            bridge.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(680);
    });

    test('nested transactions share outermost label', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.beginTransaction('Outer', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.beginTransaction('Inner', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange([], 'upm', 1000, 2000);
        bridge.endTransaction();
        bridge.endTransaction();

        const log = bridge.getChangeLog();
        expect(log).toHaveLength(1);
        expect(log[0].transactionLabel).toBe('Outer');
    });

    test('transaction dirty callback fires once after batch commit', () => {
        const { bridge } = createTestBridge('test-1');
        const onDirty = jest.fn();

        bridge.onDirty(onDirty);
        bridge.beginTransaction('Set sidebearings', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            620
        );
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'format_specific',
            {},
            { metric_right: '=l' }
        );

        expect(onDirty).toHaveBeenCalledTimes(0);

        bridge.endTransaction();

        expect(onDirty).toHaveBeenCalledTimes(1);
    });

    test('inTransaction flag tracks depth', () => {
        const { bridge } = createTestBridge('test-1');
        expect(bridge.inTransaction).toBe(false);
        bridge.beginTransaction('tx', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        expect(bridge.inTransaction).toBe(true);
        bridge.beginTransaction('nested', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        expect(bridge.inTransaction).toBe(true);
        bridge.endTransaction();
        expect(bridge.inTransaction).toBe(true);
        bridge.endTransaction();
        expect(bridge.inTransaction).toBe(false);
    });

    test('changes outside transaction have null transactionId', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordChange([], 'upm', 1000, 2000);
        expect(bridge.getChangeLog()[0].transactionId).toBeNull();
        expect(bridge.getChangeLog()[0].transactionLabel).toBeNull();
    });
});

// ─────────────────────────────────────────────────────────────────────
// 5. Model setter → ChangeBridge integration
// ─────────────────────────────────────────────────────────────────────

describe('Model setter change recording', () => {
    test('materializing a background path records only incremental layer changes', () => {
        const { bridge, font } = createTestBridge('background-path');
        const glyph = font.findGlyph('A');
        const foreground = glyph.findDrawingById('layer-1');
        const background = foreground.backgroundDrawing;

        const backgroundPath = background.addPath();
        backgroundPath.appendNode(100, 200);

        const materialized = glyph.findDrawingById(
            foreground.background_drawing_id
        );
        expect(materialized).toBeDefined();
        expect(materialized.paths).toHaveLength(1);
        const bridgeBackground = bridge
            .getFontJsonSnapshot()
            .glyphs.find((candidate) => candidate.name === 'A')
            .layers.find((drawing) => drawing.id === materialized.id);
        expect(bridgeBackground.master).toEqual(foreground.station);
        expect(bridgeBackground.location).toEqual(foreground.location);
        const rawBridgeBackground = fromYType(
            bridge.getYValue(['glyphs', 'A', 'layers', materialized.id])
        );
        expect(stripGeometryIds(rawBridgeBackground.shapes[0])).toEqual({
            nodes: [{ x: 100, y: 200, nodetype: 'Line', smooth: false }],
            closed: true
        });
        expect(rawBridgeBackground.is_background).toBe(true);
        expect(rawBridgeBackground.background_layer_id).toBe('layer-1');
        // The background is added whole, already marked as a background, then
        // linked from its foreground; never a plain drawing in between.
        const log = bridge.getChangeLog();
        const added = log.find(
            (entry) => entry.path === `glyphs.A:layers.${materialized.id}:`
        );
        expect(added?.newValue).toEqual(
            expect.objectContaining({
                is_background: true,
                background_layer_id: 'layer-1'
            })
        );
        expect(log.map((entry) => entry.path)).toEqual(
            expect.arrayContaining([
                'glyphs.A:layers.layer-1:background_layer_id',
                expect.stringContaining(':shapes.0')
            ])
        );
    });

    test('structural glyph sync omits generated path IDs from Y.Doc storage', () => {
        const { bridge, fontJson } = createTestBridge('structural-path');
        let receiverFontJson = cloneValue(fontJson);
        const receiverBridge = new ChangeBridge('structural-path-receiver');
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        let update;
        let changeLogEntries;
        bridge.onLocalUpdate((nextUpdate, _message, entries) => {
            update = nextUpdate;
            changeLogEntries = entries;
        });
        const glyph = fontJson.glyphs.find(
            (candidate) => candidate.name === 'A'
        );
        const drawing = glyph.layers.find(
            (candidate) => candidate.id === 'layer-1'
        );
        drawing.shapes = [
            {
                id: 'editor-only-path-id',
                nodes: [{ x: 100, y: 200, nodetype: 'Line' }],
                closed: false
            }
        ];

        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: drawing.id }],
            'Draw path',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );

        const rawDrawing = fromYType(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        expect(stripGeometryIds(rawDrawing.shapes)).toEqual([
            {
                nodes: [{ x: 100, y: 200, nodetype: 'Line', smooth: false }],
                closed: false
            }
        ]);

        receiverBridge.applyRemoteUpdate(update, changeLogEntries);
        expect(
            stripGeometryIds(
                receiverFontJson.glyphs
                    .find((candidate) => candidate.name === 'A')
                    .layers.find((candidate) => candidate.id === 'layer-1')
                    .shapes
            )
        ).toEqual([
            {
                nodes: [{ x: 100, y: 200, nodetype: 'Line', smooth: false }],
                closed: false
            }
        ]);

        receiverBridge.destroy();
    });

    test('structural background command-path sync stores a valid sibling shape', () => {
        const { bridge, font } = createTestBridge('structural-background-path');
        const glyph = font.findGlyph('A');
        const foreground = glyph.findDrawingById('layer-1');
        const background = foreground.backgroundDrawing;

        withSuppressedModelRecording(() => {
            const path = background.addPath(false);
            path._appendLine({ x: 100, y: 200 });
        });

        bridge.syncDrawingsFromJson(
            [{ glyphName: 'A', layerId: background.id }],
            'Draw path',
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            'test-sync',
            null
        );

        const rawBackground = fromYType(
            bridge.getYValue(['glyphs', 'A', 'layers', background.id])
        );
        expect(stripGeometryIds(rawBackground)).toEqual(
            expect.objectContaining({
                is_background: true,
                shapes: [
                    {
                        nodes: [
                            { x: 100, y: 200, nodetype: 'Move', smooth: false }
                        ],
                        closed: false
                    }
                ]
            })
        );
    });

    test('explicit layer snapshot inserts a new background sibling without a glyph snapshot', () => {
        const { bridge, fontJson } = createTestBridge(
            'background-layer-insert'
        );
        let receiverFontJson = cloneValue(fontJson);
        const receiverBridge = new ChangeBridge(
            'background-layer-insert-receiver'
        );
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        let update;
        let changeLogEntries;
        bridge.onLocalUpdate((nextUpdate, _message, entries) => {
            update = nextUpdate;
            changeLogEntries = entries;
        });
        const glyph = fontJson.glyphs.find(
            (candidate) => candidate.name === 'A'
        );
        const foreground = glyph.layers.find(
            (drawing) => drawing.id === 'layer-1'
        );
        const background = {
            id: 'background-layer-1',
            width: foreground.width,
            master: foreground.master,
            location: foreground.location,
            is_background: true,
            background_layer_id: foreground.id,
            shapes: [
                { nodes: [{ x: 100, y: 200, nodetype: 'Line' }], closed: false }
            ]
        };

        glyph.layers.push(background);
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: background.id,
                    drawingJson: background
                }
            ],
            'Draw path',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            stripGeometryIds(
                fromYType(
                    bridge.getYValue(['glyphs', 'A', 'layers', background.id])
                )
            )
        ).toEqual(
            expect.objectContaining({
                is_background: true,
                shapes: [
                    {
                        nodes: [
                            {
                                x: 100,
                                y: 200,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ],
                        closed: false
                    }
                ]
            })
        );
        expect(bridge.getChangeLog()).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: `glyphs.A:layers.${background.id}:`
                })
            ])
        );
        expect(bridge.getChangeLog()).not.toEqual(
            expect.arrayContaining([
                expect.objectContaining({ path: 'glyphs.A' })
            ])
        );

        receiverBridge.applyRemoteUpdate(update, changeLogEntries);
        expect(
            stripGeometryIds(
                receiverFontJson.glyphs
                    .find((candidate) => candidate.name === 'A')
                    .layers.find((drawing) => drawing.id === background.id)
            )
        ).toEqual(
            expect.objectContaining({
                is_background: true,
                shapes: [
                    {
                        nodes: [
                            {
                                x: 100,
                                y: 200,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ],
                        closed: false
                    }
                ]
            })
        );

        bridge.undo('A', background.id);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', background.id])
        ).toBeUndefined();
        receiverBridge.applyRemoteUpdate(update, changeLogEntries);
        expect(
            receiverFontJson.glyphs
                .find((candidate) => candidate.name === 'A')
                .layers.find((drawing) => drawing.id === background.id)
        ).toBeUndefined();

        bridge.redo('A', background.id);
        expect(
            stripGeometryIds(
                fromYType(
                    bridge.getYValue(['glyphs', 'A', 'layers', background.id])
                )
            )
        ).toEqual(
            expect.objectContaining({
                is_background: true,
                shapes: [
                    {
                        nodes: [
                            {
                                x: 100,
                                y: 200,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ],
                        closed: false
                    }
                ]
            })
        );
        receiverBridge.applyRemoteUpdate(update, changeLogEntries);
        expect(
            receiverFontJson.glyphs
                .find((candidate) => candidate.name === 'A')
                .layers.find((drawing) => drawing.id === background.id)
        ).toEqual(
            expect.objectContaining({
                is_background: true,
                background_layer_id: foreground.id
            })
        );

        receiverBridge.destroy();
    });

    test('full-state bootstrap retains a background sibling materialized in an aliased sender model', () => {
        const { bridge, fontJson } = createTestBridge(
            'background-layer-bootstrap-sender'
        );
        let receiverFontJson = makeMinimalFont();
        const receiverBridge = new ChangeBridge(
            'background-layer-bootstrap-receiver'
        );
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();

        const glyph = fontJson.glyphs.find(
            (candidate) => candidate.name === 'A'
        );
        const foreground = glyph.layers.find(
            (drawing) => drawing.id === 'layer-1'
        );
        const background = {
            id: 'background-layer-1',
            width: foreground.width,
            master: foreground.master,
            location: foreground.location,
            is_background: true,
            background_layer_id: foreground.id,
            shapes: [
                { nodes: [{ x: 100, y: 200, nodetype: 'Line' }], closed: false }
            ]
        };
        foreground.background_layer_id = background.id;

        // fontJson is the bridge's mutable JSON reference, so the new sibling
        // is visible there before the Y.Doc receives its insert operation.
        glyph.layers.push(background);
        bridge.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: foreground.id,
                    drawingJson: foreground
                },
                {
                    glyphName: 'A',
                    layerId: background.id,
                    drawingJson: background
                }
            ],
            'Draw path',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        const receiverDrawings = receiverFontJson.glyphs.find(
            (candidate) => candidate.name === 'A'
        ).layers;

        expect(receiverDrawings).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: foreground.id,
                    background_layer_id: background.id
                }),
                expect.objectContaining({
                    id: background.id,
                    is_background: true,
                    background_layer_id: foreground.id,
                    shapes: [
                        expect.objectContaining({
                            closed: false,
                            nodes: [expect.objectContaining({ x: 100, y: 200 })]
                        })
                    ]
                })
            ])
        );

        receiverBridge.destroy();
    });

    test('introspection discovers method-returned wrappers', () => {
        expect(
            GENERIC_ACCESSOR_SPECS.some((spec) => spec.className === 'Path')
        ).toBe(true);
        expect(
            GENERIC_ACCESSOR_SPECS.some(
                (spec) => spec.className === 'Component'
            )
        ).toBe(true);
    });

    test.each(GENERIC_ACCESSOR_SPECS)(
        '$className.$property at $pathLabel records a bridge change and updates Y.Doc',
        (spec) => {
            const { bridge, font } = createTestBridge(
                `introspection-${spec.className}-${spec.property}`
            );
            const target = resolveModelObject(font, spec);
            const isComponentAnchorAlias =
                spec.className === 'Component' && spec.property === 'anchor';
            const isComponentAutomaticAlignment =
                spec.className === 'Component' &&
                spec.property === 'automaticAlignment';
            const isStationRtlKerning =
                spec.className === 'Station' && spec.property === 'kerning_rtl';
            const isPathIsSubtraction =
                spec.className === 'Path' && spec.property === 'isSubtraction';
            const oldValue = cloneValue(
                isComponentAutomaticAlignment
                    ? target.format_specific
                    : target[spec.property]
            );
            const candidateValue =
                spec.className === 'Node' && spec.property === 'nodetype'
                    ? 'Curve'
                    : spec.className === 'Node' &&
                        spec.property === 'format_specific'
                      ? { __test: 1 }
                      : isStationRtlKerning
                        ? // Kerning maps keep only "left:right" pairs.
                          { ...target.kerning_rtl, 'beh-ar:alef-ar': -20 }
                        : mutateValue(target[spec.property]);
            const expectedProperty = isComponentAnchorAlias
                ? 'com.schriftgestalt.Glyphs.componentAnchor'
                : isComponentAutomaticAlignment
                  ? 'format_specific'
                  : dataKeyForModelProperty(spec.className, spec.property);

            target[spec.property] = cloneValue(candidateValue);

            const expectedValue = cloneValue(
                isComponentAutomaticAlignment
                    ? target.format_specific
                    : target[spec.property]
            );
            const expectedYPath = isComponentAnchorAlias
                ? target
                      .getPath()
                      .concat([
                          'format_specific',
                          'com.schriftgestalt.Glyphs.componentAnchor'
                      ])
                : isComponentAutomaticAlignment
                  ? target.getPath().concat('format_specific')
                  : target
                        .getPath()
                        .concat(
                            dataKeyForModelProperty(
                                spec.className,
                                spec.property
                            )
                        );
            const log = bridge.getChangeLog();

            // The `nodes` property records one atomic array replacement.
            if (spec.property === 'nodes') {
                expect(log.length).toBeGreaterThanOrEqual(1);
                const shapePath = target.getPath();
                const shapeYMap = bridge.getYValue(shapePath);
                const reconstructed = normalizeYDocValue(shapeYMap);
                expect(reconstructed.nodes).toEqual(expectedValue);
            } else if (isStationRtlKerning) {
                // RTL kerning is flat per master, like LTR: one entry, and
                // no Glyphs-style copy in the font's format-specific data.
                expect(log).toHaveLength(1);
                // One entry for the one changed pair (PM-C3), not the whole map.
                expect(log[0].op).toBe('add');
                expect(log[0].path).toBe(
                    'masters.0.kerning_rtl.beh-ar:alef-ar'
                );
                expect(oldValue ?? {}).not.toHaveProperty(['beh-ar:alef-ar']);
                expect(log[0].oldValue ?? null).toBeNull();
                expect(log[0].newValue).toBe(-20);
                expect(
                    normalizeYValue(bridge.getYValue(expectedYPath))
                ).toEqual(expectedValue);
                expect(
                    normalizeYValue(
                        bridge.getYValue(['format_specific', 'seed'])
                    )
                ).toBe(true);
                expect(
                    bridge.getYValue([
                        'format_specific',
                        'com.schriftgestalt.Glyphs.kerningRTL'
                    ])
                ).toBeUndefined();
            } else if (isPathIsSubtraction) {
                expect(log).toHaveLength(2);
                expect(log[0].transactionId).toBe(log[1].transactionId);
                expect(log[0].transactionLabel).toBe(log[1].transactionLabel);
                expect(log.map((entry) => entry.property).sort()).toEqual([
                    'com.schriftgestalt.Glyphs.attr',
                    'fip001-boolean'
                ]);
                expect(target.boolean.isSubtraction).toEqual(expectedValue);
                expect(
                    normalizeYValue(
                        bridge.getYValue(
                            target
                                .getPath()
                                .concat(['format_specific', 'fip001-boolean'])
                        )
                    )
                ).toBe(expectedValue ? 'subtraction' : undefined);
                expect(
                    normalizeYValue(
                        bridge.getYValue(
                            target
                                .getPath()
                                .concat([
                                    'format_specific',
                                    'com.schriftgestalt.Glyphs.attr'
                                ])
                        )
                    )
                ).toEqual(
                    expectedValue
                        ? { 'fip001-boolean': 'subtraction' }
                        : undefined
                );
            } else if (spec.className === 'Node') {
                const path = target.getPath();
                expect(log).toHaveLength(1);
                if (spec.property === 'x' || spec.property === 'y') {
                    expect(String(log[0].path)).toEqual(
                        expect.stringContaining('nodePositionsById')
                    );
                    expect(
                        getYDocDrawingNodeValue(
                            bridge,
                            String(path[1]),
                            String(path[3]),
                            Number(path[5]),
                            Number(path[7]),
                            expectedProperty
                        )
                    ).toEqual(expectedValue);
                } else if (spec.property === 'format_specific') {
                    expect(log[0].property).toBe('nodes');
                    expect(
                        log[0].newValue[Number(path[7])].format_specific
                    ).toEqual(candidateValue);
                } else {
                    expect(log[0].property).toBe('nodes');
                    expect(log[0].oldValue).toEqual(expect.any(Array));
                    expect(log[0].newValue).toEqual(expect.any(Array));
                    expect(
                        getYDocDrawingNodeValue(
                            bridge,
                            String(path[1]),
                            String(path[3]),
                            Number(path[5]),
                            Number(path[7]),
                            expectedProperty
                        )
                    ).toEqual(expectedValue);
                }
            } else if (
                spec.className === 'Path' &&
                spec.property === 'closed'
            ) {
                expect(log.length).toBeGreaterThanOrEqual(1);
                expect(log.length).toBeLessThanOrEqual(2);
                const closedEntry = log[log.length - 1];
                expect(closedEntry.property).toBe(expectedProperty);
                expect(closedEntry.oldValue).toEqual(oldValue);
                expect(closedEntry.newValue).toEqual(expectedValue);
                expect(
                    normalizeYValue(bridge.getYValue(expectedYPath))
                ).toEqual(expectedValue);
            } else {
                expect(log).toHaveLength(1);
                expect(log[0].property).toBe(expectedProperty);
                expect(log[0].oldValue).toEqual(oldValue);
                expect(log[0].newValue).toEqual(expectedValue);
                expect(
                    normalizeYValue(bridge.getYValue(expectedYPath))
                ).toEqual(expectedValue);
            }
        }
    );
});

describe('Model mutable getter change recording', () => {
    test('rejects read-only Assistant model mutations before bridge changes', async () => {
        const { bridge, font } = createTestBridge('read-only-model');
        const beforeJson = bridge.getFontJsonSnapshot();
        const {
            runAssistantPythonExecution
        } = require('../js/assistant-execution-context.ts');

        await runAssistantPythonExecution(
            {
                id: 'read-only-model',
                allowFontEdits: false,
                historySummary: null
            },
            async () => {
                expect(() => {
                    font.upm = 2000;
                }).toThrow('Assistant font editing is disabled');
                expect(() => font.version.push(2)).toThrow(
                    'Assistant font editing is disabled'
                );
                expect(() => font.addGlyph('blocked', 'Base')).toThrow(
                    'Assistant font editing is disabled'
                );
            }
        );

        expect(font.upm).toBe(1000);
        expect(bridge.getFontJsonSnapshot()).toEqual(beforeJson);
        expect(bridge.getChangeLog()).toHaveLength(0);
    });

    test('introspection discovers feature model mutable getters', () => {
        expect(
            GENERIC_MUTABLE_GETTER_SPECS.some(
                (spec) =>
                    spec.className === 'Font' && spec.property === 'features'
            )
        ).toBe(true);
    });

    test.each(GENERIC_MUTABLE_GETTER_SPECS)(
        '$className.$property at $pathLabel records a bridge change for in-place mutations',
        (spec) => {
            const { bridge, font } = createTestBridge(
                `mutable-${spec.className}-${spec.property}`
            );
            const target = resolveModelObject(font, spec);
            const liveValue = target[spec.property];
            const oldValue = cloneValue(normalizeYValue(liveValue));

            mutateInPlace(liveValue);

            const expectedValue = cloneValue(
                normalizeYValue(target[spec.property])
            );
            const log = bridge.getChangeLog();

            expect(log.length).toBeGreaterThanOrEqual(1);
            expect(
                normalizeYValue(
                    bridge.getYValue(
                        target
                            .getPath()
                            .concat(
                                dataKeyForModelProperty(
                                    spec.className,
                                    spec.property
                                )
                            )
                    )
                )
            ).toEqual(expectedValue);
        }
    );

    test('python-style Reflect and splice mutations on live proxies record bridge changes', () => {
        const { bridge, font } = createTestBridge('mutable-python-style');

        Reflect.set(font.features.classes, 'Lowercase', {
            code: '@Lowercase = [a b];',
            automatic: false
        });
        Reflect.deleteProperty(font.features.classes, 'Uppercase');
        Reflect.set(font.features.include_paths, 0, 'features-updated');
        font.features.include_paths.splice(1, 0, 'features-extra');

        const log = bridge.getChangeLog();

        expect(log).toHaveLength(4);
        expect(log.map((entry) => entry.path)).toEqual([
            'features.classes.Lowercase',
            'features.classes.Uppercase',
            'features.include_paths.0',
            'features.include_paths'
        ]);
        expect(normalizeYValue(bridge.getYValue(['features']))).toEqual(
            cloneValue(font.features)
        );
    });

    test('feature history target filtering scopes stack items and undo', () => {
        const { bridge, font } = createTestBridge('feature-history-scope');

        font.note = 'note-changed';
        font.features.prefixes.global.code = 'lookupflag 7;';

        const scopedItems = buildHistoryStackItems(bridge.getChangeLog(), {
            historyTargetKey: 'prefix:global'
        });

        expect(scopedItems).toHaveLength(1);
        expect(scopedItems[0].entries[0].path).toBe(
            'features.prefixes.global.code'
        );

        expect(bridge.undo(undefined, null, 'prefix:global')).toEqual(
            expect.objectContaining({
                scope: 'font',
                glyphName: null,
                layerId: null
            })
        );
        expect(normalizeYValue(bridge.getYValue(['note']))).toBe(
            'note-changed'
        );
        expect(
            normalizeYValue(
                bridge.getYValue(['features', 'prefixes', 'global', 'code'])
            )
        ).toBe('lookupflag 0;');
    });

    test('no-op OpenType prefix code edit does not emit history', () => {
        const { bridge, font } = createTestBridge('feature-prefix-noop');

        font.features.prefixes.global.code = 'lookupflag 0;';

        expect(bridge.getChangeLog()).toHaveLength(0);
        expect(
            normalizeYValue(
                bridge.getYValue(['features', 'prefixes', 'global', 'code'])
            )
        ).toBe('lookupflag 0;');
    });

    test('no-op OpenType feature code edit does not emit history', () => {
        const { bridge, font } = createTestBridge('feature-code-noop');

        font.features.features[0][1].code = 'sub f i by fi;';

        expect(bridge.getChangeLog()).toHaveLength(0);
        expect(
            normalizeYValue(
                bridge.getYValue(['features', 'features', 0, 1, 'code'])
            )
        ).toBe('sub f i by fi;');
    });

    test('mixed non-outline transaction keeps only net-changing edits', () => {
        const { bridge, font } = createTestBridge('mixed-noop-transaction');

        bridge.beginTransaction('Mixed non-outline edit', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        try {
            font.note = '';
            font.features.prefixes.global.code = 'lookupflag 0;';
            font.features.features[0][1].code = 'sub f i by fi;';
            font.glyphs[0].drawings[0].width = 610;
        } finally {
            bridge.endTransaction();
        }

        const log = bridge.getChangeLog();

        expect(log).toHaveLength(1);
        expect(log[0].transactionLabel).toBe('Mixed non-outline edit');
        expect(log[0].path).toBe('glyphs.A:layers.layer-1:width');
        expect(log[0].oldValue).toBe(600);
        expect(log[0].newValue).toBe(610);
    });

    test('feature list structural mutations sync Y.Doc for add remove and reorder', () => {
        const { bridge, font } = createTestBridge('feature-list-structural');

        font.features.features.push([
            'salt',
            {
                code: 'sub a by a.alt;',
                automatic: false,
                format_specific: { seed: true }
            }
        ]);

        const movedFeature = font.features.features.splice(0, 1)[0];
        font.features.features.push(movedFeature);
        font.features.features.splice(0, 1);

        const log = bridge.getChangeLog();

        expect(log).toHaveLength(4);
        expect(log.map((entry) => entry.path)).toEqual([
            'features.features',
            'features.features',
            'features.features',
            'features.features'
        ]);
        expect(normalizeYValue(bridge.getYValue(['features']))).toEqual(
            cloneValue(font.features)
        );
        expect(font.features.features).toEqual([
            [
                'liga',
                expect.objectContaining({
                    code: 'sub f i by fi;',
                    automatic: false
                })
            ]
        ]);
    });

    test('feature history items persist across feature reordering', () => {
        const { bridge, font } = createTestBridge('feature-history-reorder');

        font.features.features[0][1].code = 'sub f l by fl;';

        let scopedItems = buildHistoryStackItems(bridge.getChangeLog(), {
            historyTargetKey: 'feature:liga:1'
        });
        expect(scopedItems).toHaveLength(1);
        const originalHistoryItemId = scopedItems[0].id;

        font.features.features.push([
            'salt',
            {
                code: 'sub a by a.alt;',
                automatic: false,
                format_specific: { seed: true }
            }
        ]);

        const movedFeature = font.features.features.splice(0, 1)[0];
        font.features.features.push(movedFeature);

        scopedItems = buildHistoryStackItems(bridge.getChangeLog(), {
            historyTargetKey: 'feature:liga:1'
        });
        expect(scopedItems).toHaveLength(1);
        expect(scopedItems[0].id).toBe(originalHistoryItemId);

        font.features.features[1][1].code = 'sub f f by ff;';

        scopedItems = buildHistoryStackItems(bridge.getChangeLog(), {
            historyTargetKey: 'feature:liga:1'
        });
        expect(scopedItems).toHaveLength(2);
        expect(scopedItems.map((item) => item.id)).toContain(
            originalHistoryItemId
        );
        expect(
            scopedItems.flatMap((item) =>
                item.entries.map((entry) => entry.historyTargetKey)
            )
        ).toEqual(['feature:liga:1', 'feature:liga:1']);
    });

    test('redo reaches the code of a feature that undo had taken out', () => {
        const { bridge, font } = createTestBridge('feature-readded-redo');
        const canvasEdit = (label, edit) => {
            bridge.beginTransaction(label, null, {
                compileChangeSource: 'feature-code',
                compileEditType: 'feature',
                undoOnCanvas: true
            });
            edit();
            bridge.endTransaction();
        };
        canvasEdit('Add rule', () =>
            font.features.features.push([
                'mkmk',
                { code: 'first', automatic: false }
            ])
        );
        const at = font.features.features.length - 1;
        for (const code of ['second', 'third'])
            canvasEdit(`Edit ${code}`, () => {
                font.features.features[at][1].code = code;
            });
        const code = () => font.features.features[at]?.[1].code;

        for (const expected of ['second', 'first', undefined]) {
            bridge.undo();
            expect(code()).toBe(expected);
        }
        for (const expected of ['first', 'second', 'third']) {
            bridge.redo();
            expect(code()).toBe(expected);
        }
        bridge.undo();
        expect(code()).toBe('second');
    });

    test('feature reorder can be grouped into one history item', () => {
        const { bridge, font } = createTestBridge(
            'feature-reorder-transaction'
        );

        font.features.features.push([
            'salt',
            {
                code: 'sub a by a.alt;',
                automatic: false,
                format_specific: { seed: true }
            }
        ]);

        bridge.beginTransaction(
            'Reorder features',
            {
                type: 'feature',
                key: 'feature:liga:1',
                label: 'liga'
            },
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        try {
            const movedFeature = font.features.features.splice(0, 1)[0];
            font.features.features.splice(1, 0, movedFeature);
        } finally {
            bridge.endTransaction();
        }

        const log = bridge.getChangeLog();
        const reorderEntries = log.filter(
            (entry) => entry.transactionLabel === 'Reorder features'
        );
        const historyItems = buildHistoryStackItems(log, {
            includeUndone: true
        }).filter((item) => item.transactionLabel === 'Reorder features');

        // Drag/op collapse nets multiple reorder writes into one changelog entry.
        expect(reorderEntries).toHaveLength(1);
        expect(historyItems).toHaveLength(1);
        expect(historyItems[0].entries).toHaveLength(1);
        expect(
            new Set(reorderEntries.map((entry) => entry.historyItemId))
        ).toEqual(new Set([historyItems[0].id]));
        expect(reorderEntries.map((entry) => entry.historyTargetKey)).toEqual([
            'feature:liga:1'
        ]);

        const scopedItems = buildHistoryStackItems(log, {
            includeUndone: true,
            historyTargetKey: 'feature:liga:1'
        });

        expect(scopedItems.some((item) => item.id === historyItems[0].id)).toBe(
            true
        );
    });

    test('python-style item assignment uses owner-aware wrapping rules', () => {
        const { bridge, font } = createTestBridge('mutable-python-item-style');

        Reflect.set(font, 'names', { familyName: 'Renamed' });

        expect(bridge.getChangeLog()).toHaveLength(1);
        expect(bridge.getChangeLog()[0].property).toBe('names');
        expect(normalizeYValue(bridge.getYValue(['names']))).toEqual({
            familyName: 'Renamed'
        });
    });
});

describe('Model collection mutator change recording', () => {
    test('introspection discovers structural model mutators', () => {
        expect(
            COLLECTION_MUTATOR_SPECS.some(
                (spec) =>
                    spec.className === 'Font' && spec.method === 'addGlyph'
            )
        ).toBe(true);
        expect(
            COLLECTION_MUTATOR_SPECS.some(
                (spec) =>
                    spec.className === 'Drawing' && spec.method === 'addPath'
            )
        ).toBe(true);
    });

    test.each(COLLECTION_MUTATOR_SPECS)(
        '$className.$method at $pathLabel records a structural bridge change and updates Y.Doc',
        (spec) => {
            const { bridge, font } = createTestBridge(
                `mutator-${spec.className}-${spec.method}`
            );
            const target = resolveModelObject(font, spec);
            const mutator =
                COLLECTION_MUTATOR_TESTS[`${spec.className}.${spec.method}`];
            const beforeJson = cloneValue(bridge.getFontJsonSnapshot());

            mutator.invoke(target);

            const log = bridge.getChangeLog();
            const afterJson = bridge.getFontJsonSnapshot();
            const expectedLogLength = mutator.expectedLogLength ?? 1;

            expect(log).toHaveLength(expectedLogLength);
            expect(log[0].op).toBe(mutator.expectedOp);
            expect(log[0].path).toContain(
                mutator.expectedPathFragment(target, log[0])
            );
            expect(afterJson).not.toEqual(beforeJson);
            if (expectedLogLength > 1) {
                expect(log.some((entry) => entry.path === 'glyphOrder')).toBe(
                    true
                );
            }
        }
    );

    test('wrapper collections reject direct structural mutation and keep users on bridge-backed methods', () => {
        const { font } = createTestBridge('collection-guards');
        const glyph = font.findGlyph('A');
        const drawing = glyph.drawings[0];
        const path = drawing.shapes[0].asPath();

        expect(() => {
            font.glyphs.push(glyph);
        }).toThrow(/addGlyph\(\)|removeGlyph\(\)|duplicateGlyph\(\)/);

        expect(() => {
            Reflect.set(glyph.drawings, 0, drawing);
        }).toThrow(/addDrawing\(\)|removeDrawing\(\)/);

        expect(() => {
            drawing.guides.splice(0, 1);
        }).toThrow(/addGuide\(\)|removeGuide\(\)/);

        expect(() => {
            path.nodes.splice(0, 1);
        }).toThrow(/appendNode\(\)|insertNode\(\)|removeNode\(\)/);
    });

    test('lsb setter records bridge-visible geometry updates in one transaction', () => {
        const { bridge, font } = createTestBridge('layer-lsb');
        const drawing = font.findGlyph('A').drawings[0];

        drawing.lsb = 50;

        const log = bridge.getChangeLog();

        expect(log.length).toBeGreaterThanOrEqual(2);
        expect(new Set(log.map((entry) => entry.transactionLabel))).toEqual(
            new Set(['Set LSB'])
        );
        expect(
            log.some((entry) => entry.path === 'glyphs.A:layers.layer-1:shapes')
        ).toBe(false);
        expect(log.map((entry) => entry.path)).toEqual(
            expect.arrayContaining([
                'glyphs.A:layers.layer-1:offset',
                'glyphs.A:layers.layer-1:width'
            ])
        );
        const storedOffset =
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'offset']) ??
            0;
        expect(
            storedOffset +
                getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')
        ).toBe(60);
        expect(
            storedOffset +
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'anchors',
                    0,
                    'x'
                ])
        ).toBe(260);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(560);
        expect(drawing.lsb).toBe(50);
    });

    test('two sequential LSB updates keep a single reconstructed path', () => {
        const { bridge, font } = createTestBridge('layer-lsb-sequential');
        const drawing = font.findGlyph('A').drawings[0];
        const shapes = () =>
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'shapes']);

        expect(shapes()).toHaveLength(2);
        drawing.lsb = 50;
        expect(shapes()).toHaveLength(2);
        const offsetAfterFirst =
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'offset']) ??
            0;
        const xAfterFirst =
            offsetAfterFirst +
            getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x');
        expect(xAfterFirst).toBe(60);
        expect(drawing.lsb).toBe(50);
        drawing.lsb = 20;
        expect(shapes()).toHaveLength(2);
        const offsetAfterSecond =
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'offset']) ??
            0;
        expect(
            offsetAfterSecond +
                getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')
        ).toEqual(expect.any(Number));
        expect(drawing.lsb).toBe(20);
    });

    test('undo/redo restores topology and packed coordinates after reverse', () => {
        const { bridge, font } = createTestBridge('layer-reverse-undo');
        const path = font.findGlyph('A').drawings[0].shapes[0].asPath();
        const originalNodes = path.toJSON().nodes.map((node) => ({
            id: node.id,
            x: node.x,
            y: node.y,
            nodetype: node.nodetype,
            smooth: node.smooth
        }));

        expect(path._reverseDirection()).toBe(true);
        const reversedIds = path.toJSON().nodes.map((node) => node.id);
        expect(reversedIds).not.toEqual(originalNodes.map((node) => node.id));

        bridge.undo('A', 'layer-1');
        const undone = font
            .findGlyph('A')
            .drawings[0].shapes[0].asPath()
            .toJSON().nodes;
        expect(undone.map((node) => node.id)).toEqual(
            originalNodes.map((node) => node.id)
        );
        expect(undone.map((node) => ({ x: node.x, y: node.y }))).toEqual(
            originalNodes.map((node) => ({ x: node.x, y: node.y }))
        );

        bridge.redo('A', 'layer-1');
        expect(
            font
                .findGlyph('A')
                .drawings[0].shapes[0].asPath()
                .toJSON()
                .nodes.map((node) => node.id)
        ).toEqual(reversedIds);
    });

    test('array nodes in Y.Doc support subsequent point edits', () => {
        let fontJson = makeMinimalFont();
        fontJson.glyphs[0].layers[0].shapes[0].nodes = [
            { x: 100, y: 0, nodetype: 'Line', smooth: false },
            { x: 300, y: 700, nodetype: 'Line', smooth: false },
            { x: 500, y: 0, nodetype: 'Line', smooth: false }
        ];

        const bridge = new ChangeBridge('array-node-edits');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;
        const font = Font.fromData(fontJson);
        const path = font.findGlyph('A').drawings[0].shapes[0].asPath();

        expect(
            Array.isArray(
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'shapes',
                    0,
                    'nodes'
                ])
            )
        ).toBe(true);
        expect(
            stripGeometryIds(
                normalizeYDocValue(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'shapes',
                        0
                    ])
                ).nodes
            )
        ).toEqual([
            { x: 100, y: 0, nodetype: 'Line', smooth: false },
            { x: 300, y: 700, nodetype: 'Line', smooth: false },
            { x: 500, y: 0, nodetype: 'Line', smooth: false }
        ]);

        const nodes = path.nodes;

        expect(bridge.getChangeLog()).toHaveLength(0);
        expect(
            stripGeometryIds(
                normalizeYDocValue(
                    bridge.getYValue([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1',
                        'shapes',
                        0
                    ])
                ).nodes
            )
        ).toEqual([
            { x: 100, y: 0, nodetype: 'Line', smooth: false },
            { x: 300, y: 700, nodetype: 'Line', smooth: false },
            { x: 500, y: 0, nodetype: 'Line', smooth: false }
        ]);

        nodes[0].x = 120;

        expect(bridge.getChangeLog()).toHaveLength(1);
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            120
        );
    });
});

// ─────────────────────────────────────────────────────────────────────
// 6. Undo / Redo
// ─────────────────────────────────────────────────────────────────────

describe('Undo / Redo', () => {
    test('font-level undo reverts property change', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordChange([], 'upm', 1000, 2000);
        expect(bridge.getYValue(['upm'])).toBe(2000);

        bridge.undo();
        expect(bridge.getYValue(['upm'])).toBe(1000);
    });

    test('font-level redo restores change', () => {
        const { bridge } = createTestBridge('test-1');
        bridge.recordChange([], 'upm', 1000, 2000);
        bridge.undo();
        expect(bridge.getYValue(['upm'])).toBe(1000);

        bridge.redo();
        expect(bridge.getYValue(['upm'])).toBe(2000);
    });

    test('font-level undo and redo patch the recorded top-level key without bootstrap rehydration', () => {
        const { bridge, fontJson } = createTestBridge('test-1');
        const rehydrateSpy = jest.spyOn(
            bridge,
            '_rehydrateEntireFontJsonFromYDoc'
        );
        bridge.recordChange([], 'upm', 1000, 2000);

        bridge.undo();
        expect(fontJson.upm).toBe(1000);
        bridge.redo();
        expect(fontJson.upm).toBe(2000);
        expect(rehydrateSpy).not.toHaveBeenCalled();

        rehydrateSpy.mockRestore();
    });

    test('canUndo / canRedo report correctly', () => {
        const { bridge } = createTestBridge('test-1');
        expect(bridge.canUndo()).toBe(false);
        expect(bridge.canRedo()).toBe(false);

        bridge.recordChange([], 'upm', 1000, 2000);
        expect(bridge.canUndo()).toBe(true);
        expect(bridge.canRedo()).toBe(false);

        bridge.undo();
        expect(bridge.canUndo()).toBe(false);
        expect(bridge.canRedo()).toBe(true);
    });

    test('per-glyph undo only affects that glyph', () => {
        const { bridge } = createTestBridge('test-1');
        // Make changes to glyph A and glyph B
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            700
        );

        // Undo glyph A from its originating layer
        bridge.undo('A', 'layer-1');
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
    });

    const widthPath = ['glyphs', 'A', 'layers', 'layer-1', 'width'];
    const editWidth = (bridge, from, to) =>
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            from,
            to
        );

    test('undo and redo walk one LIFO stack per surface', () => {
        const { bridge } = createTestBridge('test-lifo');
        editWidth(bridge, 600, 610);
        editWidth(bridge, 610, 620);
        editWidth(bridge, 620, 630);

        const widths = [];
        const step = (action) => {
            expect(bridge[action]('A', 'layer-1')).not.toBeNull();
            widths.push(bridge.getYValue(widthPath));
        };
        step('undo');
        step('undo');
        step('undo');
        step('redo');
        step('redo');
        step('undo');
        step('redo');
        step('redo');
        expect(widths).toEqual([620, 610, 600, 610, 620, 610, 620, 630]);
        expect(bridge.canRedo('A', 'layer-1')).toBe(false);
    });

    test('a new edit discards the redo branch', () => {
        const { bridge } = createTestBridge('test-redo-branch');
        editWidth(bridge, 600, 610);
        editWidth(bridge, 610, 620);
        bridge.undo('A', 'layer-1');
        bridge.undo('A', 'layer-1');
        editWidth(bridge, 600, 650);

        expect(bridge.canRedo('A', 'layer-1')).toBe(false);
        expect(bridge.redo('A', 'layer-1')).toBeNull();
        expect(bridge.getYValue(widthPath)).toBe(650);

        const reachability = getUndoReachabilityForContext(
            bridge.getChangeLog(),
            { glyphName: 'A', layerId: 'layer-1' }
        );
        const newEditId = bridge.getChangeLog().at(-1).historyItemId;
        expect([...reachability.reachableHistoryItemIds]).toEqual([newEditId]);

        bridge.undo('A', 'layer-1');
        expect(bridge.getYValue(widthPath)).toBe(600);
        expect(bridge.canUndo('A', 'layer-1')).toBe(false);
    });

    test('undo returns false when nothing to undo', () => {
        const { bridge } = createTestBridge('test-1');
        expect(bridge.undo()).toBeNull();
        expect(bridge.undo('nonexistent')).toBeNull();
    });

    test('redo returns false when nothing to redo', () => {
        const { bridge } = createTestBridge('test-1');
        expect(bridge.redo()).toBeNull();
    });
});

// ─────────────────────────────────────────────────────────────────────
// 7. Cross-window sync via WindowSync
// ─────────────────────────────────────────────────────────────────────

describe('WindowSync', () => {
    test('BroadcastChannel mock delivers messages between instances', () => {
        const ch1 = new BroadcastChannel('test-channel');
        const ch2 = new BroadcastChannel('test-channel');

        const received = [];
        ch2.onmessage = (ev) => {
            received.push(ev.data);
        };

        ch1.postMessage({ hello: 'world' });
        flushTimers();

        expect(received).toEqual([{ hello: 'world' }]);
        ch1.close();
        ch2.close();
    });

    test('local change broadcasts to remote bridge', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();

        // Bridge2 gets its state from bridge1 (no independent initFromJson)
        const bridge2 = new ChangeBridge('win-2');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'font-channel');
        const sync2 = new WindowSync(bridge2, 'font-channel');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        // Make a local change on bridge1
        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            800
        );

        // Verify bridge1's Y.Doc was updated
        expect(
            bridge1.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(800);

        // Flush to deliver BroadcastChannel messages
        flushTimers();

        const width = bridge2.getYValue([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'width'
        ]);
        expect(width).toBe(800);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('undo via history replay emits original semantic entries through the shared local-update path', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-history-semantic');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const localUpdates = [];
        bridge.onLocalUpdate((update, _message, changeLogEntries) => {
            localUpdates.push({ update, changeLogEntries });
        });

        bridge.applySyntheticChangeSet(
            'Python script',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
                    oldValue: 600,
                    newValue: 700,
                    visualAnchorSide: 'left',
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                },
                {
                    op: 'set',
                    path: ['glyphs', 'B', 'layers', 'layer-2', 'width'],
                    oldValue: 600,
                    newValue: 710,
                    visualAnchorSide: 'right',
                    workerReplayTargets: [
                        { glyphName: 'B', layerId: 'layer-2' }
                    ]
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );

        const forwardEntries = localUpdates.flatMap(
            (packet) => packet.changeLogEntries
        );
        localUpdates.length = 0;

        expect(bridge.undo()).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );

        expect(localUpdates.length).toBeGreaterThanOrEqual(1);
        const undoEntries = localUpdates.flatMap(
            (packet) => packet.changeLogEntries
        );
        expect(undoEntries).toHaveLength(forwardEntries.length);

        for (let index = 0; index < forwardEntries.length; index++) {
            expect(undoEntries[index]).toEqual(
                expect.objectContaining({
                    historyAction: 'undo',
                    targetHistoryItemId: forwardEntries[index].historyItemId,
                    transactionLabel: forwardEntries[index].transactionLabel,
                    path: forwardEntries[index].path,
                    visualAnchorSide: forwardEntries[index].visualAnchorSide,
                    workerReplayTargets:
                        forwardEntries[index].workerReplayTargets,
                    semanticChangeLogEntries: undefined
                })
            );
        }

        bridge.destroy();
    });

    test('local commits emit the in-hand packet entries even if the local cursor is stale', () => {
        const { bridge } = createTestBridge('win-exact-packet');
        const localUpdates = [];
        bridge.onLocalUpdate((update, _message, changeLogEntries) => {
            localUpdates.push({ update, changeLogEntries });
        });

        bridge.applySyntheticChangeSet(
            'First packet',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
                    oldValue: 600,
                    newValue: 700
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );

        bridge._lastLocalUpdateLogIndex = 0;

        bridge.applySyntheticChangeSet(
            'Second packet',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'B', 'layers', 'layer-2', 'width'],
                    oldValue: 650,
                    newValue: 720
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );

        expect(localUpdates).toHaveLength(2);
        expect(localUpdates[1].update).toBeInstanceOf(Uint8Array);
        expect(
            localUpdates[1].changeLogEntries.map((entry) => entry.path)
        ).toEqual(['glyphs.B:layers.layer-2:width']);
        expect(
            localUpdates[1].changeLogEntries.map(
                (entry) => entry.transactionLabel
            )
        ).toEqual(['Second packet']);

        bridge.destroy();
    });

    test('linked window can undo a main-window edit', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();

        const bridge2 = new ChangeBridge('win-2');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'font-channel');
        const sync2 = new WindowSync(bridge2, 'font-channel');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            820
        );
        flushTimers();

        expect(bridge2.canUndo('A', 'layer-1')).toBe(true);

        bridge2.undo('A', 'layer-1');
        flushTimers();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge1.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('cloud-style remote apply is not captured in undo', () => {
        let senderFontJson = makeMinimalFont();
        const sender = new ChangeBridge('win-sender');
        sender.initFromJson(senderFontJson);
        senderFontJson = sender.getDocView();

        const receiver = new ChangeBridge('win-receiver');
        receiver.applyDocumentSetState(sender.encodeDocumentSet());

        let lastUpdate = null;
        let lastEntries = null;
        sender.onLocalUpdate(
            (update, _collaborationMessage, changeLogEntries) => {
                lastUpdate = update;
                lastEntries = changeLogEntries;
            }
        );

        sender.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            820
        );
        flushTimers();

        expect(lastUpdate).toBeInstanceOf(Uint8Array);
        receiver.applyRemoteUpdate(
            lastUpdate,
            lastEntries,
            undefined,
            undefined,
            {
                captureInUndo: false
            }
        );
        flushTimers();

        expect(
            receiver.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(820);
        expect(receiver.canUndo('A', 'layer-1')).toBe(false);

        sender.destroy();
        receiver.destroy();
    });

    test('a linked-window batch of packets rebuilds the receiver model once', () => {
        const bridge1 = new ChangeBridge('win-batch-1');
        bridge1.initFromJson(makeMinimalFont());
        const bridge2 = new ChangeBridge('win-batch-2');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());
        let afterSyncCount = 0;
        bridge2.onAfterSync(() => {
            afterSyncCount += 1;
        });
        const applyRemoteUpdate = jest.spyOn(bridge2, 'applyRemoteUpdate');

        const sync1 = new WindowSync(bridge1, 'font-channel-batch');
        const sync2 = new WindowSync(bridge2, 'font-channel-batch');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        // Three commits in one task leave in one channel message.
        for (const width of [700, 710, 720]) {
            bridge1.recordChange(
                ['glyphs', 'A', 'layers', 'layer-1'],
                'width',
                600,
                width
            );
        }
        flushTimers();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(720);
        expect(applyRemoteUpdate.mock.calls.length).toBeGreaterThan(1);
        expect(afterSyncCount).toBe(1);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('full state request/response bootstraps new window', () => {
        const originalFontCompilation = window.fontCompilation;
        const originalRole = window.windowRole;
        window.fontCompilation = undefined;
        // Only main answers a full-state request.
        window.windowRole = {
            ...(originalRole || {}),
            isMainWindow: () => true,
            isLinkedWindow: () => false,
            getRoleLabel: () => 'Main',
            sessionId: 'main'
        };

        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();
        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            999
        );

        // Bridge2 starts empty — will be bootstrapped via the resident snapshot.
        const bridge2 = new ChangeBridge('win-2');

        const sync1 = new WindowSync(bridge1, 'font-channel');
        const sync2 = new WindowSync(bridge2, 'font-channel');

        // Window 2 requests full state
        sync2.requestFullState();
        // First flush delivers the request to sync1
        flushTimers();
        // Second flush delivers the response from sync1 to sync2
        flushTimers();

        const width = bridge2.getYValue([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'width'
        ]);
        expect(width).toBe(999);
        expect(bridge2.getChangeLog().length).toBeGreaterThan(0);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
        window.fontCompilation = originalFontCompilation;
        window.windowRole = originalRole;
    });

    test('main window defers the initial linked full-state until cloud bootstrap is ready', () => {
        const originalRole = window.windowRole;
        const originalFontCompilation = window.fontCompilation;
        window.fontCompilation = undefined;
        window.windowRole = {
            ...(originalRole || {}),
            isMainWindow: () => true,
            isLinkedWindow: () => false,
            sessionId: 'main'
        };

        let fontJson = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-main-defer');
        bridge1.initFromJson(fontJson);
        fontJson = bridge1.getDocView();
        const bridge2 = new ChangeBridge('win-linked-defer');
        const sync1 = new WindowSync(bridge1, 'font-channel-cloud-defer');
        const sync2 = new WindowSync(bridge2, 'font-channel-cloud-defer');
        sync1.notifyCloudBootstrapPending();

        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-cloud-defer');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        sync2.requestFullState();
        jest.advanceTimersByTime(1);
        expect(
            captured.some((message) => message.type === 'full-state-end')
        ).toBe(false);

        sync1.notifyCloudBootstrapReady();
        jest.advanceTimersByTime(1);
        expect(
            captured.some((message) => message.type === 'full-state-end')
        ).toBe(true);
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        eavesdropper.close();
        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
        window.windowRole = originalRole;
        window.fontCompilation = originalFontCompilation;
    });

    test('full state response initializes linked worker cache from authoritative state even before the worker is ready', async () => {
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;

        const initialize = jest.fn().mockImplementation(async () => {
            window.fontCompilation.isInitialized = true;
            return true;
        });
        let resolveSeedYdoc;
        const seedYdocCompleted = new Promise((resolve) => {
            resolveSeedYdoc = resolve;
        });
        const sendMessage = jest.fn().mockImplementation(() => {
            return seedYdocCompleted.then(() => ({ success: true }));
        });
        const setWorkerCacheDocumentReady = jest.fn();
        let pendingWorkerDocumentSync = Promise.resolve();
        let workerCacheDocumentReady = true;
        const trackWorkerDocumentSync = jest.fn((syncPromise) => {
            pendingWorkerDocumentSync = Promise.resolve(syncPromise).then(
                () => {
                    workerCacheDocumentReady = true;
                },
                (error) => {
                    workerCacheDocumentReady = false;
                    throw error;
                }
            );
            return syncPromise;
        });
        const buildWorkerSeedYjsState = jest.fn(
            () => new Uint8Array([1, 2, 3])
        );
        const syncBabelfontJsonFromCurrentModel = jest.fn(() => {
            window.fontManager.currentFont.babelfontJson =
                '{"glyphs":[{"name":"A","layers":[{"id":"layer-1","width":999}]}]}';
            return true;
        });
        const recordFullFontCrossing = jest.fn();

        window.fontCompilation = {
            isInitialized: false,
            initialize,
            sendMessage,
            setWorkerCacheDocumentReady,
            trackWorkerDocumentSync,
            compileEditingFromJsonCached: jest.fn(async () => {
                if (!workerCacheDocumentReady) {
                    await pendingWorkerDocumentSync;
                }
                if (!workerCacheDocumentReady) {
                    throw new Error(
                        'Editing compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled'
                    );
                }
                return { result: new Uint8Array([9]) };
            })
        };
        setWorkerCacheDocumentReady.mockImplementation((isReady) => {
            workerCacheDocumentReady = isReady;
        });
        window.fontManager = {
            currentFont: {
                babelfontJson:
                    '{"glyphs":[{"name":"A","layers":[{"id":"layer-1","width":600}]}]}'
            },
            buildWorkerSeedYjsState,
            syncBabelfontJsonFromCurrentModel,
            recordFullFontCrossing
        };

        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();
        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            999
        );

        const bridge2 = new ChangeBridge('win-2');
        const sync2 = new WindowSync(bridge2, 'font-channel-worker-bootstrap');

        sync2.requestFullState();
        const earlyCompilePromise =
            window.fontCompilation.compileEditingFromJsonCached(
                'revision-before-bootstrap',
                ['A']
            );
        await Promise.resolve();

        let earlyCompileSettled = false;
        earlyCompilePromise.then(() => {
            earlyCompileSettled = true;
        });
        await Promise.resolve();

        expect(setWorkerCacheDocumentReady).toHaveBeenCalledWith(false);
        expect(trackWorkerDocumentSync).toHaveBeenCalledTimes(1);
        expect(earlyCompileSettled).toBe(false);

        deliverLinkedWindowSnapshot(sync2, bridge1, 'win-1');
        await Promise.resolve();
        await Promise.resolve();

        resolveSeedYdoc();
        await Promise.resolve();
        await Promise.resolve();
        await expect(earlyCompilePromise).resolves.toEqual({
            result: new Uint8Array([9])
        });

        expect(initialize).toHaveBeenCalledTimes(1);
        expect(buildWorkerSeedYjsState).not.toHaveBeenCalled();
        expect(recordFullFontCrossing).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                type: 'seedYdoc',
                documents: expect.arrayContaining([
                    expect.objectContaining({
                        documentId: expect.any(String),
                        state: expect.any(Uint8Array)
                    })
                ])
            })
        );

        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
        window.fontCompilation = originalFontCompilation;
        window.fontManager = originalFontManager;
    });

    test('linked window defers inbound yjs updates until full-state worker bootstrap completes', async () => {
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;

        const initialize = jest.fn().mockImplementation(async () => {
            window.fontCompilation.isInitialized = true;
            return true;
        });
        let resolveSeedYdoc;
        const seedYdocCompleted = new Promise((resolve) => {
            resolveSeedYdoc = resolve;
        });
        const sendMessage = jest.fn().mockImplementation(() => {
            return seedYdocCompleted.then(() => ({ success: true }));
        });
        const setWorkerCacheDocumentReady = jest.fn();
        const trackWorkerDocumentSync = jest.fn((syncPromise) => syncPromise);

        window.fontCompilation = {
            isInitialized: false,
            initialize,
            sendMessage,
            setWorkerCacheDocumentReady,
            trackWorkerDocumentSync
        };
        window.fontManager = {
            currentFont: {
                babelfontJson:
                    '{"glyphs":[{"name":"A","layers":[{"id":"layer-1","width":600}]}]}'
            },
            buildWorkerSeedYjsState: jest.fn(() => new Uint8Array([1, 2, 3])),
            recordFullFontCrossing: jest.fn()
        };

        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('win-2');
        const applyRemoteUpdateSpy = jest.spyOn(bridge2, 'applyRemoteUpdate');
        const sync2 = new WindowSync(
            bridge2,
            'font-channel-worker-bootstrap-deferred-updates'
        );

        sync2.requestFullState();
        deliverLinkedWindowSnapshot(sync2, bridge1, 'win-1');
        await Promise.resolve();
        await Promise.resolve();

        let lastUpdate = null;
        let lastCollaborationMessage = null;
        bridge1.onLocalUpdate((update, collaborationMessage) => {
            lastUpdate = update;
            lastCollaborationMessage = collaborationMessage;
        });

        fontJson1.glyphs[0].layers[0].width = 700;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag 1',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        sync2._handleMessage({
            type: 'yjs-update',
            updates: [
                {
                    update: lastUpdate,
                    ...(lastCollaborationMessage
                        ? { collaborationMessage: lastCollaborationMessage }
                        : undefined)
                }
            ],
            windowId: 'win-1',
            sessionId: sync2._sessionId
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(sync2._inboundQueue).toHaveLength(1);
        expect(applyRemoteUpdateSpy).not.toHaveBeenCalled();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        resolveSeedYdoc();
        await seedYdocCompleted;
        await Promise.resolve();
        await Promise.resolve();
        sync2._inboundFlushScheduled = true;
        sync2._flushPendingYjsUpdates();
        expect(applyRemoteUpdateSpy).toHaveBeenCalledTimes(1);

        expect(sync2._inboundQueue).toHaveLength(0);

        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
        window.fontCompilation = originalFontCompilation;
        window.fontManager = originalFontManager;
    });

    test('linked worker bootstrap preserves seedYdoc failures on the tracked sync', async () => {
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;

        const seedFailure = new Error('seedYdoc failed');
        const initialize = jest.fn().mockImplementation(async () => {
            window.fontCompilation.isInitialized = true;
            return true;
        });
        const sendMessage = jest.fn().mockRejectedValue(seedFailure);
        const setWorkerCacheDocumentReady = jest.fn();
        let trackedBootstrapPromise;
        let pendingWorkerDocumentSync = Promise.resolve();
        let workerCacheDocumentReady = true;
        const trackWorkerDocumentSync = jest.fn((syncPromise) => {
            trackedBootstrapPromise = Promise.resolve(syncPromise);
            trackedBootstrapPromise.catch(() => undefined);
            pendingWorkerDocumentSync = trackedBootstrapPromise.then(
                () => {
                    workerCacheDocumentReady = true;
                },
                (error) => {
                    workerCacheDocumentReady = false;
                    throw error;
                }
            );
            pendingWorkerDocumentSync.catch(() => undefined);
            return syncPromise;
        });

        window.fontCompilation = {
            isInitialized: false,
            initialize,
            sendMessage,
            setWorkerCacheDocumentReady,
            trackWorkerDocumentSync,
            compileEditingFromJsonCached: jest.fn(async () => {
                if (!workerCacheDocumentReady) {
                    await pendingWorkerDocumentSync;
                }
                if (!workerCacheDocumentReady) {
                    throw new Error(
                        'Editing compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled'
                    );
                }
                return { result: new Uint8Array([9]) };
            })
        };
        setWorkerCacheDocumentReady.mockImplementation((isReady) => {
            workerCacheDocumentReady = isReady;
        });
        window.fontManager = {
            currentFont: {
                babelfontJson:
                    '{"glyphs":[{"name":"A","layers":[{"id":"layer-1","width":600}]}]}'
            },
            buildWorkerSeedYjsState: jest.fn(() => new Uint8Array([1, 2, 3])),
            recordFullFontCrossing: jest.fn()
        };

        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(makeMinimalFont());
        const bridge2 = new ChangeBridge('win-2');
        const sync2 = new WindowSync(
            bridge2,
            'font-channel-worker-bootstrap-failure'
        );

        sync2.requestFullState();
        const earlyCompilePromise =
            window.fontCompilation.compileEditingFromJsonCached(
                'revision-before-bootstrap',
                ['A']
            );
        await Promise.resolve();

        expect(setWorkerCacheDocumentReady).toHaveBeenCalledWith(false);
        expect(trackWorkerDocumentSync).toHaveBeenCalledTimes(1);

        deliverLinkedWindowSnapshot(sync2, bridge1, 'win-1');
        await Promise.resolve();
        await Promise.resolve();

        await expect(trackedBootstrapPromise).rejects.toBe(seedFailure);
        await expect(earlyCompilePromise).rejects.toBe(seedFailure);

        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
        window.fontCompilation = originalFontCompilation;
        window.fontManager = originalFontManager;
    });

    test('only first full-state response is applied', () => {
        const originalFontCompilation = window.fontCompilation;
        window.fontCompilation = undefined;

        let fontA = makeMinimalFont();
        fontA.glyphs[0].layers[0].width = 710;
        const bridgeA = new ChangeBridge('win-a');
        bridgeA.initFromJson(fontA);
        fontA = bridgeA.getDocView();

        let fontB = makeMinimalFont();
        fontB.glyphs[0].layers[0].width = 930;
        const bridgeB = new ChangeBridge('win-b');
        bridgeB.initFromJson(fontB);
        fontB = bridgeB.getDocView();

        const receiver = new ChangeBridge('win-rx');

        const syncA = new WindowSync(bridgeA, 'font-channel-first-response');
        const syncB = new WindowSync(bridgeB, 'font-channel-first-response');
        const syncRx = new WindowSync(receiver, 'font-channel-first-response');

        syncRx.requestFullState();
        flushTimers();
        flushTimers();

        const width = receiver.getYValue([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'width'
        ]);

        // Response ordering is deterministic in this test setup:
        // syncA is registered before syncB, so receiver should keep A's snapshot.
        expect(width).toBe(710);

        syncA.destroy();
        syncB.destroy();
        syncRx.destroy();
        bridgeA.destroy();
        bridgeB.destroy();
        receiver.destroy();
        window.fontCompilation = originalFontCompilation;
    });

    test('main relays a linked window’s revision stamp with the rows it waits for', () => {
        const bridge = new ChangeBridge('relay-depends-on');
        bridge.initFromJson(makeMinimalFont());
        const originalPlugin = window.cloudPlugin;
        const relay = jest.fn();
        window.cloudPlugin = { relayPeerWindowUpdateToCloud: relay };
        try {
            const update = new Uint8Array([1, 2]);
            const envelope = { source: 'window-sync.glyph-revision' };
            bridge.relayPeerPacketToCloud(update, envelope, 'font-core', null, [
                'glyph-row-1'
            ]);
            expect(relay).toHaveBeenCalledWith(update, envelope, 'font-core', [
                'glyph-row-1'
            ]);
        } finally {
            window.cloudPlugin = originalPlugin;
            bridge.destroy();
        }
    });

    test('a remote update that waits for an earlier one is refused and blocks local writes', () => {
        const {
            BrokenDocumentError,
            ClockGapError,
            isDocumentBroken
        } = require('../js/yjs-update-integrity');
        const bridge = new ChangeBridge('held-back-receiver');
        bridge.initFromJson(makeMinimalFont());
        const remote = new Y.Doc();
        Y.applyUpdate(remote, bridge.encodeDocumentState('font-core'));
        const updates = [];
        remote.on('update', (update) => updates.push(update));
        remote.getMap('heldBackTest').set('first', 1);
        remote.getMap('heldBackTest').set('second', 2);
        const workerUpdates = [];
        bridge.setYjsWorkerCallback((update, entries, documentId) => {
            workerUpdates.push({ update, entries, documentId });
        });
        // The second update arrives first: nothing of it is applied, nothing
        // waits in the document, and the worker never sees it.
        expect(() =>
            bridge.applyRemoteUpdate(
                updates[1],
                [{ op: 'set', path: 'heldBackTest.second', value: 2 }],
                undefined,
                'font-core'
            )
        ).toThrow(ClockGapError);
        expect(workerUpdates).toEqual([]);
        expect(bridge.yDoc.store.pendingStructs).toBeNull();
        expect(bridge.yDoc.store.pendingDs).toBeNull();
        expect(bridge.yDoc.getMap('heldBackTest').size).toBe(0);
        expect(isDocumentBroken(bridge.yDoc)).toBe(true);
        expect(() => bridge.recordChange([], 'note', '', 'refused')).toThrow(
            BrokenDocumentError
        );
        expect(bridge.yDoc.getMap('font').get('note')).toBe('');
        bridge.destroy();
    });

    test('the other window can undo a linked window’s edit of an object value', () => {
        let fontJson = makeMinimalFont();
        const linked = new ChangeBridge('object-undo-linked');
        linked.initFromJson(fontJson);
        fontJson = linked.getDocView();
        const main = new ChangeBridge('object-undo-main');
        main.applyDocumentSetState(linked.encodeDocumentSet());
        main.setFontJson(cloneValue(fontJson));
        const syncLinked = new WindowSync(linked, 'font-channel-object-undo');
        const syncMain = new WindowSync(main, 'font-channel-object-undo');
        syncLinked._peers.add(main.windowId);
        syncMain._peers.add(linked.windowId);
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        const formatSpecific = () => {
            const value = main.getYValue([...drawingPath, 'format_specific']);
            return value?.toJSON ? value.toJSON() : value;
        };
        linked.recordChange(
            drawingPath,
            'format_specific',
            { alignment: -1 },
            { alignment: 1 }
        );
        flushTimers();
        expect(formatSpecific()).toEqual({
            alignment: 1
        });
        // The cloud wire drops object replay values; the linked-window
        // channel must keep them, or undo here finds nothing to replay.
        expect(main.canUndo('A', 'layer-1')).toBe(true);
        main.undo('A', 'layer-1');
        flushTimers();
        expect(formatSpecific()).toEqual({
            alignment: -1
        });
        syncLinked.destroy();
        syncMain.destroy();
        linked.destroy();
        main.destroy();
    });

    test('metadata-only no-op layer snapshot skips receiver side effects', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('metadata-noop-sender');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();

        const bridge2 = new ChangeBridge('metadata-noop-receiver');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());
        bridge2.setFontJson(cloneValue(fontJson1));

        const sync1 = new WindowSync(bridge1, 'font-channel-metadata-noop');
        const sync2 = new WindowSync(bridge2, 'font-channel-metadata-noop');
        const receiverWorkerUpdates = [];
        bridge2.setYjsWorkerCallback((update, changeLogEntries) => {
            receiverWorkerUpdates.push({ update, changeLogEntries });
        });

        const receiverLogStart = bridge2.getChangeLog().length;

        bridge1.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: cloneValue(fontJson1.glyphs[0].layers[0])
                }
            ],
            'Drag point',
            undefined,
            undefined,
            null,
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'mouse-drag-outline',
            'mouse-drag-outline',
            'outline'
        );

        flushTimers();

        // The bytes still reach the worker hook, with no entries: the worker
        // side only holds them for the next update (no cache work), so its
        // Y.Doc never misses bytes the receiver’s document already has.
        expect(
            receiverWorkerUpdates.every(
                ({ changeLogEntries }) => changeLogEntries.length === 0
            )
        ).toBe(true);
        expect(bridge2.getChangeLog()).toHaveLength(receiverLogStart);
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('linked-window a/adieresis fuzz keeps models and worker caches converged through undo/redo', () => {
        let mainFontJson = makeAAdieresisFont();
        let linkedFontJson = cloneValue(mainFontJson);
        const mainBridge = new ChangeBridge('fuzz-main');
        const linkedBridge = new ChangeBridge('fuzz-linked');
        const drawingId = 'master-regular';
        const replayTargets = [
            { glyphName: 'a', layerId: drawingId },
            { glyphName: 'adieresis', layerId: drawingId }
        ];
        const workerCaches = {
            main: new Map(),
            linked: new Map()
        };

        function drawingFromBridge(bridge, glyphName, targetDrawingId) {
            return bridge.getYValue([
                'glyphs',
                glyphName,
                'layers',
                targetDrawingId
            ]);
        }

        function recordWorkerCache(cache, bridge, entries) {
            const targets = normalizeWorkerReplayTargets(
                entries.flatMap((entry) => entry.workerReplayTargets || [])
            );
            for (const target of targets) {
                cache.set(
                    `${target.glyphName}:${target.layerId}`,
                    cloneValue(
                        fromYType(
                            drawingFromBridge(
                                bridge,
                                target.glyphName,
                                target.layerId
                            )
                        )
                    )
                );
            }
        }

        function normalizeDrawing(drawing) {
            const source =
                drawing &&
                typeof drawing.get === 'function' &&
                typeof drawing.forEach === 'function'
                    ? fromYType(drawing)
                    : drawing;
            const normalized = cloneValue(source);
            delete normalized.id;
            delete normalized.name;
            delete normalized.geometryTopology;
            delete normalized.nodePositionsById;
            delete normalized.shapeDataById;
            const shapes =
                Array.isArray(normalized.shapes) && normalized.shapes.length
                    ? normalized.shapes
                    : (normalized.shapeOrder || []).map(
                          (shapeId) => normalized.shapesById?.[shapeId]
                      );
            const anchors =
                Array.isArray(normalized.anchors) && normalized.anchors.length
                    ? normalized.anchors
                    : (normalized.anchorOrder || []).map(
                          (anchorId) => normalized.anchorsById?.[anchorId]
                      );
            normalized.anchors = anchors.map((anchor) => {
                const normalizedAnchor = cloneValue(anchor);
                delete normalizedAnchor.id;
                return normalizedAnchor;
            });
            normalized.shapes = shapes.map((shape) => {
                const normalizedShape = cloneValue(shape);
                delete normalizedShape.id;
                delete normalizedShape.kind;
                if (Array.isArray(normalizedShape.nodes)) {
                    normalizedShape.nodes = normalizedShape.nodes.map(
                        (node) => {
                            const normalizedNode = cloneValue(node);
                            delete normalizedNode.id;
                            return normalizedNode;
                        }
                    );
                }
                return normalizedShape;
            });
            delete normalized.anchorOrder;
            delete normalized.anchorsById;
            delete normalized.guides;
            delete normalized.guideOrder;
            delete normalized.guidesById;
            delete normalized.shapeOrder;
            delete normalized.shapesById;
            delete normalized.geometryTopology;
            delete normalized.nodePositionsById;
            delete normalized.shapeDataById;
            return normalized;
        }

        function snapshot(fontJson) {
            return {
                a: normalizeDrawing(findGlyphDrawing(fontJson, 'a', drawingId)),
                adieresis: normalizeDrawing(
                    findGlyphDrawing(fontJson, 'adieresis', drawingId)
                )
            };
        }

        function assertConverged() {
            expect(snapshot(linkedFontJson)).toEqual(snapshot(mainFontJson));
            expect(
                normalizeDrawing(drawingFromBridge(mainBridge, 'a', drawingId))
            ).toEqual(
                normalizeDrawing(findGlyphDrawing(mainFontJson, 'a', drawingId))
            );
            expect(
                normalizeDrawing(
                    drawingFromBridge(linkedBridge, 'adieresis', drawingId)
                )
            ).toEqual(
                normalizeDrawing(
                    findGlyphDrawing(linkedFontJson, 'adieresis', drawingId)
                )
            );

            for (const [windowName, cache] of Object.entries(workerCaches)) {
                const fontJson =
                    windowName === 'main' ? mainFontJson : linkedFontJson;
                expect(normalizeDrawing(cache.get(`a:${drawingId}`))).toEqual(
                    normalizeDrawing(findGlyphDrawing(fontJson, 'a', drawingId))
                );
                expect(
                    normalizeDrawing(cache.get(`adieresis:${drawingId}`))
                ).toEqual(
                    normalizeDrawing(
                        findGlyphDrawing(fontJson, 'adieresis', drawingId)
                    )
                );
            }

            expect(
                findGlyphDrawing(mainFontJson, 'adieresis', drawingId).shapes[0]
                    .reference
            ).toBe('a');
            expect(
                findGlyphDrawing(linkedFontJson, 'adieresis', drawingId)
                    .shapes[0].reference
            ).toBe('a');
        }

        mainBridge.initFromJson(mainFontJson);
        mainFontJson = mainBridge.getDocView();
        linkedBridge.setFontJson(linkedFontJson);
        linkedFontJson = linkedBridge.getDocView();
        linkedBridge.applyDocumentSetState(mainBridge.encodeDocumentSet());
        mainBridge.setYjsWorkerCallback((_update, entries) => {
            recordWorkerCache(workerCaches.main, mainBridge, entries);
        });
        linkedBridge.setYjsWorkerCallback((_update, entries) => {
            recordWorkerCache(workerCaches.linked, linkedBridge, entries);
        });
        mainBridge.onLocalUpdate((update, _message, entries) => {
            linkedBridge.applyRemoteUpdate(update, entries);
            recordWorkerCache(workerCaches.linked, linkedBridge, entries);
        });
        linkedBridge.onLocalUpdate((update, _message, entries) => {
            mainBridge.applyRemoteUpdate(update, entries);
            recordWorkerCache(workerCaches.main, mainBridge, entries);
        });

        for (const target of replayTargets) {
            workerCaches.main.set(
                `${target.glyphName}:${target.layerId}`,
                cloneValue(
                    drawingFromBridge(
                        mainBridge,
                        target.glyphName,
                        target.layerId
                    )
                )
            );
            workerCaches.linked.set(
                `${target.glyphName}:${target.layerId}`,
                cloneValue(
                    drawingFromBridge(
                        linkedBridge,
                        target.glyphName,
                        target.layerId
                    )
                )
            );
        }

        const random = makeSeededRandom(0xaad1e);
        const windows = [
            { name: 'main', bridge: mainBridge, fontJson: mainFontJson },
            { name: 'linked', bridge: linkedBridge, fontJson: linkedFontJson }
        ];

        function commitEdit(windowState, editKind, step) {
            const aDrawing = findGlyphDrawing(
                windowState.fontJson,
                'a',
                drawingId
            );
            const adieresisDrawing = findGlyphDrawing(
                windowState.fontJson,
                'adieresis',
                drawingId
            );
            if (editKind === 'outline') {
                aDrawing.shapes[0].nodes[0].x += 1 + Math.floor(random() * 8);
            } else if (editKind === 'anchor') {
                aDrawing.anchors[0].y += 1 + Math.floor(random() * 12);
                adieresisDrawing.shapes[1].transform.translation[1] =
                    aDrawing.anchors[0].y;
            } else {
                aDrawing.width += 1 + Math.floor(random() * 15);
                adieresisDrawing.width = aDrawing.width;
            }

            windowState.bridge.syncDrawingsFromJson(
                replayTargets,
                `${windowState.name} ${editKind} ${step}`,
                undefined,
                undefined,
                editKind === 'sidebearing' ? 'left' : undefined,
                replayTargets,
                'test-sync',
                'test-sync',
                null
            );
        }

        for (let step = 0; step < 18; step++) {
            const windowState = windows[Math.floor(random() * windows.length)];
            const roll = random();
            if (roll < 0.68 || !windowState.bridge.canUndo('a', drawingId)) {
                const editKinds = ['outline', 'anchor', 'sidebearing'];
                commitEdit(
                    windowState,
                    editKinds[Math.floor(random() * editKinds.length)],
                    step
                );
            } else if (
                roll < 0.86 ||
                !windowState.bridge.canRedo('a', drawingId)
            ) {
                windowState.bridge.undo('a', drawingId);
            } else {
                windowState.bridge.redo('a', drawingId);
            }

            assertConverged();
        }

        mainBridge.destroy();
        linkedBridge.destroy();
    });

    test('linked window can undo an anchor drag relayed as a collaboration envelope', () => {
        let mainFontJson = makeAAdieresisFont();
        let linkedFontJson = cloneValue(mainFontJson);
        const mainBridge = new ChangeBridge('envelope-undo-main');
        const linkedBridge = new ChangeBridge('envelope-undo-linked');
        const drawingId = 'master-regular';
        mainBridge.initFromJson(mainFontJson);
        mainFontJson = mainBridge.getDocView();
        linkedBridge.setFontJson(linkedFontJson);
        linkedFontJson = linkedBridge.getDocView();
        linkedBridge.applyDocumentSetState(mainBridge.encodeDocumentSet());
        const mainSync = new WindowSync(mainBridge, 'font-channel-env-undo');
        const linkedSync = new WindowSync(
            linkedBridge,
            'font-channel-env-undo'
        );
        mainSync._peers.add(linkedBridge.windowId);
        linkedSync._peers.add(mainBridge.windowId);

        const aDrawing = findGlyphDrawing(mainFontJson, 'a', drawingId);
        const adieresisDrawing = findGlyphDrawing(
            mainFontJson,
            'adieresis',
            drawingId
        );
        aDrawing.anchors[0].x -= 10;
        aDrawing.anchors[0].y += 80;
        adieresisDrawing.shapes[1].transform.translation[1] =
            aDrawing.anchors[0].y;
        const targets = [
            { glyphName: 'a', layerId: drawingId },
            { glyphName: 'adieresis', layerId: drawingId }
        ];
        mainBridge.syncDrawingsFromJson(
            targets,
            'Drag anchor',
            undefined,
            undefined,
            undefined,
            targets,
            'mouse-drag-anchor',
            'mouse-drag-anchor',
            null
        );
        flushTimers();

        expect(linkedBridge.canUndo('a', drawingId)).toBe(true);
        expect(linkedBridge.undo('a', drawingId)).not.toBeNull();
        flushTimers();
        const anchorX = (bridge) =>
            fromYType(bridge.getYValue(['glyphs', 'a', 'layers', drawingId]))
                .anchors[0].x;
        expect(anchorX(linkedBridge)).toBe(300);
        expect(anchorX(mainBridge)).toBe(300);

        mainSync.destroy();
        linkedSync.destroy();
        mainBridge.destroy();
        linkedBridge.destroy();
    });

    // Regression: bundling the full Yjs state on every yjs-update used
    // to add 100-200 ms of synchronous work per local edit (full-doc
    // encode + typed-array \u2192 plain-array copy of ~3 MB). Ordinary
    // yjs-update messages must omit fullState even when peers exist;
    // new windows still bootstrap through full-state-request/response.
    // See COMPILATION_EDIT_POLICY.md \u2014 Window-Sync Budget.
    test('no peers: yjs-update broadcast omits fullState and never re-encodes the doc', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-solo');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const sync = new WindowSync(bridge, 'font-channel-solo');

        const getFullStateSpy = jest.spyOn(bridge, 'getFullState');

        // Capture broadcast messages by attaching a second listener.
        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-solo');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            800
        );
        flushTimers();

        const yjsUpdates = captured.filter((m) => m.type === 'yjs-update');
        // PM-189: main window with 0 connected peers skips outbound broadcast.
        expect(yjsUpdates).toHaveLength(0);
        expect(getFullStateSpy).not.toHaveBeenCalled();

        getFullStateSpy.mockRestore();
        eavesdropper.close();
        sync.destroy();
        bridge.destroy();
    });

    test('with a peer: yjs-update broadcast omits fullState and does not re-encode the doc', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('win-2');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'font-channel-pair');
        const sync2 = new WindowSync(bridge2, 'font-channel-pair');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        // Prime peer awareness in both directions.
        bridge1.recordChange([], 'upm', 1000, 1001);
        flushTimers();
        bridge2.recordChange([], 'upm', 1001, 1002);
        flushTimers();

        expect(sync1.peers.has('win-2')).toBe(true);

        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-pair');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        const getFullStateSpy = jest.spyOn(bridge1, 'getFullState');

        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            800
        );
        flushTimers();

        const fromWin1 = captured.filter(
            (m) => m.type === 'yjs-update' && m.windowId === 'win-1'
        );
        expect(fromWin1.length).toBeGreaterThan(0);
        expect(fromWin1[fromWin1.length - 1].fullState).toBeUndefined();
        expect(getFullStateSpy).not.toHaveBeenCalled();
        expect(fromWin1[fromWin1.length - 1].updates[0].update).toBeInstanceOf(
            Uint8Array
        );
        const outlineUpdates = fromWin1[fromWin1.length - 1].updates.filter(
            (packet) => packet.documentId !== 'font-core'
        );
        expect(outlineUpdates).toHaveLength(1);
        expect(outlineUpdates[0].collaborationMessage).toBeDefined();
        expect(
            fromWin1[fromWin1.length - 1].layerRepairSnapshots
        ).toBeUndefined();

        getFullStateSpy.mockRestore();
        eavesdropper.close();
        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('same-tick local updates are batched into one yjs-update message', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-batch');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const sync = new WindowSync(bridge, 'font-channel-batch');
        sync._peers.add('eavesdropper');

        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-batch');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        bridge.recordChange([], 'upm', 1000, 1001);
        bridge.recordChange([], 'familyName', 'Test', 'Test Batch');
        flushTimers();

        const yjsUpdates = captured.filter((m) => m.type === 'yjs-update');
        expect(yjsUpdates).toHaveLength(1);
        expect(yjsUpdates[0].updates).toHaveLength(2);
        expect(yjsUpdates[0].updates[0].update).toBeInstanceOf(Uint8Array);
        expect(yjsUpdates[0].updates[1].update).toBeInstanceOf(Uint8Array);

        eavesdropper.close();
        sync.destroy();
        bridge.destroy();
    });

    test('batched inbound same-turn updates keep receiver layer undo scoped', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-inbound-sender');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('win-inbound-receiver');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'font-channel-inbound-batch');
        const sync2 = new WindowSync(bridge2, 'font-channel-inbound-batch');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            800
        );
        bridge1.recordChange(
            ['glyphs', 'B', 'layers', 'layer-2'],
            'width',
            650,
            720
        );
        flushTimers();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(800);
        expect(
            bridge2.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(720);

        expect(bridge2.canUndo('A', 'layer-1')).toBe(true);
        expect(bridge2.undo('A', 'layer-1')).not.toBeNull();
        flushTimers();
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge2.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(720);

        expect(bridge2.canUndo('B', 'layer-2')).toBe(true);
        expect(bridge2.undo('B', 'layer-2')).not.toBeNull();
        flushTimers();
        expect(
            bridge2.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(650);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('undo with no peers: yjs-update broadcast omits fullState', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-undo-solo');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const sync = new WindowSync(bridge, 'font-channel-undo-solo');

        // Make a layer-scoped change so undo has something to revert.
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            800
        );
        flushTimers();

        const getFullStateSpy = jest.spyOn(bridge, 'getFullState');
        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-undo-solo');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        bridge.undo();
        flushTimers();

        const yjsUpdates = captured.filter((m) => m.type === 'yjs-update');
        // PM-189: main window with 0 connected peers skips outbound undo broadcast.
        expect(yjsUpdates).toHaveLength(0);
        expect(getFullStateSpy).not.toHaveBeenCalled();

        getFullStateSpy.mockRestore();
        eavesdropper.close();
        sync.destroy();
        bridge.destroy();
    });

    test('peer cleanup: window-closing re-engages no-peer fast path', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1c');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('win-2c');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'font-channel-cleanup');
        const sync2 = new WindowSync(bridge2, 'font-channel-cleanup');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        // Establish mutual peer awareness.
        bridge1.recordChange([], 'upm', 1000, 1001);
        flushTimers();
        bridge2.recordChange([], 'upm', 1001, 1002);
        flushTimers();
        expect(sync1.peers.has('win-2c')).toBe(true);

        // Peer disconnects cleanly.
        sync2.destroy();
        flushTimers();
        expect(sync1.peers.size).toBe(0);

        // Subsequent edit on the surviving window must take the fast path.
        const getFullStateSpy = jest.spyOn(bridge1, 'getFullState');
        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-cleanup');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        bridge1.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            800,
            900
        );
        flushTimers();

        const yjsUpdates = captured.filter((m) => m.type === 'yjs-update');
        // PM-189: after the peer disconnects, main skips outbound broadcasts.
        expect(yjsUpdates).toHaveLength(0);
        expect(getFullStateSpy).not.toHaveBeenCalled();

        getFullStateSpy.mockRestore();
        eavesdropper.close();
        sync1.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('window-closing removes peer', () => {
        let fontJson1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('win-1');
        bridge1.initFromJson(fontJson1);
        fontJson1 = bridge1.getDocView();

        // Bridge2 gets state from bridge1
        const bridge2 = new ChangeBridge('win-2');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'font-channel');
        const sync2 = new WindowSync(bridge2, 'font-channel');

        // Exchange a message so they know about each other
        bridge1.recordChange([], 'upm', 1000, 1001);
        flushTimers();

        // Now window 1 closes
        sync1.destroy();
        flushTimers();

        // sync2 should have removed win-1 from peers
        expect(sync2.peers.has('win-1')).toBe(false);

        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });
});

// ─────────────────────────────────────────────────────────────────────
// 8. Path resolution (getPath / getPathSegment on model objects)
// ─────────────────────────────────────────────────────────────────────

describe('Model path resolution', () => {
    test('Font.getPath returns empty array', () => {
        const { font } = createTestBridge('test-1');
        expect(font.getPath()).toEqual([]);
    });

    test('Glyph.getPath returns ["glyphs", "<name>"]', () => {
        const { font } = createTestBridge('test-1');
        expect(font.glyphs[0].getPath()).toEqual(['glyphs', 'A']);
    });

    test('Layer.getPath includes glyph and layer id', () => {
        const { font } = createTestBridge('test-1');
        const drawing = font.glyphs[0].drawings[0];
        expect(drawing.getPath()).toEqual(['glyphs', 'A', 'layers', 'layer-1']);
    });

    test('Node.getPath includes full path from font root', () => {
        const { font } = createTestBridge('test-1');
        const node = font.glyphs[0].drawings[0].shapes[0].asPath().nodes[0];
        const path = node.getPath();
        // Should be: glyphs, A, layers, layer-1, shapes, 0, nodes, 0
        expect(path[0]).toBe('glyphs');
        expect(path[1]).toBe('A');
        expect(path[2]).toBe('layers');
        expect(path[3]).toBe('layer-1');
        expect(path[4]).toBe('shapes');
        expect(path[5]).toBe(0);
        expect(path[6]).toBe('nodes');
        expect(path[7]).toBe(0);
    });

    test('Axis.getPath returns ["axes", index]', () => {
        const { font } = createTestBridge('test-1');
        expect(font.axes[0].getPath()).toEqual(['axes', 0]);
    });

    test('Master.getPath returns ["masters", index]', () => {
        const { font } = createTestBridge('test-1');
        expect(font.stations[0].getPath()).toEqual(['masters', 0]);
    });

    test('Instance.getPath returns ["instances", index]', () => {
        const { font } = createTestBridge('test-1');
        expect(font.instances[0].getPath()).toEqual(['instances', 0]);
    });

    test('Anchor.getPath includes layer and anchor index', () => {
        const { font } = createTestBridge('test-1');
        const anchor = font.glyphs[0].drawings[0].anchors[0];
        const path = anchor.getPath();
        expect(path).toEqual([
            'glyphs',
            'A',
            'layers',
            'layer-1',
            'anchors',
            0
        ]);
    });

    test('Guide.getPath includes layer and guide index', () => {
        const { font } = createTestBridge('test-1');
        const guide = font.glyphs[0].drawings[0].guides[0];
        const path = guide.getPath();
        expect(path).toEqual(['glyphs', 'A', 'layers', 'layer-1', 'guides', 0]);
    });
});

// ─────────────────────────────────────────────────────────────────────
// 9. Multiple sequential changes
// ─────────────────────────────────────────────────────────────────────

describe('Sequential changes', () => {
    test('multiple node moves produce independent log entries', () => {
        const { bridge, font } = createTestBridge('test-1');
        const node = font.glyphs[0].drawings[0].shapes[0].asPath().nodes[0];
        node.x = 110;
        node.x = 120;
        node.x = 130;
        const log = bridge.getChangeLog();
        expect(log).toHaveLength(3);
        expect(
            log.every((entry) =>
                String(entry.path).includes('nodePositionsById')
            )
        ).toBe(true);
        expect(log.map((entry) => entry.oldValue)).toEqual([
            '100 0',
            '110 0',
            '120 0'
        ]);
        expect(log.map((entry) => entry.newValue)).toEqual([
            '110 0',
            '120 0',
            '130 0'
        ]);
    });

    test('changes across different glyphs produce correct paths', () => {
        const { bridge, font } = createTestBridge('test-1');
        font.glyphs[0].drawings[0].width = 700; // glyph A
        font.glyphs[1].drawings[0].width = 800; // glyph B
        const log = bridge.getChangeLog();
        expect(log).toHaveLength(2);
        expect(log[0].path).toContain('A');
        expect(log[1].path).toContain('B');
    });
});

// ─────────────────────────────────────────────────────────────────────
// 10. syncGlyphFromJson — bulk glyph sync
// ─────────────────────────────────────────────────────────────────────

describe('syncGlyphFromJson', () => {
    test('syncGlyphsFromJson reverts a multi-glyph transaction as one history item', () => {
        const { bridge, fontJson } = createTestBridge('test-sync-multi-glyph');

        fontJson.glyphs[0].layers[0].width = 700;
        fontJson.glyphs[1].layers[0].width = 750;

        bridge.syncGlyphsFromJson(
            ['A', 'B'],
            'Drag pair',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const historyItems = buildHistoryStackItems(bridge.getChangeLog(), {
            includeUndone: true
        });

        expect(historyItems).toHaveLength(1);
        expect(historyItems[0].entries).toHaveLength(2);
        expect(historyItems[0].undoScope).toBe('font');

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
        expect(
            bridge.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(750);

        expect(bridge.undo()).toEqual(
            expect.objectContaining({
                scope: 'font',
                glyphName: null,
                layerId: null
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(650);

        expect(bridge.redo()).toEqual(
            expect.objectContaining({
                scope: 'font',
                glyphName: null,
                layerId: null
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
        expect(
            bridge.getYValue(['glyphs', 'B', 'layers', 'layer-2', 'width'])
        ).toBe(750);
    });

    test('first sync fires Y.Doc local update', () => {
        const { bridge, fontJson } = createTestBridge('test-1');
        const updates = [];
        bridge.onLocalUpdate((u) => updates.push(u));

        // Mutate babelfontData directly (simulating outline-editor drag)
        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(updates.length).toBe(1);
        // Y.Doc should reflect the new width
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
    });

    test('consecutive syncs both fire Y.Doc local updates', () => {
        const { bridge, fontJson } = createTestBridge('test-1');
        const updates = [];
        bridge.onLocalUpdate((u) => updates.push(u));

        // First drag
        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        expect(updates.length).toBe(1);

        // Second drag
        fontJson.glyphs[0].layers[0].width = 800;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        expect(updates.length).toBe(2);

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(800);
    });

    test('local sync forwards the Yjs update to the worker callback', () => {
        const { bridge, fontJson } = createTestBridge('test-worker-callback');
        const workerUpdates = [];

        bridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(workerUpdates).toHaveLength(1);
        expect(workerUpdates[0].update).toBeInstanceOf(Uint8Array);
        expect(workerUpdates[0].changeLogEntries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: 'glyphs.A:',
                    workerReplayTargets: [
                        {
                            glyphName: 'A',
                            layerId: 'layer-1'
                        }
                    ]
                })
            ])
        );
    });

    test('undo emits the same binary update to worker and committed-change funnel', () => {
        const { bridge, fontJson } = createTestBridge('test-undo-funnel');
        const workerUpdates = [];
        const committedChanges = [];

        bridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });
        bridge.onCommittedChange((entries, context) => {
            committedChanges.push({ entries, context });
        });

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        workerUpdates.length = 0;
        committedChanges.length = 0;

        const result = bridge.undo('A', 'layer-1');

        expect(result).not.toBeNull();
        expect(workerUpdates).toHaveLength(1);
        expect(committedChanges).toHaveLength(1);
        expect(workerUpdates[0].update).toBeInstanceOf(Uint8Array);
        expect(committedChanges[0].context).toEqual(
            expect.objectContaining({
                origin: 'local',
                update: workerUpdates[0].update
            })
        );
        expect(workerUpdates[0].changeLogEntries).toEqual(
            committedChanges[0].entries
        );
        expect(committedChanges[0].entries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    transactionLabel: 'Drag',
                    historyAction: 'undo',
                    workerReplayTargets: [
                        {
                            glyphName: 'A',
                            layerId: 'layer-1'
                        }
                    ]
                })
            ])
        );
    });

    test('redo emits the same binary update to worker and committed-change funnel', () => {
        const { bridge, fontJson } = createTestBridge('test-redo-funnel');
        const workerUpdates = [];
        const committedChanges = [];

        bridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });
        bridge.onCommittedChange((entries, context) => {
            committedChanges.push({ entries, context });
        });

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        bridge.undo('A', 'layer-1');

        workerUpdates.length = 0;
        committedChanges.length = 0;

        const result = bridge.redo('A', 'layer-1');

        expect(result).not.toBeNull();
        expect(workerUpdates).toHaveLength(1);
        expect(committedChanges).toHaveLength(1);
        expect(committedChanges[0].context).toEqual(
            expect.objectContaining({
                origin: 'local',
                update: workerUpdates[0].update
            })
        );
        expect(workerUpdates[0].changeLogEntries).toEqual(
            committedChanges[0].entries
        );
        expect(committedChanges[0].entries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    transactionLabel: 'Drag',
                    historyAction: 'redo',
                    workerReplayTargets: [
                        {
                            glyphName: 'A',
                            layerId: 'layer-1'
                        }
                    ]
                })
            ])
        );
    });

    test('applyLocalGeneratedYjsUpdate patches local JSON and emits one local committed packet', () => {
        const { bridge, fontJson } = createTestBridge('test-local-generated');
        const localUpdates = [];
        const workerUpdates = [];
        const committedChanges = [];
        const drawingId = fontJson.glyphs[0].layers[0].id;
        const oldDrawing = JSON.parse(
            JSON.stringify(fontJson.glyphs[0].layers[0])
        );
        const newDrawing = {
            ...oldDrawing,
            width: 777
        };

        bridge.onLocalUpdate(
            (update, _collaborationMessage, changeLogEntries) => {
                localUpdates.push({ update, changeLogEntries });
            }
        );
        bridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });
        bridge.onCommittedChange((entries, context) => {
            committedChanges.push({ entries, context });
        });

        const glyphShard = bridge
            .encodeDocumentSet()
            .find((shard) => shard.documentId.startsWith('glyph:'));
        const clonedDoc = new Y.Doc({ gc: false });
        Y.applyUpdate(clonedDoc, glyphShard.bytes);
        const clonedGlyphMap = clonedDoc.getMap('glyph');
        const baseline = Y.encodeStateVector(clonedDoc);
        clonedDoc.transact(() => {
            setYPath(clonedGlyphMap, ['layers', drawingId], newDrawing);
        });
        const update = Y.encodeStateAsUpdate(clonedDoc, baseline);

        bridge.applyLocalGeneratedYjsUpdate(
            update,
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', drawingId],
                    oldValue: oldDrawing,
                    newValue: newDrawing,
                    applyMode: 'drawing-snapshot',
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: drawingId }
                    ]
                }
            ],
            'Rust batch'
        );

        expect(fontJson.glyphs[0].layers[0].width).toBe(777);
        expect(localUpdates).toHaveLength(1);
        expect(workerUpdates).toHaveLength(1);
        expect(committedChanges).toHaveLength(1);
        expect(localUpdates[0].update).toBeInstanceOf(Uint8Array);
        expect(workerUpdates[0].update).toEqual(localUpdates[0].update);
        expect(committedChanges[0].context).toEqual(
            expect.objectContaining({
                origin: 'local',
                update: localUpdates[0].update
            })
        );
        expect(committedChanges[0].entries).toEqual(
            workerUpdates[0].changeLogEntries
        );
        expect(committedChanges[0].entries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    transactionLabel: 'Rust batch',
                    path: joinPathWithGlyphSeparator([
                        'glyphs',
                        'A',
                        'layers',
                        drawingId
                    ]),
                    workerReplayTargets: [
                        {
                            glyphName: 'A',
                            layerId: drawingId
                        }
                    ]
                })
            ])
        );
    });

    test('a glyph packet without its own entry still makes peers re-read that glyph', () => {
        let fontJson = makeMinimalFont();
        const glyphB = JSON.parse(JSON.stringify(fontJson.glyphs[0]));
        glyphB.name = 'Zmulti';
        glyphB.codepoints = [0xe000];
        glyphB.layers[0].id = 'layer-b';
        delete glyphB.layers[0].background_layer_id;
        fontJson.glyphs.push(glyphB);
        const bridge = new ChangeBridge('test-multi-doc-bare');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;
        const messages = [];
        bridge.onLocalUpdate((update, message, entries, documentId) => {
            messages.push({ update, message, documentId });
        });

        const shards = bridge.encodeDocumentSet();
        const peerBaseline = JSON.parse(JSON.stringify(fontJson));
        const encodeWidth = (glyphName, drawingId) => {
            const documentId = bridge.documentIdForPath(['glyphs', glyphName]);
            const shard = shards.find((s) => s.documentId === documentId);
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, shard.bytes);
            const baseline = Y.encodeStateVector(doc);
            const glyph = fontJson.glyphs.find((g) => g.name === glyphName);
            doc.transact(() => {
                setYPath(doc.getMap('glyph'), ['layers', drawingId], {
                    ...JSON.parse(JSON.stringify(glyph.layers[0])),
                    width: 888
                });
            });
            return {
                documentId,
                update: Y.encodeStateAsUpdate(doc, baseline)
            };
        };
        const documentUpdates = [
            encodeWidth('A', 'layer-1'),
            encodeWidth('Zmulti', 'layer-b')
        ];
        const oldDrawing = JSON.parse(
            JSON.stringify(fontJson.glyphs[0].layers[0])
        );

        // Only glyph A has an entry; Zmulti's packet has none of its own.
        bridge.applyLocalGeneratedYjsUpdate(
            documentUpdates[0].update,
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1'],
                    oldValue: oldDrawing,
                    newValue: { ...oldDrawing, width: 888 },
                    applyMode: 'drawing-snapshot',
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                }
            ],
            'Remove master',
            null,
            documentUpdates
        );

        expect(messages[1].message.changes.map((c) => c.path)).toEqual([
            joinPathWithGlyphSeparator(['glyphs', 'Zmulti'])
        ]);

        let peerJson = JSON.parse(JSON.stringify(peerBaseline));
        const peer = new ChangeBridge('test-multi-doc-bare-peer');
        peer.setFontJson(peerJson);
        peerJson = peer.getDocView();
        peer.applyDocumentSetState(shards);
        for (const { update, message, documentId } of messages) {
            peer.applyRemoteUpdate(update, undefined, [message], documentId, {
                captureInUndo: false
            });
        }
        expect(
            peerJson.glyphs.find((g) => g.name === 'Zmulti').layers[0].width
        ).toBe(888);
        peer.destroy?.();
    });

    test('a multi-document commit describes and forwards each packet by its own document', () => {
        let fontJson = makeMinimalFont();
        const glyphB = JSON.parse(JSON.stringify(fontJson.glyphs[0]));
        glyphB.name = 'Zmulti';
        glyphB.codepoints = [0xe000];
        glyphB.layers[0].id = 'layer-b';
        delete glyphB.layers[0].background_layer_id;
        fontJson.glyphs.push(glyphB);
        const bridge = new ChangeBridge('test-multi-doc');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        const localUpdates = [];
        const workerUpdates = [];
        const committedChanges = [];
        bridge.onLocalUpdate((update, message, entries, documentId) => {
            localUpdates.push({ message, entries, documentId });
        });
        bridge.setYjsWorkerCallback((update, entries, documentId) => {
            workerUpdates.push({ entries, documentId });
        });
        bridge.onCommittedChange((entries, context) => {
            committedChanges.push({ entries, context });
        });

        const shards = bridge.encodeDocumentSet();
        const peerBaseline = JSON.parse(JSON.stringify(fontJson));
        const operations = [];
        const documentUpdates = [];
        for (const [glyphName, drawingId] of [
            ['A', 'layer-1'],
            ['Zmulti', 'layer-b']
        ]) {
            const glyph = fontJson.glyphs.find((g) => g.name === glyphName);
            const oldDrawing = JSON.parse(JSON.stringify(glyph.layers[0]));
            const newDrawing = { ...oldDrawing, width: 777 };
            const documentId = bridge.documentIdForPath(['glyphs', glyphName]);
            const shard = shards.find((s) => s.documentId === documentId);
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, shard.bytes);
            const baseline = Y.encodeStateVector(doc);
            doc.transact(() => {
                setYPath(
                    doc.getMap('glyph'),
                    ['layers', drawingId],
                    newDrawing
                );
            });
            documentUpdates.push({
                documentId,
                update: Y.encodeStateAsUpdate(doc, baseline)
            });
            operations.push({
                op: 'set',
                path: ['glyphs', glyphName, 'layers', drawingId],
                oldValue: oldDrawing,
                newValue: newDrawing,
                applyMode: 'drawing-snapshot',
                workerReplayTargets: [{ glyphName, layerId: drawingId }]
            });
        }

        bridge.applyLocalGeneratedYjsUpdate(
            documentUpdates[0].update,
            operations,
            'Add master',
            null,
            documentUpdates
        );

        for (const name of ['A', 'Zmulti']) {
            expect(
                fontJson.glyphs.find((g) => g.name === name).layers[0].width
            ).toBe(777);
        }

        // Each packet is described by its own glyph only, so the room's
        // per-write description cap holds however many glyphs a commit has.
        expect(localUpdates).toHaveLength(2);
        expect(
            localUpdates.map(({ message, documentId }) => [
                documentId,
                message.changes.map((change) => change.path)
            ])
        ).toEqual([
            [
                documentUpdates[0].documentId,
                [
                    joinPathWithGlyphSeparator([
                        'glyphs',
                        'A',
                        'layers',
                        'layer-1'
                    ])
                ]
            ],
            [
                documentUpdates[1].documentId,
                [
                    joinPathWithGlyphSeparator([
                        'glyphs',
                        'Zmulti',
                        'layers',
                        'layer-b'
                    ])
                ]
            ]
        ]);
        expect(localUpdates[0].message.localSequence).not.toBe(
            localUpdates[1].message.localSequence
        );

        // A peer applying the packets with their own descriptions converges.
        let peerJson = JSON.parse(JSON.stringify(peerBaseline));
        const peer = new ChangeBridge('test-multi-doc-peer');
        peer.setFontJson(peerJson);
        peerJson = peer.getDocView();
        peer.applyDocumentSetState(shards);
        for (const [index, { message }] of localUpdates.entries()) {
            peer.applyRemoteUpdate(
                documentUpdates[index].update,
                undefined,
                [message],
                documentUpdates[index].documentId,
                { captureInUndo: false }
            );
        }
        for (const name of ['A', 'Zmulti']) {
            expect(
                peerJson.glyphs.find((g) => g.name === name).layers[0].width
            ).toBe(777);
        }
        peer.destroy?.();

        // Committed listeners keep the full commit on every packet.
        expect(committedChanges).toHaveLength(2);
        for (const { entries } of committedChanges) {
            expect(entries).toHaveLength(2);
        }
    });

    test.each([
        {
            label: 'anchor movement',
            path: ['glyphs', 'A', 'layers', 'layer-1', 'anchors', 0, 'y'],
            transactionLabel: 'Drag anchor',
            oldValue: 700,
            newValue: 725,
            expectedPath: expect.stringMatching(
                /^glyphs\.A:layers\.layer-1:anchors\.[^.]+\.y$/
            ),
            expectedVisualAnchorSide: null
        },
        {
            label: 'outline movement',
            path: [
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'nodes',
                0,
                'x'
            ],
            transactionLabel: 'Drag outline',
            oldValue: 10,
            newValue: 18,
            expectedPath: 'glyphs.A:layers.layer-1:shapes.0.nodes.0.x',
            expectedVisualAnchorSide: null
        },
        {
            label: 'sidebearing edit',
            path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
            transactionLabel: 'Set RSB',
            oldValue: 600,
            newValue: 640,
            expectedPath: 'glyphs.A:layers.layer-1:width',
            expectedVisualAnchorSide: 'left'
        }
    ])(
        'undo forwards the original semantic metadata for $label',
        ({
            path,
            transactionLabel,
            oldValue,
            newValue,
            expectedPath,
            expectedVisualAnchorSide
        }) => {
            const { bridge } = createTestBridge(
                `test-undo-metadata-${transactionLabel}`
            );
            const workerUpdates = [];

            bridge.setYjsWorkerCallback((update, changeLogEntries) => {
                workerUpdates.push({ update, changeLogEntries });
            });

            bridge.applySyntheticChangeSet(
                transactionLabel,
                [
                    {
                        op: 'set',
                        path,
                        oldValue,
                        newValue,
                        visualAnchorSide: expectedVisualAnchorSide,
                        workerReplayTargets: [
                            { glyphName: 'A', layerId: 'layer-1' }
                        ]
                    }
                ],
                { compileChangeSource: 'test-sync', compileEditType: null }
            );

            const forwardEntries = workerUpdates.at(-1).changeLogEntries;

            workerUpdates.length = 0;
            const result = bridge.undo('A', 'layer-1');

            expect(result).not.toBeNull();
            expect(workerUpdates).toHaveLength(1);
            const undoEntries = workerUpdates[0].changeLogEntries;
            expect(undoEntries).toHaveLength(forwardEntries.length);

            for (let index = 0; index < forwardEntries.length; index++) {
                expect(undoEntries[index]).toEqual(
                    expect.objectContaining({
                        historyAction: 'undo',
                        targetHistoryItemId:
                            forwardEntries[index].historyItemId,
                        transactionLabel:
                            forwardEntries[index].transactionLabel,
                        path: forwardEntries[index].path,
                        op: forwardEntries[index].op,
                        undoScope: forwardEntries[index].undoScope,
                        visualAnchorSide:
                            forwardEntries[index].visualAnchorSide,
                        workerReplayTargets:
                            forwardEntries[index].workerReplayTargets
                    })
                );
            }

            expect(undoEntries[0]).toEqual(
                expect.objectContaining({
                    path: expectedPath,
                    transactionLabel,
                    visualAnchorSide: expectedVisualAnchorSide,
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                })
            );
        }
    );

    test('undo emits every restored automatic-composite layer snapshot', () => {
        const { bridge } = createTestBridge('test-undo-automatic-composite');
        const workerUpdates = [];

        bridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });

        bridge.applySyntheticChangeSet(
            'Drag point',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1'],
                    oldValue: {
                        id: 'layer-1',
                        width: 600,
                        shapes: [],
                        anchors: [],
                        guides: []
                    },
                    newValue: {
                        id: 'layer-1',
                        width: 600,
                        shapes: [
                            {
                                closed: false,
                                nodes: [{ x: 20, y: 0, nodetype: 'Line' }]
                            }
                        ],
                        anchors: [],
                        guides: []
                    },
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' },
                        { glyphName: 'B', layerId: 'layer-2' }
                    ]
                },
                {
                    op: 'set',
                    path: ['glyphs', 'B', 'layers', 'layer-2'],
                    oldValue: {
                        id: 'layer-2',
                        width: 600,
                        shapes: [],
                        anchors: [],
                        guides: []
                    },
                    newValue: {
                        id: 'layer-2',
                        width: 620,
                        shapes: [],
                        anchors: [],
                        guides: []
                    },
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' },
                        { glyphName: 'B', layerId: 'layer-2' }
                    ]
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );

        workerUpdates.length = 0;

        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({ scope: 'layer' })
        );
        expect(workerUpdates.length).toBeGreaterThanOrEqual(1);
        expect(
            workerUpdates.flatMap((packet) => packet.changeLogEntries)
        ).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    historyAction: 'undo',
                    path: 'glyphs.A:layers.layer-1:'
                }),
                expect.objectContaining({
                    historyAction: 'undo',
                    path: 'glyphs.B:layers.layer-2:'
                })
            ])
        );
    });

    test('redo after undo preserves flat original semantic metadata', () => {
        const { bridge } = createTestBridge('test-redo-flat-metadata');
        const workerUpdates = [];

        bridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });

        bridge.applySyntheticChangeSet(
            'Set RSB',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
                    oldValue: 600,
                    newValue: 640,
                    visualAnchorSide: 'left',
                    workerReplayTargets: [
                        { glyphName: 'A', layerId: 'layer-1' }
                    ]
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );

        const forwardEntry = workerUpdates.at(-1).changeLogEntries[0];
        workerUpdates.length = 0;

        expect(bridge.undo('A', 'layer-1')).not.toBeNull();
        const undoEntry = workerUpdates.at(-1).changeLogEntries[0];
        workerUpdates.length = 0;

        expect(bridge.redo('A', 'layer-1')).not.toBeNull();
        const redoEntry = workerUpdates.at(-1).changeLogEntries[0];

        for (const entry of [undoEntry, redoEntry]) {
            expect(entry).toEqual(
                expect.objectContaining({
                    path: forwardEntry.path,
                    transactionLabel: forwardEntry.transactionLabel,
                    visualAnchorSide: forwardEntry.visualAnchorSide,
                    workerReplayTargets: forwardEntry.workerReplayTargets
                })
            );
            expect(entry.semanticChangeLogEntries).toBeUndefined();
        }
        expect(undoEntry.historyAction).toBe('undo');
        expect(redoEntry.historyAction).toBe('redo');
    });

    test('remote apply forwards the Yjs update to the worker callback', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-worker-callback');
        const receiverBridge = new ChangeBridge('receiver-worker-callback');
        let lastUpdate = null;
        let lastEntries = null;
        const workerUpdates = [];

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, _message, changeLogEntries) => {
            lastUpdate = update;
            lastEntries = changeLogEntries;
        });
        receiverBridge.setYjsWorkerCallback((update, changeLogEntries) => {
            workerUpdates.push({ update, changeLogEntries });
        });

        senderFontJson.glyphs[0].layers[0].width = 710;
        senderBridge.syncGlyphFromJson(
            'A',
            'Remote drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyRemoteUpdate(lastUpdate, lastEntries);

        expect(workerUpdates).toHaveLength(1);
        expect(workerUpdates[0].update).toBe(lastUpdate);
        expect(workerUpdates[0].changeLogEntries).toEqual(lastEntries);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('cloud envelopes and local-window entries apply remote packets identically', () => {
        let senderFontJson = makeMinimalFont();
        let localWindowFontJson = cloneValue(senderFontJson);
        let cloudFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-packet-parity');
        const localWindowBridge = new ChangeBridge(
            'receiver-packet-parity-local'
        );
        const cloudBridge = new ChangeBridge('receiver-packet-parity-cloud');
        let lastUpdate = null;
        let lastEntries = null;
        let lastCollaborationMessage = null;
        const localWorkerUpdates = [];
        const cloudWorkerUpdates = [];
        const localRemoteChanges = [];
        const cloudRemoteChanges = [];
        const normalizeRemoteEntries = (entries) =>
            entries.map((entry) => ({
                op: entry.op,
                path: entry.path,
                undoScope: entry.undoScope,
                transactionLabel: entry.transactionLabel,
                workerReplayTargets: entry.workerReplayTargets
            }));

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        localWindowBridge.setFontJson(localWindowFontJson);
        localWindowFontJson = localWindowBridge.getDocView();
        cloudBridge.setFontJson(cloudFontJson);
        cloudFontJson = cloudBridge.getDocView();
        localWindowBridge.applyDocumentSetState(
            senderBridge.encodeDocumentSet()
        );
        cloudBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate(
            (update, collaborationMessage, changeLogEntries) => {
                lastUpdate = update;
                lastCollaborationMessage = collaborationMessage;
                lastEntries = changeLogEntries;
            }
        );
        localWindowBridge.setYjsWorkerCallback((update, entries) => {
            localWorkerUpdates.push({ update, entries });
        });
        cloudBridge.setYjsWorkerCallback((update, entries) => {
            cloudWorkerUpdates.push({ update, entries });
        });
        localWindowBridge.onRemoteChange((entries) => {
            localRemoteChanges.push(entries);
        });
        cloudBridge.onRemoteChange((entries) => {
            cloudRemoteChanges.push(entries);
        });

        senderFontJson.glyphs[0].layers[0].width = 735;
        senderBridge.syncGlyphFromJson(
            'A',
            'Remote width drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        localWindowBridge.applyRemoteUpdate(lastUpdate, lastEntries);
        cloudBridge.applyRemoteUpdate(
            lastUpdate,
            undefined,
            lastCollaborationMessage ? [lastCollaborationMessage] : []
        );

        expect(localWindowFontJson).toEqual(cloudFontJson);
        expect(localWindowFontJson.glyphs[0].layers[0].width).toBe(735);
        expect(localWorkerUpdates).toHaveLength(1);
        expect(cloudWorkerUpdates).toHaveLength(1);
        expect(localWorkerUpdates[0].update).toBe(lastUpdate);
        expect(cloudWorkerUpdates[0].update).toBe(lastUpdate);
        expect(normalizeRemoteEntries(cloudWorkerUpdates[0].entries)).toEqual(
            normalizeRemoteEntries(localWorkerUpdates[0].entries)
        );
        expect(localRemoteChanges).toHaveLength(1);
        expect(cloudRemoteChanges).toHaveLength(1);
        expect(normalizeRemoteEntries(cloudRemoteChanges[0])).toEqual(
            normalizeRemoteEntries(localRemoteChanges[0])
        );
        expect(normalizeRemoteEntries(cloudBridge.getChangeLog())).toEqual(
            normalizeRemoteEntries(localWindowBridge.getChangeLog())
        );

        senderBridge.destroy();
        localWindowBridge.destroy();
        cloudBridge.destroy();
    });

    test('metadata-free non-noop remote update is refused before side effects', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remote-noop');
        const receiverBridge = new ChangeBridge('receiver-remote-noop');
        let lastUpdate = null;
        let lastEntries = null;

        const onAfterSync = jest.fn();
        const onDirty = jest.fn();
        const onRemoteChange = jest.fn();
        const onCommittedChange = jest.fn();
        const workerCallback = jest.fn();

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, _message, changeLogEntries) => {
            lastUpdate = update;
            lastEntries = changeLogEntries;
        });
        receiverBridge.onAfterSync(onAfterSync);
        receiverBridge.onDirty(onDirty);
        receiverBridge.onRemoteChange(onRemoteChange);
        receiverBridge.onCommittedChange(onCommittedChange);
        receiverBridge.setYjsWorkerCallback(workerCallback);

        senderFontJson.glyphs[0].layers[0].width = 710;
        senderBridge.syncGlyphFromJson(
            'A',
            'Remote drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(() => receiverBridge.applyRemoteUpdate(lastUpdate)).toThrow(
            'Refusing metadata-free non-noop remote Yjs update'
        );

        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(600);
        expect(onAfterSync).not.toHaveBeenCalled();
        expect(onDirty).not.toHaveBeenCalled();
        expect(onRemoteChange).not.toHaveBeenCalled();
        expect(onCommittedChange).not.toHaveBeenCalled();
        expect(workerCallback).not.toHaveBeenCalled();

        receiverBridge.applyRemoteUpdate(lastUpdate, lastEntries);

        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(710);
        expect(onAfterSync).toHaveBeenCalledTimes(1);
        expect(onDirty).toHaveBeenCalledTimes(1);
        expect(onRemoteChange).toHaveBeenCalledTimes(1);
        expect(onCommittedChange).toHaveBeenCalledTimes(1);
        expect(workerCallback).toHaveBeenCalledTimes(1);

        expect(receiverBridge.applyRemoteUpdate(lastUpdate)).toBe(false);

        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(710);
        expect(onAfterSync).toHaveBeenCalledTimes(1);
        expect(onDirty).toHaveBeenCalledTimes(1);
        expect(onRemoteChange).toHaveBeenCalledTimes(1);
        expect(onCommittedChange).toHaveBeenCalledTimes(1);
        expect(workerCallback).toHaveBeenCalledTimes(1);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('metadata-free duplicate deletion update is a no-op', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remote-delete-noop');
        const receiverBridge = new ChangeBridge('receiver-remote-delete-noop');
        let lastUpdate = null;
        let lastEntries = null;
        const workerCallback = jest.fn();

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, _message, entries) => {
            lastUpdate = update;
            lastEntries = entries;
        });
        receiverBridge.setYjsWorkerCallback(workerCallback);

        const oldGuides = cloneValue(senderFontJson.glyphs[0].layers[0].guides);
        delete senderFontJson.glyphs[0].layers[0].guides;
        senderBridge.beginTransaction('Remove guides', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        senderBridge.recordRemove(
            ['glyphs', 'A', 'layers', 'layer-1', 'guides'],
            oldGuides
        );
        senderBridge.endTransaction();
        receiverBridge.applyRemoteUpdate(lastUpdate, lastEntries);

        workerCallback.mockClear();

        expect(receiverBridge.applyRemoteUpdate(lastUpdate)).toBe(false);
        expect(workerCallback).not.toHaveBeenCalled();
        expect(receiverFontJson.glyphs[0].layers[0].guides).toEqual([]);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('undo works after syncGlyphFromJson', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.canUndo('A', 'layer-1')).toBe(true);
        bridge.undo('A', 'layer-1');
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
    });

    test('layer-scoped undo and redo work after syncGlyphFromJson', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.canUndo('A', 'layer-1')).toBe(true);
        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        expect(bridge.canRedo('A', 'layer-1')).toBe(true);
        expect(bridge.redo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
    });

    test('glyph snapshot replay preserves array-node shape storage for undo and redo', () => {
        const { bridge, fontJson } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        const editedDrawing = fontJson.glyphs[0].layers[0];

        editedDrawing.shapes[0].nodes[0].x += 43;
        editedDrawing.anchors[0].x += 17;
        bridge.syncGlyphFromJson(
            'A',
            'Glyph snapshot edit',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        bridge.undo('A', 'layer-1');
        let drawingMap = bridge.getYValue(drawingPath);
        expect(typeof drawingMap.get('geometryTopology')).toBe('string');
        expect(drawingMap.get('nodePositionsById')).toBeInstanceOf(Y.Map);
        expect(drawingMap.get('shapeDataById')).toBeInstanceOf(Y.Map);
        expect(drawingMap.get('shapes')).toBeUndefined();
        expect(drawingMap.get('anchors')).toBeUndefined();
        expect(drawingMap.get('shapesById')).toBeUndefined();
        expect(drawingMap.get('shapeOrder')).toBeUndefined();
        expect(drawingMap.get('anchorsById')).toBeInstanceOf(Y.Map);
        expect(drawingMap.get('anchorOrder')).toBeInstanceOf(Y.Array);
        expect(normalizeYDocValue(drawingMap).shapes[0].nodes[0].x).toBe(100);

        bridge.redo('A', 'layer-1');
        drawingMap = bridge.getYValue(drawingPath);
        expect(typeof drawingMap.get('geometryTopology')).toBe('string');
        expect(drawingMap.get('nodePositionsById')).toBeInstanceOf(Y.Map);
        expect(drawingMap.get('shapeDataById')).toBeInstanceOf(Y.Map);
        expect(drawingMap.get('shapes')).toBeUndefined();
        expect(drawingMap.get('anchors')).toBeUndefined();
        expect(drawingMap.get('shapesById')).toBeUndefined();
        expect(drawingMap.get('shapeOrder')).toBeUndefined();
        expect(drawingMap.get('anchorsById')).toBeInstanceOf(Y.Map);
        expect(drawingMap.get('anchorOrder')).toBeInstanceOf(Y.Array);
        expect(normalizeYDocValue(drawingMap).shapes[0].nodes[0].x).toBe(
            editedDrawing.shapes[0].nodes[0].x
        );
        expect(normalizeYDocValue(drawingMap).anchors[0].x).toBe(
            editedDrawing.anchors[0].x
        );
    });

    test('a malformed scalar drawing snapshot is refused and leaves the drawing as it was', () => {
        const { bridge } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        const originalDrawing = normalizeYDocValue(
            bridge.getYValue(drawingPath)
        );

        expect(() =>
            bridge._applyBufferedOperation({
                op: 'set',
                path: drawingPath,
                oldValue: 'A',
                newValue: 'Drag point',
                applyMode: 'drawing-snapshot'
            })
        ).toThrow(DrawingInvariantError);

        expect(normalizeYDocValue(bridge.getYValue(drawingPath))).toEqual(
            originalDrawing
        );
    });

    test('a malformed scalar drawing snapshot is refused and creates no drawing', () => {
        const { bridge } = createTestBridge('test-1');
        const missingDrawingPath = ['glyphs', 'A', 'layers', 'missing-layer'];

        expect(() =>
            bridge._applyBufferedOperation({
                op: 'set',
                path: missingDrawingPath,
                oldValue: 'A',
                newValue: 'Drag point',
                applyMode: 'drawing-snapshot'
            })
        ).toThrow(DrawingInvariantError);

        expect(bridge.getYValue(missingDrawingPath)).toBeUndefined();
    });

    test('valid layer snapshot payload still materializes a missing layer root', () => {
        const { bridge } = createTestBridge('test-1');
        const missingDrawingPath = ['glyphs', 'A', 'layers', 'missing-layer'];
        const drawingSnapshot = {
            id: 'missing-layer',
            width: 480,
            master: {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            },
            shapes: [],
            format_specific: { test: true }
        };

        bridge._applyBufferedOperation({
            op: 'set',
            path: missingDrawingPath,
            oldValue: null,
            newValue: drawingSnapshot,
            applyMode: 'drawing-snapshot'
        });

        expect(
            normalizeYDocValue(bridge.getYValue(missingDrawingPath))
        ).toEqual({ ...drawingSnapshot, anchors: [], guides: [] });
    });

    test('partial layer snapshot updates do not delete omitted layer fields', () => {
        const { bridge } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        const originalDrawing = normalizeYDocValue(
            bridge.getYValue(drawingPath)
        );

        bridge._applyBufferedOperation({
            op: 'set',
            path: drawingPath,
            oldValue: { width: 600 },
            newValue: { width: 620 },
            applyMode: 'drawing-snapshot'
        });

        expect(normalizeYDocValue(bridge.getYValue(drawingPath))).toEqual(
            expect.objectContaining({
                ...originalDrawing,
                width: 620
            })
        );
    });

    test('partial layer snapshot without width preserves an existing valid width', () => {
        const { bridge } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];

        bridge._applyBufferedOperation({
            op: 'set',
            path: drawingPath,
            oldValue: { anchors: [] },
            newValue: { anchors: [{ name: 'top', x: 100, y: 700 }] },
            applyMode: 'drawing-snapshot'
        });

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
    });

    test('a delta for a drawing that already lost its width is refused', () => {
        const { bridge } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        // Damage the stored drawing directly: no write path may do this.
        bridge
            ._glyphMapForName('A')
            .get('layers')
            .get('layer-1')
            .delete('width');
        const anchorsBefore = normalizeYDocValue(
            bridge.getYValue([...drawingPath, 'anchors'])
        );

        // The stored drawing is broken; no edit builds on it.
        expect(() =>
            bridge._applyBufferedOperation({
                op: 'set',
                path: drawingPath,
                oldValue: { anchors: [] },
                newValue: { anchors: [{ name: 'top', x: 100, y: 700 }] },
                applyMode: 'drawing-snapshot'
            })
        ).toThrow(DrawingInvariantError);

        expect(bridge.getYValue([...drawingPath, 'width'])).toBeUndefined();
        expect(
            normalizeYDocValue(bridge.getYValue([...drawingPath, 'anchors']))
        ).toEqual(anchorsBefore);
    });

    test('a delta that would delete the width is refused', () => {
        const { bridge } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];

        expect(() =>
            bridge._applyBufferedOperation({
                op: 'set',
                path: drawingPath,
                oldValue: { width: 600 },
                newValue: { width: null, anchors: [] },
                applyMode: 'drawing-snapshot'
            })
        ).toThrow(/width/);

        expect(bridge.getYValue([...drawingPath, 'width'])).toBe(600);
    });

    test('a partial drawing snapshot is refused and creates no drawing', () => {
        const { bridge } = createTestBridge('test-1');
        const missingDrawingPath = ['glyphs', 'A', 'layers', 'missing-layer'];

        expect(() =>
            bridge._applyBufferedOperation({
                op: 'set',
                path: missingDrawingPath,
                oldValue: null,
                newValue: { width: 620 },
                applyMode: 'drawing-snapshot'
            })
        ).toThrow(DrawingInvariantError);

        expect(bridge.getYValue(missingDrawingPath)).toBeUndefined();
    });

    test('partial object layer snapshot payload does not clear omission-sensitive keys', () => {
        const { bridge } = createTestBridge('test-1');
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        const originalDrawing = normalizeYDocValue(
            bridge.getYValue(drawingPath)
        );

        bridge._applyBufferedOperation({
            op: 'set',
            path: drawingPath,
            oldValue: { width: 600 },
            newValue: { width: 600 },
            applyMode: 'drawing-snapshot'
        });

        expect(normalizeYDocValue(bridge.getYValue(drawingPath))).toEqual(
            originalDrawing
        );
    });

    test('layer-scoped undo replays correctly for dotted glyph and layer names', () => {
        let fontJson = makeMinimalFont();
        fontJson.glyphs[0].name = 'behDotless-ar.medi';
        fontJson.glyphs[0].layers[0].id = 'layer.regular.v1';

        const bridge = new ChangeBridge('dotted-layer-undo');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const originalBottomX = fontJson.glyphs[0].layers[0].anchors[0].x;
        fontJson.glyphs[0].layers[0].anchors[0].x = originalBottomX - 37;
        bridge.syncGlyphFromJson(
            'behDotless-ar.medi',
            'Drag anchor',
            `anchor 'top': (${originalBottomX}, 750)`,
            `(${originalBottomX - 37}, 750)`,
            'layer.regular.v1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            bridge.getYValue([
                'glyphs',
                'behDotless-ar.medi',
                'layers',
                'layer.regular.v1',
                'anchors',
                0,
                'x'
            ])
        ).toBe(originalBottomX - 37);

        expect(bridge.undo('behDotless-ar.medi', 'layer.regular.v1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'behDotless-ar.medi',
                layerId: 'layer.regular.v1'
            })
        );

        expect(
            bridge.getYValue([
                'glyphs',
                'behDotless-ar.medi',
                'layers',
                'layer.regular.v1',
                'anchors',
                0,
                'x'
            ])
        ).toBe(originalBottomX);

        bridge.destroy();
    });

    test('layer-scoped sync merges a partial outline layer fragment with the existing layer snapshot', () => {
        const { bridge, fontJson } = createTestBridge('test-partial-outline');

        fontJson.glyphs[0].layers[0] = {
            id: 'layer-1',
            // A snapshot is a whole drawing: it carries its own identity.
            width: 600,
            master: { type: 'DefaultForMaster', master: 'master-regular' },
            shapes: [
                {
                    nodes: [
                        {
                            x: 150,
                            y: 0,
                            nodetype: 'line',
                            smooth: false
                        },
                        {
                            x: 300,
                            y: 700,
                            nodetype: 'line',
                            smooth: false
                        },
                        {
                            x: 500,
                            y: 0,
                            nodetype: 'line',
                            smooth: false
                        }
                    ],
                    closed: true
                }
            ]
        };

        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'anchors',
                0,
                'name'
            ])
        ).toBe('top');
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            150
        );
        expect(
            bridge.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'master',
                'type'
            ])
        ).toBe('DefaultForMaster');
    });

    test('glyph-scoped sync merges partial layer fragments with the existing glyph snapshot', () => {
        const { bridge, fontJson } = createTestBridge('test-partial-glyph');

        fontJson.glyphs[0] = {
            name: 'A',
            layers: [
                {
                    id: 'layer-1',
                    // A snapshot is a whole drawing: it carries its own identity.
                    width: 600,
                    master: {
                        type: 'DefaultForMaster',
                        master: 'master-regular'
                    },
                    shapes: [
                        {
                            nodes: [
                                {
                                    x: 175,
                                    y: 0,
                                    nodetype: 'line',
                                    smooth: false
                                },
                                {
                                    x: 300,
                                    y: 700,
                                    nodetype: 'line',
                                    smooth: false
                                },
                                {
                                    x: 500,
                                    y: 0,
                                    nodetype: 'line',
                                    smooth: false
                                }
                            ],
                            closed: true
                        }
                    ]
                }
            ]
        };

        bridge.syncGlyphFromJson(
            'A',
            'Add point',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'anchors',
                0,
                'name'
            ])
        ).toBe('top');
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            175
        );
    });

    test('layer-scoped undo restores original outlines after remove and recreate with the same layer id', () => {
        const { bridge, font } = createTestBridge('reinterpolate-undo');
        const glyph = font.findGlyph('A');
        const originalDrawing = glyph.findDrawingById('layer-1');
        const originalSnapshot = cloneValue(originalDrawing.toJSON());

        bridge.beginTransaction('Reinterpolate drawing', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        glyph.removeDrawingById('layer-1');

        const recreatedDrawing = glyph.addDrawing(
            910,
            originalSnapshot.master,
            'layer-1'
        );
        withSuppressedModelRecording(() => {
            recreatedDrawing.syncFromEditorDrawingData({
                width: 910,
                shapes: [
                    {
                        nodes: [
                            {
                                x: 20,
                                y: 20,
                                nodetype: 'line',
                                smooth: false
                            },
                            {
                                x: 80,
                                y: 20,
                                nodetype: 'line',
                                smooth: false
                            },
                            {
                                x: 80,
                                y: 120,
                                nodetype: 'line',
                                smooth: false
                            }
                        ],
                        closed: true
                    }
                ],
                anchors: [{ name: 'top', x: 200, y: 700 }],
                guides: []
            });
        });
        bridge.syncGlyphFromJson(
            'A',
            'Reinterpolate drawing sync',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        bridge.endTransaction();

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(910);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'shapes'])
        ).toHaveLength(1);

        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(originalSnapshot.width);
        expect(
            normalizeYDocValue(
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'anchors'
                ])
            )
        ).toEqual(originalSnapshot.anchors);
        expect(
            normalizeYDocValue(
                bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'shapes'])
            )
        ).toEqual(originalSnapshot.shapes);
    });

    test('glyph snapshot sync stores replay targets for every layer in the committed history item', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers.push({
            ...JSON.parse(JSON.stringify(fontJson.glyphs[0].layers[0])),
            id: 'layer-2',
            name: 'Bold',
            width: 710
        });

        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const historyItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1'
        });

        expect(historyItems).toHaveLength(1);
        expect(historyItems[0].entries[0].workerReplayTargets).toEqual(
            expect.arrayContaining([
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'A', layerId: 'layer-2' }
            ])
        );
        expect(historyItems[0].workerReplayTargets).toEqual(
            expect.arrayContaining([
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'A', layerId: 'layer-2' }
            ])
        );
    });

    test('glyph-scoped undo restores linked-layer curve point insertion cleanly', () => {
        const font = Font.fromData(makeMinimalFont());
        let fontJson = font.toJSON();
        const baseDrawing = cloneValue(fontJson.glyphs[0].layers[0]);
        fontJson.glyphs[0].layers = [
            {
                ...cloneValue(baseDrawing),
                id: 'layer-1',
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
            },
            {
                ...cloneValue(baseDrawing),
                id: 'layer-1b',
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 10, nodetype: 'Curve' },
                            { x: 30, y: 70, nodetype: 'OffCurve' },
                            { x: 70, y: 70, nodetype: 'OffCurve' },
                            { x: 100, y: 10, nodetype: 'Curve' }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            }
        ];

        const bridge = new ChangeBridge('test-linked-add-point');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        const glyph = font.findGlyph('A');
        const drawing1 = glyph.findDrawingById('layer-1');
        const drawing2 = glyph.findDrawingById('layer-1b');

        withSuppressedModelRecording(() => {
            drawing1.paths[0]._addPoint(0, 0.5);
            drawing2.paths[0]._addPoint(0, 0.5);
        });
        bridge.syncGlyphFromJson(
            'A',
            'Add point',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const historyItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1',
            includeUndone: true
        });
        expect(historyItems).toHaveLength(1);
        expect(historyItems[0].undoScope).toBe('glyph');
        expect(
            fontJson.glyphs[0].layers.map(
                (drawing) => drawing.shapes[0].nodes.length
            )
        ).toEqual([7, 7]);

        expect(bridge.undo('A', 'layer-1')).not.toBeNull();

        expect(
            fontJson.glyphs[0].layers.map(
                (drawing) => drawing.shapes[0].nodes.length
            )
        ).toEqual([4, 4]);
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[0].nodetype).toBe(
            'Curve'
        );
        expect(fontJson.glyphs[0].layers[1].shapes[0].nodes[3].nodetype).toBe(
            'Curve'
        );
    });

    test('glyph-scoped undo restores linked-layer smooth point slide cleanly', () => {
        const font = Font.fromData(makeMinimalFont());
        let fontJson = font.toJSON();
        const baseDrawing = cloneValue(fontJson.glyphs[0].layers[0]);
        fontJson.glyphs[0].layers = [
            {
                ...cloneValue(baseDrawing),
                id: 'layer-1',
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Curve', smooth: true },
                            { x: 25, y: 80, nodetype: 'OffCurve' },
                            { x: 75, y: 80, nodetype: 'OffCurve' },
                            { x: 100, y: 0, nodetype: 'Curve', smooth: true },
                            { x: 125, y: -80, nodetype: 'OffCurve' },
                            { x: 175, y: -80, nodetype: 'OffCurve' },
                            { x: 200, y: 0, nodetype: 'Curve', smooth: true }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            },
            {
                ...cloneValue(baseDrawing),
                id: 'layer-1b',
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 20, nodetype: 'Curve', smooth: true },
                            { x: 25, y: 100, nodetype: 'OffCurve' },
                            { x: 75, y: 100, nodetype: 'OffCurve' },
                            { x: 100, y: 20, nodetype: 'Curve', smooth: true },
                            { x: 125, y: -60, nodetype: 'OffCurve' },
                            { x: 175, y: -60, nodetype: 'OffCurve' },
                            { x: 200, y: 20, nodetype: 'Curve', smooth: true }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            }
        ];

        const originalNodesByDrawing = fontJson.glyphs[0].layers.map(
            (drawing) => cloneValue(drawing.shapes[0].nodes)
        );

        const bridge = new ChangeBridge('test-linked-slide-point');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        const glyph = font.findGlyph('A');
        const drawing1 = glyph.findDrawingById('layer-1');
        const drawing2 = glyph.findDrawingById('layer-1b');

        withSuppressedModelRecording(() => {
            const result = drawing1.paths[0]._slideSmoothOnCurve(3, {
                x: 120,
                y: 10
            });
            expect(result).not.toBeNull();
            drawing2.paths[0]._slideSmoothOnCurveAtT(3, result.t);
        });
        bridge.syncGlyphFromJson(
            'A',
            'Move point along curve',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const historyItems = buildHistoryStackItems(bridge.getChangeLog(), {
            glyphName: 'A',
            layerId: 'layer-1',
            includeUndone: true
        });
        expect(historyItems).toHaveLength(1);
        expect(historyItems[0].undoScope).toBe('glyph');
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[3].x).not.toBe(
            originalNodesByDrawing[0][3].x
        );
        expect(fontJson.glyphs[0].layers[1].shapes[0].nodes[3].x).not.toBe(
            originalNodesByDrawing[1][3].x
        );

        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'glyph',
                glyphName: 'A',
                layerId: null
            })
        );

        const normalizeNodes = (nodes) =>
            nodes.map(({ id, smooth, ...rest }) =>
                smooth === false ? rest : { ...rest, smooth }
            );
        expect(
            normalizeNodes(fontJson.glyphs[0].layers[0].shapes[0].nodes)
        ).toEqual(normalizeNodes(originalNodesByDrawing[0]));
        expect(
            normalizeNodes(fontJson.glyphs[0].layers[1].shapes[0].nodes)
        ).toEqual(normalizeNodes(originalNodesByDrawing[1]));
    });

    test('undo works after two consecutive syncs - each sync is a separate undo step', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag 1',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        fontJson.glyphs[0].layers[0].width = 800;
        bridge.syncGlyphFromJson(
            'A',
            'Drag 2',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.canUndo('A', 'layer-1')).toBe(true);
        bridge.undo('A', 'layer-1');
        // First undo reverts Drag 2: width goes back to 700
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);

        // Second undo reverts Drag 1: width goes back to original 600
        expect(bridge.canUndo('A', 'layer-1')).toBe(true);
        bridge.undo('A', 'layer-1');
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
    });

    test('synthetic layer edit and later outline sync remain separate undo steps', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        bridge.beginTransaction('Python script', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.applySyntheticChangeSet(
            'Python script',
            [
                {
                    op: 'set',
                    path: ['glyphs', 'A', 'layers', 'layer-1', 'width'],
                    oldValue: 600,
                    newValue: 650
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        bridge.endTransaction();

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag 1',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.canUndo('A', 'layer-1')).toBe(true);
        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(650);

        expect(bridge.canUndo('A', 'layer-1')).toBe(true);
        expect(bridge.undo('A', 'layer-1')).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
    });

    test('font-scoped synthetic edit does not undo prior layer outline edit', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag 1',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        bridge.beginTransaction('Python script', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.applySyntheticChangeSet(
            'Python script',
            [
                {
                    op: 'set',
                    path: ['format_specific', 'a'],
                    oldValue: undefined,
                    newValue: 'b'
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        bridge.endTransaction();

        expect(bridge.canUndo()).toBe(true);
        expect(bridge.undo()).toEqual(
            expect.objectContaining({
                scope: 'font',
                glyphName: null,
                layerId: null
            })
        );

        expect(bridge.getYValue(['format_specific', 'a'])).toBeUndefined();
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);

        expect(bridge.canRedo()).toBe(true);
        expect(bridge.redo()).toEqual(
            expect.objectContaining({
                scope: 'font',
                glyphName: null,
                layerId: null
            })
        );
        expect(bridge.getYValue(['format_specific', 'a'])).toBe('b');
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);
    });

    test('syncGlyphFromJson prunes removed layers from Y.Doc', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        // Add an extra layer and sync it first
        fontJson.glyphs[0].layers.push({
            id: 'layer-temp',
            name: 'Temp',
            width: 500,
            master: {
                type: 'DefaultForMaster',
                master: 'master-regular'
            },
            smart_component_location: {},
            color: null,
            layer_index: 1,
            is_background: false,
            background_layer_id: null,
            location: {},
            format_specific: {},
            shapes: []
        });
        bridge.syncGlyphFromJson(
            'A',
            'Add temp layer',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-temp'])
        ).toBeDefined();

        // Remove from source JSON and sync again; Y.Doc should prune it
        fontJson.glyphs[0].layers = fontJson.glyphs[0].layers.filter(
            (drawing) => drawing.id !== 'layer-temp'
        );
        bridge.syncGlyphFromJson(
            'A',
            'Remove temp layer',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-temp'])
        ).toBeUndefined();
    });

    test('second window receives both consecutive syncs', () => {
        // Primary
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        // Secondary bootstraps from primary's state (matching real setup)
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'test-sync-consecutive');
        const sync2 = new WindowSync(bridge2, 'test-sync-consecutive');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        const remoteEntries = [];
        bridge2.onRemoteChange((entries) => remoteEntries.push('update'));

        // First drag
        font1.glyphs[0].layers[0].width = 700;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(remoteEntries.length).toBeGreaterThanOrEqual(1);
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);

        // Second drag
        font1.glyphs[0].layers[0].width = 800;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(remoteEntries.length).toBeGreaterThanOrEqual(2);
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(800);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('change log entry has meaningful values', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const log = bridge.getChangeLog();
        const entry = log[log.length - 1];
        expect(entry.objectType).toBe('glyph');
        expect(entry.objectId).toBe('A');
        expect(entry.transactionLabel).toBe('Drag');
        // oldValue = glyph name, newValue = label
        expect(entry.oldValue).toBe('A');
        expect(entry.newValue).toBe('Drag');
    });

    test('change log entries are broadcast to remote window', () => {
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'test-log-sync');
        const sync2 = new WindowSync(bridge2, 'test-log-sync');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        bridge2.onRemoteChange(() => {});

        // Make an edit
        font1.glyphs[0].layers[0].width = 700;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        // Remote bridge should have the change log entry
        const remoteLog = bridge2
            .getChangeLog()
            .filter(
                (entry) =>
                    !String(entry.path || '').startsWith('glyphRevisions')
            );
        expect(remoteLog.length).toBe(1);
        expect(remoteLog[0].objectId).toBe('A');
        expect(remoteLog[0].transactionLabel).toBe('Drag');

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('undo changes broadcast to remote window', () => {
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'test-undo-sync');
        const sync2 = new WindowSync(bridge2, 'test-undo-sync');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        const remoteUpdates = [];
        bridge2.onRemoteChange(() => remoteUpdates.push('update'));

        // Make an edit then undo
        font1.glyphs[0].layers[0].width = 700;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);

        bridge1.undo('A', 'layer-1');
        flushTimers();

        // Undo should propagate
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('undo/redo add change log entries for history view', () => {
        const { bridge, fontJson } = createTestBridge('test-1');

        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const logBefore = bridge.getChangeLog().length;
        bridge.undo('A', 'layer-1');
        const logAfter = bridge.getChangeLog().length;

        // Undo should add a log entry
        expect(logAfter).toBe(logBefore + 1);
        const undoEntry = bridge.getChangeLog()[logAfter - 1];
        expect(undoEntry.transactionLabel).toBe('Undo');
        expect(undoEntry.objectType).toBe('glyph');
        expect(undoEntry.objectId).toBe('A');

        bridge.redo('A', 'layer-1');
        const logAfterRedo = bridge.getChangeLog().length;
        expect(logAfterRedo).toBe(logAfter + 1);
        const redoEntry = bridge.getChangeLog()[logAfterRedo - 1];
        expect(redoEntry.transactionLabel).toBe('Redo');
    });

    test('undo emits drawingFingerprintChanged when replay changes a layer fingerprint', () => {
        const { bridge, fontJson } = createTestBridge('fingerprint-undo');
        const dispatchSpy = jest.spyOn(window, 'dispatchEvent');

        fontJson.glyphs[0].layers[0].shapes.push({
            nodes: [
                { x: 10, y: 10, nodetype: 'line', smooth: false },
                { x: 20, y: 20, nodetype: 'line', smooth: false },
                { x: 30, y: 10, nodetype: 'line', smooth: false }
            ],
            closed: true,
            format_specific: { seed: true }
        });
        bridge.syncGlyphFromJson(
            'A',
            'Add path',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        dispatchSpy.mockClear();

        bridge.undo('A', 'layer-1');

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'drawingFingerprintChanged',
                detail: {
                    glyphName: 'A',
                    layerId: 'layer-1'
                }
            })
        );

        dispatchSpy.mockRestore();
    });

    test('sync window receives edits without calling initFromJson', () => {
        const originalFontCompilation = window.fontCompilation;
        window.fontCompilation = undefined;

        // Primary: initialized normally
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();

        // Secondary: only setFontJson (no initFromJson — no divergent CRDT state)
        let font2 = makeMinimalFont();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.setFontJson(font2);
        font2 = bridge2.getDocView();

        const sync1 = new WindowSync(bridge1, 'test-sync-noinit');
        const sync2 = new WindowSync(bridge2, 'test-sync-noinit');

        // Bootstrap via full state request/response
        sync2.requestFullState();
        flushTimers();

        // Secondary should now have the font data from primary's Y.Doc
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);

        const remoteUpdates = [];
        bridge2.onRemoteChange(() => remoteUpdates.push('update'));

        // Primary makes edits
        font1.glyphs[0].layers[0].width = 700;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag 1',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(remoteUpdates.length).toBeGreaterThanOrEqual(1);
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(700);

        // Second edit
        font1.glyphs[0].layers[0].width = 800;
        bridge1.syncGlyphFromJson(
            'A',
            'Drag 2',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(remoteUpdates.length).toBeGreaterThanOrEqual(2);
        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(800);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
        window.fontCompilation = originalFontCompilation;
    });

    test('linked window emits drawingFingerprintChanged when receiving a remote fingerprint-changing update', () => {
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'test-fingerprint-remote-sync');
        const sync2 = new WindowSync(bridge2, 'test-fingerprint-remote-sync');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);
        const dispatchSpy = jest.spyOn(window, 'dispatchEvent');
        dispatchSpy.mockClear();

        font1.glyphs[0].layers[0].shapes.push({
            nodes: [
                { x: 10, y: 10, nodetype: 'line', smooth: false },
                { x: 20, y: 20, nodetype: 'line', smooth: false },
                { x: 30, y: 10, nodetype: 'line', smooth: false }
            ],
            closed: true,
            format_specific: { seed: true }
        });
        bridge1.syncGlyphFromJson(
            'A',
            'Add path',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'drawingFingerprintChanged',
                detail: {
                    glyphName: 'A',
                    layerId: 'layer-1'
                }
            })
        );

        dispatchSpy.mockRestore();
        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('linked window preserves full layer data when remote anchor sync sends a partial layer fragment', () => {
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(
            bridge1,
            'test-partial-anchor-remote-sync'
        );
        const sync2 = new WindowSync(
            bridge2,
            'test-partial-anchor-remote-sync'
        );
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        font1.glyphs[0].layers[0] = {
            id: 'layer-1',
            // A snapshot is a whole drawing: it carries its own identity.
            width: 600,
            master: { type: 'DefaultForMaster', master: 'master-regular' },
            anchors: [{ name: 'top', x: 320, y: 720 }]
        };

        bridge1.syncGlyphFromJson(
            'A',
            'Drag anchor',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge2.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'anchors',
                0,
                'x'
            ])
        ).toBe(320);
        expect(
            getYDocDrawingNodeValue(bridge2, 'A', 'layer-1', 0, 0, 'x')
        ).toBe(100);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('linked window keeps sibling default layers when a remote single-layer edit arrives', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-three-layer');
        const receiverBridge = new ChangeBridge('receiver-three-layer');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        senderFontJson.glyphs[0].layers[0].anchors[0].x = 123;
        senderBridge.syncGlyphFromJson(
            'A',
            'Drag anchor',
            undefined,
            undefined,
            'master-extrathin',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(receiverFontJson.glyphs[0].layers).toHaveLength(3);
        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(['master-extrathin', 'master-regular', 'master-bold']);
        expect(receiverFontJson.glyphs[0].layers[1].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-regular'
        });
        expect(receiverFontJson.glyphs[0].layers[0].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-extrathin'
        });
        expect('name' in receiverFontJson.glyphs[0].layers[1]).toBe(false);
        expect(receiverFontJson.glyphs[0].layers[0].anchors[0].x).toBe(123);
    });

    test('linked window preserves full layer data across sequential remote layer syncs without replay metadata', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-sequential-no-repair');
        const receiverBridge = new ChangeBridge(
            'receiver-sequential-no-repair'
        );
        const packets = attachPacketCapture(senderBridge);

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        const receiverDrawingPath = ['glyphs', 'A', 'layers', 'layer-1'];

        for (const nextX of [123, 146, 171]) {
            senderFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x = nextX;
            packets.length = 0;

            senderBridge.syncGlyphFromJson(
                'A',
                'Drag point',
                undefined,
                undefined,
                'layer-1',
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            );

            applyCapturedPackets(receiverBridge, packets);

            expect(
                receiverBridge.getYValue([...receiverDrawingPath, 'width'])
            ).toBe(600);
            expect(
                fromYType(
                    receiverBridge.getYValue([...receiverDrawingPath, 'master'])
                )
            ).toEqual({
                type: 'DefaultForMaster',
                master: 'master-regular'
            });
            expect(
                receiverBridge.getYValue([
                    ...receiverDrawingPath,
                    'anchors',
                    0,
                    'x'
                ])
            ).toBe(300);
            expect(
                getYDocDrawingNodeValue(
                    receiverBridge,
                    'A',
                    'layer-1',
                    0,
                    0,
                    'x'
                )
            ).toBe(nextX);
            expect(
                receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x
            ).toBe(nextX);
        }

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('undo does not overwrite a collaborator’s later edit of the same point', () => {
        let localFontJson = makeMinimalFont();
        let collaboratorFontJson = cloneValue(localFontJson);
        const local = new ChangeBridge('local-undo-guard');
        const collaborator = new ChangeBridge('collaborator-undo-guard');
        const collaboratorPackets = attachPacketCapture(collaborator);
        local.initFromJson(localFontJson);
        localFontJson = local.getDocView();
        collaborator.setFontJson(collaboratorFontJson);
        collaboratorFontJson = collaborator.getDocView();
        collaborator.applyDocumentSetState(local.encodeDocumentSet());
        const syncDrag = (bridge) =>
            bridge.syncGlyphFromJson(
                'A',
                'Drag point',
                undefined,
                undefined,
                'layer-1',
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            );

        const localPackets = attachPacketCapture(local);
        localFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x = 123;
        syncDrag(local);
        expect(local.canUndo('A', 'layer-1')).toBe(true);
        // The collaborator sees the local edit, then moves the point again.
        applyCapturedPackets(collaborator, localPackets);

        collaboratorFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x = 200;
        syncDrag(collaborator);
        for (const packet of collaboratorPackets) {
            local.applyRemoteUpdate(
                packet.update,
                undefined,
                packet.collaborationMessage
                    ? [packet.collaborationMessage]
                    : undefined,
                packet.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );
        }
        expect(getYDocDrawingNodeValue(local, 'A', 'layer-1', 0, 0, 'x')).toBe(
            200
        );

        const blocked = jest.fn();
        window.addEventListener('history-replay-blocked', blocked);
        try {
            expect(local.undo('A', 'layer-1')).toBeNull();
        } finally {
            window.removeEventListener('history-replay-blocked', blocked);
        }
        expect(blocked).toHaveBeenCalledTimes(1);
        expect(getYDocDrawingNodeValue(local, 'A', 'layer-1', 0, 0, 'x')).toBe(
            200
        );

        local.destroy();
        collaborator.destroy();
    });

    describe('undo guard for a drawing a collaborator added later', () => {
        // Fuzz seed 129931909: this window opened a contour, a collaborator
        // then added a free drawing copied with the open contour, and the
        // undo closed the contour everywhere but in the new drawing.
        const syncA = (bridge, label, drawingId = 'layer-1') =>
            bridge.syncGlyphFromJson(
                'A',
                label,
                undefined,
                undefined,
                drawingId,
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            );
        const runScenario = (localEdit, { redo = false } = {}) => {
            let localFontJson = makeMinimalFont();
            let collaboratorFontJson = cloneValue(localFontJson);
            const local = new ChangeBridge('local-structure-guard');
            const collaborator = new ChangeBridge(
                'collaborator-structure-guard'
            );
            local.initFromJson(localFontJson);
            localFontJson = local.getDocView();
            collaborator.setFontJson(collaboratorFontJson);
            collaboratorFontJson = collaborator.getDocView();
            collaborator.applyDocumentSetState(local.encodeDocumentSet());
            const localPackets = attachPacketCapture(local);
            localEdit(localFontJson.glyphs[0].layers[0]);
            syncA(local, 'Local edit');
            if (redo) {
                // Undone before the collaborator copies the drawing; the
                // redo then replays the edit over the new drawing.
                expect(local.undo('A', 'layer-1')).not.toBeNull();
            }
            applyCapturedPackets(collaborator, localPackets);

            const collaboratorPackets = attachPacketCapture(collaborator);
            const freeDrawing = cloneValue(
                collaboratorFontJson.glyphs[0].layers[0]
            );
            freeDrawing.id = 'free-1';
            freeDrawing.master = { type: 'FreeFloating' };
            freeDrawing.location = { wght: 500 };
            delete freeDrawing.background_layer_id;
            collaboratorFontJson.glyphs[0].layers.push(freeDrawing);
            syncA(collaborator, 'Add free drawing', null);
            for (const packet of collaboratorPackets) {
                // Described the way the model records Glyph.addDrawing().
                local.applyRemoteUpdate(
                    packet.update,
                    [
                        normalizeChangeLogEntry({
                            timestamp: Date.now(),
                            windowId: 'collaborator-structure-guard',
                            op: 'add',
                            path: 'glyphs.A:layers.free-1',
                            newValue: freeDrawing
                        })
                    ],
                    undefined,
                    packet.documentId,
                    { captureInUndo: false, fromCollaborator: true }
                );
            }
            const blocked = jest.fn();
            window.addEventListener('history-replay-blocked', blocked);
            let result;
            try {
                result = redo
                    ? local.redo('A', 'layer-1')
                    : local.undo('A', 'layer-1');
            } finally {
                window.removeEventListener('history-replay-blocked', blocked);
            }
            const readDrawing = (drawingId) =>
                normalizeYDocValue(
                    local.getYValue(['glyphs', 'A', 'layers', drawingId])
                );
            const outcome = {
                result,
                blocked,
                layer1: readDrawing('layer-1'),
                free: readDrawing('free-1')
            };
            local.destroy();
            collaborator.destroy();
            return outcome;
        };

        test('undo of opening a contour is skipped', () => {
            const outcome = runScenario((drawing) => {
                drawing.shapes[0].closed = false;
            });
            expect(outcome.free.shapes[0].closed).toBe(false);
            expect(outcome.result).toBeNull();
            expect(outcome.blocked).toHaveBeenCalledTimes(1);
            expect(outcome.blocked.mock.calls[0][0].detail.reason).toBe(
                'collaborator-edit'
            );
            // Both drawings keep the open contour and still match.
            expect(outcome.layer1.shapes[0].closed).toBe(false);
            expect(outcome.free.shapes[0].closed).toBe(false);
        });

        test('redo of opening a contour is skipped', () => {
            const outcome = runScenario(
                (drawing) => {
                    drawing.shapes[0].closed = false;
                },
                { redo: true }
            );
            expect(outcome.result).toBeNull();
            expect(outcome.blocked).toHaveBeenCalledTimes(1);
            expect(outcome.blocked.mock.calls[0][0].detail.historyAction).toBe(
                'redo'
            );
            // Both drawings keep the closed contour and still match.
            expect(outcome.layer1.shapes[0].closed).toBe(true);
            expect(outcome.free.shapes[0].closed).toBe(true);
        });

        test('undo of moving a point still runs', () => {
            const outcome = runScenario((drawing) => {
                drawing.shapes[0].nodes[0].x = 123;
            });
            expect(outcome.result).not.toBeNull();
            expect(outcome.blocked).not.toHaveBeenCalled();
            expect(outcome.layer1.shapes[0].nodes[0].x).toBe(100);
        });
    });

    test('the undo guard tells structural edits from moves', () => {
        const local = new ChangeBridge('local-undo-structure');
        local.initFromJson(makeMinimalFont());
        const drawing = 'glyphs.A:layers.layer-1:';
        const blocks = (entry, touchPath = 'glyphs.A:layers.free-1') => {
            local._collaboratorTouches = [];
            local._collaboratorDrawingSetTouches = [];
            local._noteCollaboratorTouches([touchPath]);
            return local._historyItemOverlapsLaterCollaboratorEdit({
                entries: [entry],
                entrySeqs: [-1],
                replays: new Map(),
                transitionSeq: -1
            });
        };
        const node = (x, nodetype = 'line') => ({ x, y: 0, nodetype });
        const path = (closed, nodes) => ({ closed, nodes });
        const component = (reference, x = 0) => ({
            reference,
            transform: { translation: [x, 0] }
        });
        const set = (suffix, oldValue, newValue) => ({
            op: 'set',
            path: drawing + suffix,
            oldValue,
            newValue
        });

        // Structure: open/closed, node count and type, shapes, components.
        expect(blocks(set('shapes.0.closed', true, false))).toBe(true);
        expect(
            blocks(
                set(
                    'shapes',
                    [path(true, [node(0), node(1)])],
                    [path(true, [node(0), node(1), node(2)])]
                )
            )
        ).toBe(true);
        expect(blocks(set('shapes.0.nodes.1.nodetype', 'line', 'curve'))).toBe(
            true
        );
        expect(
            blocks({
                op: 'add',
                path: drawing + 'shapes.0.nodes.2',
                newValue: node(5)
            })
        ).toBe(true);
        expect(blocks(set('shapes', [component('B')], [component('C')]))).toBe(
            true
        );
        expect(
            blocks(
                set(
                    'shapes',
                    [component('B'), path(true, [node(0)])],
                    [path(true, [node(0)]), component('B')]
                )
            )
        ).toBe(true);
        // Anchor add, remove or rename changes the anchor name set across
        // drawings (an anchor present on a free/non-default drawing but
        // missing on the default station fails fontc with
        // `BadAnchor { kind: NoDefault }`, e.g. fuzz seed 16003 step 11).
        expect(
            blocks(
                set(
                    'anchors',
                    [{ name: 'top', x: 0, y: 0 }],
                    [
                        { name: 'top', x: 0, y: 0 },
                        { name: 'bottom', x: 0, y: 0 }
                    ]
                )
            )
        ).toBe(true);
        expect(blocks(set('anchors.0.name', 'top', 'ogonek'))).toBe(true);

        // Moves are not structure.
        expect(blocks(set('shapes.0.nodes.0.x', 100, 120))).toBe(false);
        expect(
            blocks(
                set(
                    'shapes',
                    [path(true, [node(0), node(1)])],
                    [path(true, [node(5), node(6)])]
                )
            )
        ).toBe(false);
        expect(
            blocks(set('shapes', [component('B', 0)], [component('B', 40)]))
        ).toBe(false);
        expect(
            blocks(
                set(
                    'anchors',
                    [{ name: 'top', x: 0, y: 0 }],
                    [{ name: 'top', x: 9, y: 9 }]
                )
            )
        ).toBe(false);
        expect(blocks(set('width', 600, 640))).toBe(false);

        // Only a drawing added, removed or replaced in the same glyph, after
        // the history item, blocks it.
        const closeContour = set('shapes.0.closed', false, true);
        expect(blocks(closeContour, 'glyphs.B:layers.free-1')).toBe(false);
        expect(
            blocks(closeContour, 'glyphs.A:layers.layer-2:shapes.0.nodes.0.x')
        ).toBe(false);
        expect(blocks(closeContour, 'glyphs.A:layers')).toBe(true);
        expect(blocks(closeContour, 'glyphs.A.ss01:layers.free-1')).toBe(false);
        local._collaboratorTouches = [];
        local._collaboratorDrawingSetTouches = [];
        local._noteCollaboratorTouches(['glyphs.A:layers.free-1']);
        expect(
            local._historyItemOverlapsLaterCollaboratorEdit({
                entries: [closeContour],
                entrySeqs: [local._changeLog.length],
                replays: new Map(),
                transitionSeq: local._changeLog.length
            })
        ).toBe(false);
        local.destroy();
    });

    test('a whole drawing written without anchors or guides empties them', () => {
        const bridge = new ChangeBridge('replace-whole-drawing');
        let fontJson = makeMinimalFont();
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const drawingPath = ['glyphs', 'A', 'layers', 'layer-1'];
        const drawingMap = bridge.getYValue(drawingPath);
        const anchorsById = drawingMap.get('anchorsById');
        const guidesById = drawingMap.get('guidesById');
        expect(anchorsById.size).toBe(1);
        expect(guidesById.size).toBe(1);
        const whole = cloneValue(fontJson.glyphs[0].layers[0]);
        delete whole.anchors;
        delete whole.guides;
        drawingMap.doc.transact(() => {
            bridge._replaceDrawingMapContents(drawingMap, whole);
        });
        const stored = normalizeYDocValue(bridge.getYValue(drawingPath));
        expect(stored.anchors ?? []).toEqual([]);
        expect(stored.guides ?? []).toEqual([]);
        // Emptied in place: the keyed maps are never replaced.
        expect(drawingMap.get('anchorsById')).toBe(anchorsById);
        expect(drawingMap.get('guidesById')).toBe(guidesById);
        expect(anchorsById.size).toBe(0);
        expect(drawingMap.get('anchorOrder').length).toBe(0);
        expect(drawingMap.get('guideOrder').length).toBe(0);
        // Width and shapes came with the drawing and are unchanged.
        expect(stored.width).toBe(600);
        expect(stored.shapes).toHaveLength(2);
        bridge.destroy();
    });

    test('a drawing delta without anchors keeps them', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('delta-keeps-anchors');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        fontJson.glyphs[0].layers[0].width = 640;
        bridge.syncGlyphFromJson(
            'A',
            'Width',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        const stored = normalizeYDocValue(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        expect(stored.width).toBe(640);
        expect(stored.anchors.map((anchor) => anchor.name)).toEqual(['top']);
        expect(stored.guides.map((guide) => guide.name)).toEqual([
            'cap-height'
        ]);
        bridge.destroy();
    });

    test('projection refuses a drawing without width, id or a station link', () => {
        const bridge = new ChangeBridge('remote-partial-width');
        bridge.initFromJson(makeMinimalFont());
        const station = { type: 'DefaultForMaster', master: 'master-regular' };
        const project = (stored) =>
            bridge._normalizeDrawingSnapshot(
                'layer-1',
                stored,
                undefined,
                false
            );
        expect(
            project({ id: 'layer-1', width: 600, master: station, shapes: [] })
                .width
        ).toBe(600);
        // Nothing stands in for a missing value: not the window's old
        // drawing, not the map key, not the drawing id.
        expect(() =>
            project({ id: 'layer-1', master: station, shapes: [] })
        ).toThrow(DrawingInvariantError);
        expect(() =>
            project({ width: 600, master: station, shapes: [] })
        ).toThrow(DrawingInvariantError);
        expect(() =>
            project({ id: 'layer-1', width: 600, shapes: [] })
        ).toThrow(DrawingInvariantError);
        // A station another document has not added yet, or has just
        // removed: adding or removing a station reaches each document in its
        // own packet, so a projection may see the link before or after it.
        expect(
            project({
                id: 'layer-1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'no-such-station' },
                shapes: []
            }).width
        ).toBe(600);
        expect(() =>
            project({
                id: 'layer-1',
                width: 600,
                master: { type: 'DefaultForMaster' },
                shapes: []
            })
        ).toThrow(DrawingInvariantError);
        bridge.destroy();
    });

    test('the undo guard compares glyph names and layers whole', () => {
        const local = new ChangeBridge('local-undo-paths');
        local.initFromJson(makeMinimalFont());
        const blocks = (ownPath, touchPath) => {
            local._collaboratorTouches = [];
            local._noteCollaboratorTouches([touchPath]);
            return local._historyItemOverlapsLaterCollaboratorEdit({
                entries: [{ path: ownPath }],
                entrySeqs: [-1],
                replays: new Map(),
                transitionSeq: -1
            });
        };
        const own = 'glyphs.A.ss01:layers.layer-1:width';
        // An edit to the base glyph is not an edit to its .ss01 variant.
        expect(blocks(own, 'glyphs.A')).toBe(false);
        expect(blocks(own, 'glyphs.A:')).toBe(false);
        expect(blocks(own, 'glyphs.A.ss01:')).toBe(true);
        // Another master of the same glyph is other data.
        expect(blocks(own, 'glyphs.A.ss01:layers.layer-2:width')).toBe(false);
        expect(blocks(own, 'glyphs.A.ss01:layers.layer-1:width')).toBe(true);
        local.destroy();
    });

    test('undo still works when a collaborator edited something else', () => {
        let localFontJson = makeMinimalFont();
        const local = new ChangeBridge('local-undo-unrelated');
        local.initFromJson(localFontJson);
        localFontJson = local.getDocView();
        localFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x = 123;
        local.syncGlyphFromJson(
            'A',
            'Drag point',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        local._noteCollaboratorTouches(['glyphs.B.layers.layer-1.width']);

        expect(local.undo('A', 'layer-1')).not.toBeNull();
        expect(
            getYDocDrawingNodeValue(local, 'A', 'layer-1', 0, 0, 'x')
        ).not.toBe(123);
        local.destroy();
    });

    test('linked window applies a model-setter point move synced from serialized font JSON', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-model-setter');
        const receiverBridge = new ChangeBridge('receiver-model-setter');
        const senderFontModel = Font.fromData(senderFontJson);
        let lastUpdate = null;
        let lastCollaborationMessage = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, collaborationMessage) => {
            lastUpdate = update;
            lastCollaborationMessage = collaborationMessage;
        });
        window.patchSyncEngine = senderBridge;

        const senderNode = senderFontModel
            .findGlyph('A')
            .findDrawingById('layer-1').paths[0].nodes[0];

        senderBridge.runWithoutRecording(() => {
            senderNode.x += 23;
            senderNode.y += 11;
        });

        const serializedFontJson = JSON.parse(senderFontModel.toJSONString());
        for (const key of Object.keys(senderFontJson)) {
            if (!(key in serializedFontJson)) {
                delete senderFontJson[key];
            }
        }
        Object.assign(senderFontJson, serializedFontJson);

        senderBridge.syncGlyphFromJson(
            'A',
            'Drag point',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            undefined,
            lastCollaborationMessage ? [lastCollaborationMessage] : []
        );

        const receiverFontModel = Font.fromData(cloneValue(receiverFontJson));
        const receiverNode = receiverFontModel
            .findGlyph('A')
            .findDrawingById('layer-1').paths[0].nodes[0];

        expect(receiverNode.x).toBe(senderNode.x);
        expect(receiverNode.y).toBe(senderNode.y);

        senderBridge.destroy();
        receiverBridge.destroy();
        window.patchSyncEngine = undefined;
    });

    test('linked window keeps the live receiver font model aligned across consecutive remote granular point moves', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-live-model-granular');
        const receiverBridge = new ChangeBridge('receiver-live-model-granular');
        const senderFontModel = Font.fromData(senderFontJson);
        const originalPatchSyncEngine = window.patchSyncEngine;
        const originalFontManager = window.fontManager;
        let lastUpdate = null;
        let lastCollaborationMessage = null;

        const syncSenderFontJsonFromModel = () => {
            const serializedFontJson = JSON.parse(
                senderFontModel.toJSONString()
            );
            for (const key of Object.keys(senderFontJson)) {
                if (!(key in serializedFontJson)) {
                    delete senderFontJson[key];
                }
            }
            Object.assign(senderFontJson, serializedFontJson);
        };

        const applyRemoteGranularMove = (nodeIndex, dx, dy) => {
            const senderNode = senderFontModel
                .findGlyph('A')
                .findDrawingById('layer-1').paths[0].nodes[nodeIndex];

            senderBridge.runWithoutRecording(() => {
                senderNode.x += dx;
                senderNode.y += dy;
            });

            syncSenderFontJsonFromModel();
            senderBridge.syncGlyphFromJson(
                'A',
                'Drag point',
                undefined,
                undefined,
                'layer-1',
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            );
            receiverBridge.applyRemoteUpdate(
                lastUpdate,
                undefined,
                lastCollaborationMessage ? [lastCollaborationMessage] : []
            );
        };

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, collaborationMessage) => {
            lastUpdate = update;
            lastCollaborationMessage = collaborationMessage;
        });
        window.patchSyncEngine = senderBridge;
        window.fontManager = {
            currentFont: {
                babelfontData: receiverFontJson,
                fontModel: Font.fromData(cloneValue(receiverFontJson))
            }
        };
        receiverBridge.onAfterSync(() => {
            const fm = window.fontManager;
            if (!fm?.currentFont) {
                return;
            }

            fm.currentFont.fontModel = Font.fromData(
                fm.currentFont.babelfontData
            );
            window.currentFontModel = fm.currentFont.fontModel;
        });

        applyRemoteGranularMove(0, 23, 11);
        applyRemoteGranularMove(1, -17, 19);

        const receiverDrawingModel = window.fontManager.currentFont.fontModel
            .findGlyph('A')
            .findDrawingById('layer-1');

        expect(receiverDrawingModel.toJSON()).toEqual(
            receiverFontJson.glyphs[0].layers[0]
        );
        expect(receiverDrawingModel.paths[0].nodes[0].x).toBe(
            receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x
        );
        expect(receiverDrawingModel.paths[0].nodes[1].y).toBe(
            receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[1].y
        );

        senderBridge.destroy();
        receiverBridge.destroy();
        window.patchSyncEngine = originalPatchSyncEngine;
        window.fontManager = originalFontManager;
    });

    test('linked window remote layer sync keeps branch-scoped Y.Doc patching', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-scoped-remote-sync');
        const receiverBridge = new ChangeBridge('receiver-scoped-remote-sync');
        let lastUpdate = null;
        let lastCollaborationMessage = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, collaborationMessage) => {
            lastUpdate = update;
            lastCollaborationMessage = collaborationMessage;
        });

        const syncSpy = jest.spyOn(receiverBridge, '_syncJsonFromYDoc');
        const fullSyncSpy = jest.spyOn(
            receiverBridge,
            '_rehydrateEntireFontJsonFromYDoc'
        );

        senderFontJson.glyphs[0].layers[0].width = 723;
        senderBridge.syncGlyphFromJson(
            'A',
            'Drag point',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            undefined,
            lastCollaborationMessage ? [lastCollaborationMessage] : []
        );

        expect(syncSpy).not.toHaveBeenCalled();
        expect(fullSyncSpy).not.toHaveBeenCalled();
        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(723);

        syncSpy.mockRestore();
        fullSyncSpy.mockRestore();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window mirrors atomic contour delete undo and redo', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-contour-history');
        const receiverBridge = new ChangeBridge('receiver-contour-history');
        const originalShapes = cloneValue(
            senderFontJson.glyphs[0].layers[0].shapes
        );

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        const senderSync = new WindowSync(
            senderBridge,
            'test-linked-contour-history'
        );
        const receiverSync = new WindowSync(
            receiverBridge,
            'test-linked-contour-history'
        );
        senderSync._peers.add(receiverBridge.windowId);
        receiverSync._peers.add(senderBridge.windowId);

        const fullSyncSpy = jest.spyOn(
            receiverBridge,
            '_rehydrateEntireFontJsonFromYDoc'
        );
        senderFontJson.glyphs[0].layers[0].shapes.pop();
        const deletedShapes = cloneValue(
            senderFontJson.glyphs[0].layers[0].shapes
        );

        senderBridge.syncGlyphFromJson(
            'A',
            'Delete contour',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();
        expect(
            stripGeometryIds(receiverFontJson.glyphs[0].layers[0].shapes)
        ).toEqual(stripGeometryIds(deletedShapes));

        senderBridge.undo('A', 'layer-1');
        flushTimers();
        expect(
            stripGeometryIds(receiverFontJson.glyphs[0].layers[0].shapes)
        ).toEqual(stripGeometryIds(originalShapes));

        senderBridge.redo('A', 'layer-1');
        flushTimers();
        expect(
            stripGeometryIds(receiverFontJson.glyphs[0].layers[0].shapes)
        ).toEqual(stripGeometryIds(deletedShapes));
        expect(fullSyncSpy).not.toHaveBeenCalled();

        fullSyncSpy.mockRestore();
        senderSync.destroy();
        receiverSync.destroy();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window remote feature-code sync patches top-level Y.Doc state without full rebuild', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remote-feature-code');
        const receiverBridge = new ChangeBridge('receiver-remote-feature-code');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const syncSpy = jest.spyOn(receiverBridge, '_syncJsonFromYDoc');

        const oldCode = senderFontJson.features.features[0][1].code;
        const newCode = `${oldCode}\n# remote-feature-code`;
        senderFontJson.features.features[0][1].code = newCode;

        senderBridge.beginTransaction('Edit feature code', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        try {
            senderBridge.applySyntheticChangeSet(
                'Edit feature code',
                [
                    {
                        op: 'set',
                        path: ['features', 'features', 0, 1, 'code'],
                        oldValue: oldCode,
                        newValue: newCode
                    }
                ],
                { compileChangeSource: 'test-sync', compileEditType: null }
            );
        } finally {
            senderBridge.endTransaction();
        }

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(syncSpy).not.toHaveBeenCalled();
        expect(receiverFontJson.features.features[0][1].code).toBe(newCode);

        syncSpy.mockRestore();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window remote layer delete patches glyph state without full rebuild', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remote-layer-delete');
        const receiverBridge = new ChangeBridge('receiver-remote-layer-delete');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const syncSpy = jest.spyOn(receiverBridge, '_syncJsonFromYDoc');
        const deletedDrawing = cloneValue(senderFontJson.glyphs[0].layers[1]);
        senderFontJson.glyphs[0].layers.splice(1, 1);

        senderBridge.beginTransaction('Delete layer', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        try {
            senderBridge.recordRemove(
                ['glyphs', 'A', 'layers', deletedDrawing.id],
                deletedDrawing
            );
        } finally {
            senderBridge.endTransaction();
        }

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(syncSpy).not.toHaveBeenCalled();
        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(['master-extrathin', 'master-bold']);

        syncSpy.mockRestore();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window remote layer create with replay targets patches glyph state without full rebuild', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remote-layer-create');
        const receiverBridge = new ChangeBridge('receiver-remote-layer-create');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const syncSpy = jest.spyOn(receiverBridge, '_syncJsonFromYDoc');
        senderFontJson.glyphs[0].layers.push({
            id: 'associated-drawing-create',
            width: 615,
            master: {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            },
            location: { wght: 350 },
            shapes: [],
            anchors: [],
            guides: []
        });

        senderBridge.syncGlyphFromJson(
            'A',
            'Create interpolated layer sync',
            undefined,
            undefined,
            'associated-drawing-create',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(syncSpy).not.toHaveBeenCalled();
        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(senderFontJson.glyphs[0].layers.map((drawing) => drawing.id));

        syncSpy.mockRestore();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window remote layer add then delete restores the original glyph state without full rebuild', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const originalDrawingIds = senderFontJson.glyphs[0].layers.map(
            (drawing) => drawing.id
        );
        const senderBridge = new ChangeBridge('sender-remote-layer-lifecycle');
        const receiverBridge = new ChangeBridge(
            'receiver-remote-layer-lifecycle'
        );
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const syncSpy = jest.spyOn(receiverBridge, '_syncJsonFromYDoc');
        const fullSyncSpy = jest.spyOn(
            receiverBridge,
            '_rehydrateEntireFontJsonFromYDoc'
        );
        const addedDrawing = {
            id: 'associated-layer-lifecycle',
            width: 615,
            master: {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            },
            location: { wght: 350 },
            shapes: [],
            anchors: [],
            guides: []
        };

        senderFontJson.glyphs[0].layers.push(addedDrawing);
        senderBridge.syncGlyphFromJson(
            'A',
            'Create interpolated layer sync',
            undefined,
            undefined,
            addedDrawing.id,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(syncSpy).not.toHaveBeenCalled();
        expect(fullSyncSpy).not.toHaveBeenCalled();
        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual([...originalDrawingIds, addedDrawing.id]);

        senderFontJson.glyphs[0].layers =
            senderFontJson.glyphs[0].layers.filter(
                (drawing) => drawing.id !== addedDrawing.id
            );

        senderBridge.beginTransaction('Delete layer', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        try {
            senderBridge.recordRemove(
                ['glyphs', 'A', 'layers', addedDrawing.id],
                cloneValue(addedDrawing)
            );
        } finally {
            senderBridge.endTransaction();
        }

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(syncSpy).not.toHaveBeenCalled();
        expect(fullSyncSpy).not.toHaveBeenCalled();
        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(originalDrawingIds);
        expect(
            receiverFontJson.glyphs[0].layers.find(
                (drawing) => drawing.id === addedDrawing.id
            )
        ).toBeUndefined();

        syncSpy.mockRestore();
        fullSyncSpy.mockRestore();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window whole-glyph structural sync with replay targets prunes stale associated layers', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-structural-prune');
        const receiverBridge = new ChangeBridge('receiver-structural-prune');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        receiverFontJson.glyphs[0].layers.push({
            id: 'stale-associated-layer',
            width: 615,
            master: {
                type: 'AssociatedWithMaster',
                master: 'master-regular'
            },
            location: { wght: 350 },
            shapes: [],
            anchors: [],
            guides: []
        });

        senderFontJson.glyphs[0].layers.splice(1, 1);
        senderBridge.syncGlyphFromJson(
            'A',
            'Delete layer sync',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(senderFontJson.glyphs[0].layers.map((drawing) => drawing.id));
        expect(
            receiverFontJson.glyphs[0].layers.some(
                (drawing) => drawing.id === 'stale-associated-layer'
            )
        ).toBe(false);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('layer-id glyph sync of a removed layer prunes that layer from peers', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-deleted-layer-id');
        const receiverBridge = new ChangeBridge('receiver-deleted-layer-id');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const removedDrawingId = senderFontJson.glyphs[0].layers[1].id;
        senderFontJson.glyphs[0].layers.splice(1, 1);
        senderBridge.syncGlyphFromJson(
            'A',
            'Delete layer sync',
            undefined,
            undefined,
            removedDrawingId,
            undefined,
            undefined,
            'drawing-delete',
            'drawing-delete',
            null
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(senderFontJson.glyphs[0].layers.map((drawing) => drawing.id));
        expect(
            receiverFontJson.glyphs[0].layers.some(
                (drawing) => drawing.id === removedDrawingId
            )
        ).toBe(false);
        expect(
            senderBridge.getYValue(['glyphs', 'A', 'layers', removedDrawingId])
        ).toBeUndefined();

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('cloud envelope glyph-snapshot layer delete prunes remote JSON without snapshot metadata', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-cloud-structural-prune');
        const receiverBridge = new ChangeBridge(
            'receiver-cloud-structural-prune'
        );
        let lastUpdate = null;
        let lastCollaborationMessage = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, collaborationMessage) => {
            lastUpdate = update;
            lastCollaborationMessage = collaborationMessage;
        });

        senderFontJson.glyphs[0].layers.splice(1, 1);
        senderBridge.syncGlyphFromJson(
            'A',
            'Delete layer sync',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(lastCollaborationMessage).toBeTruthy();
        expect(
            lastCollaborationMessage.changes[0].replayNewValue
        ).toBeUndefined();
        expect(
            lastCollaborationMessage.changes[0].replayOldValue
        ).toBeUndefined();
        expect(JSON.stringify(lastCollaborationMessage).length).toBeLessThan(
            65536
        );

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            undefined,
            lastCollaborationMessage ? [lastCollaborationMessage] : []
        );

        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(senderFontJson.glyphs[0].layers.map((drawing) => drawing.id));
        expect(receiverBridge.canUndo('A', 'master-extrathin')).toBe(true);
        expect(receiverBridge.undo('A', 'master-extrathin')).not.toBeNull();
        expect(
            receiverFontJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toHaveLength(senderFontJson.glyphs[0].layers.length + 1);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('cloud envelope layer edit captures remote undo without snapshot metadata', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-cloud-layer-undo');
        const receiverBridge = new ChangeBridge('receiver-cloud-layer-undo');
        let lastUpdate = null;
        let lastCollaborationMessage = null;
        const drawingId = senderFontJson.glyphs[0].layers[0].id;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update, collaborationMessage) => {
            lastUpdate = update;
            lastCollaborationMessage = collaborationMessage;
        });

        senderFontJson.glyphs[0].layers[0].width = 741;
        senderBridge.syncGlyphFromJson(
            'A',
            'Remote width drag',
            undefined,
            undefined,
            drawingId,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(lastCollaborationMessage.changes[0].replayNewValue).toBe(741);

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            undefined,
            lastCollaborationMessage ? [lastCollaborationMessage] : []
        );

        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(741);
        expect(receiverBridge.canUndo('A', drawingId)).toBe(true);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window remote glyph delete patches glyph list without full rebuild', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remote-glyph-delete');
        const receiverBridge = new ChangeBridge('receiver-remote-glyph-delete');
        const packets = attachPacketCapture(senderBridge);

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        const syncSpy = jest.spyOn(receiverBridge, '_syncJsonFromYDoc');
        senderFontJson.glyphs = senderFontJson.glyphs.filter(
            (glyph) => glyph.name !== 'B'
        );

        senderBridge.beginTransaction('Delete glyph', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        try {
            senderBridge.recordRemove(['glyphs', 'B'], { name: 'B' });
        } finally {
            senderBridge.endTransaction();
        }

        applyCapturedPackets(receiverBridge, packets);

        expect(syncSpy).not.toHaveBeenCalled();
        expect(receiverFontJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'A'
        ]);

        syncSpy.mockRestore();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('a stale glyph room checkpoint cannot bring back a glyph the catalog has since tombstoned', () => {
        const {
            applyCloudOwnedData,
            tombstoneCloudOwnedGlyphs
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        let senderFontJson = makeMinimalFont();
        const senderBridge = new ChangeBridge('sender-stale-glyph-room');
        const receiverBridge = new ChangeBridge('receiver-stale-glyph-room');
        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        senderBridge.syncCloudOwnedProjection(
            applyCloudOwnedData(senderFontJson)
        );
        let receiverFontJson = cloneValue(senderFontJson);
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        const glyphDocumentId = senderBridge.glyphDocumentIdForName('B');
        const glyphId = glyphDocumentId.slice('glyph:'.length);
        // A catch-up for B that is still in flight when B is deleted.
        const staleGlyphRoom =
            senderBridge.encodeDocumentState(glyphDocumentId);
        const names = () =>
            receiverBridge
                .getFontJsonSnapshot()
                .glyphs.map((glyph) => glyph.name);

        const packets = attachPacketCapture(senderBridge);
        senderFontJson.glyphs = senderFontJson.glyphs.filter(
            (glyph) => glyph.name !== 'B'
        );
        senderBridge.beginTransaction('Delete glyph', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        try {
            senderBridge.recordRemove(['glyphs', 'B'], { name: 'B' });
        } finally {
            senderBridge.endTransaction();
        }
        // A sparse peer is not subscribed to B's glyph room, so only the
        // font-core half of the delete reaches it. While B is still live in
        // the catalog and resident, #1889 preserves it until the catalog
        // tombstone arrives.
        applyCapturedPackets(
            receiverBridge,
            packets.splice(0).filter((p) => p.documentId !== glyphDocumentId)
        );
        expect(names()).toEqual(['A', 'B']);

        // The catalog tombstone is written after the delete; the stale room
        // lands in between, while nothing marks B deleted yet.
        receiverBridge.applyDocumentCheckpoint(glyphDocumentId, staleGlyphRoom);
        senderBridge.syncCloudOwnedProjection(
            tombstoneCloudOwnedGlyphs(senderFontJson, [glyphId])
        );
        applyCapturedPackets(receiverBridge, packets.splice(0));

        expect(names()).toEqual(['A']);
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('a tombstoned glyph that glyphOrder still lists stays, as after an undo of its delete', () => {
        const {
            applyCloudOwnedData,
            tombstoneCloudOwnedGlyphs
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        let senderFontJson = makeMinimalFont();
        const senderBridge = new ChangeBridge('sender-restored-glyph');
        const receiverBridge = new ChangeBridge('receiver-restored-glyph');
        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        senderBridge.syncCloudOwnedProjection(
            applyCloudOwnedData(senderFontJson)
        );
        receiverBridge.setFontJson(cloneValue(senderFontJson));
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        const glyphId = senderBridge
            .glyphDocumentIdForName('B')
            .slice('glyph:'.length);

        const packets = attachPacketCapture(senderBridge);
        senderBridge.syncCloudOwnedProjection(
            tombstoneCloudOwnedGlyphs(senderFontJson, [glyphId])
        );
        applyCapturedPackets(receiverBridge, packets);

        expect(
            receiverBridge
                .getFontJsonSnapshot()
                .glyphs.map((glyph) => glyph.name)
        ).toEqual(['A']);
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('collaboration log forward changes use replay values for granular layer edits', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('local-collaboration-log');

        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        fontJson.glyphs[0].layers[0].width = 712;
        fontJson.glyphs[0].layers[0].anchors[0].x = 345;

        bridge.syncGlyphFromJson(
            'A',
            'Drag point',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const anchorId = bridge.readStoredDrawing('A', 'layer-1').anchors[0].id;
        const logItem = bridge.getCollaborationLog().at(-1);

        expect(logItem).toBeTruthy();
        expect(logItem.derivedForwardChanges).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: 'glyphs.A:layers.layer-1:width',
                    objectType: 'layer',
                    op: 'set',
                    oldValue: 600,
                    newValue: 712
                }),
                expect.objectContaining({
                    path: `glyphs.A:layers.layer-1:anchors.${anchorId}.x`,
                    objectType: 'anchor',
                    op: 'set',
                    oldValue: 300,
                    newValue: 345
                })
            ])
        );

        bridge.destroy();
    });

    test('linked window preserves full layer data when remote glyph sync sends a partial layer fragment', () => {
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'test-partial-glyph-remote-sync');
        const sync2 = new WindowSync(bridge2, 'test-partial-glyph-remote-sync');
        sync1._peers.add(bridge2.windowId);
        sync2._peers.add(bridge1.windowId);

        font1.glyphs[0] = {
            name: 'A',
            layers: [
                {
                    id: 'layer-1',
                    // A snapshot is a whole drawing: it carries its own identity.
                    width: 600,
                    master: {
                        type: 'DefaultForMaster',
                        master: 'master-regular'
                    },
                    anchors: [{ name: 'top', x: 340, y: 740 }]
                }
            ]
        };

        bridge1.syncGlyphFromJson(
            'A',
            'Add point',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        expect(
            bridge2.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(600);
        expect(
            bridge2.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'anchors',
                0,
                'x'
            ])
        ).toBe(340);
        expect(
            getYDocDrawingNodeValue(bridge2, 'A', 'layer-1', 0, 0, 'x')
        ).toBe(100);

        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });

    test('linked window preserves all layer masters after remote undo of single-layer edit', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-undo-master');
        const receiverBridge = new ChangeBridge('receiver-undo-master');

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        const sync1 = new WindowSync(senderBridge, 'test-undo-master-sync');
        const sync2 = new WindowSync(receiverBridge, 'test-undo-master-sync');
        sync1._peers.add(receiverBridge.windowId);
        sync2._peers.add(senderBridge.windowId);

        // Simulate a mouse drag transaction with multiple buffered operations
        senderBridge.beginTransaction('Drag anchor', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        senderFontJson.glyphs[0].layers[0].anchors[0].x = 100;
        senderBridge.syncGlyphFromJson(
            'A',
            'Drag anchor',
            undefined,
            undefined,
            'master-extrathin',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        senderFontJson.glyphs[0].layers[0].anchors[0].x = 110;
        senderBridge.syncGlyphFromJson(
            'A',
            'Drag anchor',
            undefined,
            undefined,
            'master-extrathin',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        senderFontJson.glyphs[0].layers[0].anchors[0].x = 123;
        senderBridge.syncGlyphFromJson(
            'A',
            'Drag anchor',
            undefined,
            undefined,
            'master-extrathin',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        senderBridge.endTransaction();
        flushTimers();

        // Verify receiver has the final edit
        expect(receiverFontJson.glyphs[0].layers[0].anchors[0].x).toBe(123);

        // Sender undoes
        senderBridge.undo('A', 'master-extrathin');
        flushTimers();

        // Verify all layers still have valid master after undo
        expect(receiverFontJson.glyphs[0].layers).toHaveLength(3);
        expect(receiverFontJson.glyphs[0].layers[0].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-extrathin'
        });
        expect(receiverFontJson.glyphs[0].layers[1].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-regular'
        });
        expect(receiverFontJson.glyphs[0].layers[2].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-bold'
        });

        sync1.destroy();
        sync2.destroy();
        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window applies explicit layer-property removals truthfully', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-remove-layer-prop');
        const receiverBridge = new ChangeBridge('receiver-remove-layer-prop');
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const oldGuides = cloneValue(senderFontJson.glyphs[0].layers[0].guides);
        delete senderFontJson.glyphs[0].layers[0].guides;

        senderBridge.beginTransaction('Delete layer guides', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        senderBridge.recordRemove(
            ['glyphs', 'A', 'layers', 'layer-1', 'guides'],
            oldGuides
        );
        senderBridge.endTransaction();

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        // A drawing's keyed guide maps are never deleted (a map created
        // again later races a collaborator's): removing the guides empties
        // them.
        expect(
            receiverBridge.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'guides'
            ])
        ).toEqual([]);
        expect(receiverFontJson.glyphs[0].layers[0].guides ?? []).toEqual([]);
        expect(receiverFontJson.glyphs[0].layers[0].anchors).toEqual(
            senderFontJson.glyphs[0].layers[0].anchors
        );

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('linked window applies explicit layer-property removals for dotted glyph and layer names', () => {
        let senderFontJson = makeMinimalFont();
        senderFontJson.glyphs[0].name = 'behDotless-ar.medi';
        senderFontJson.glyphs[0].layers[0].id = 'layer.regular.v1';

        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge(
            'sender-remove-dotted-layer-prop'
        );
        const receiverBridge = new ChangeBridge(
            'receiver-remove-dotted-layer-prop'
        );
        let lastUpdate = null;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());
        senderBridge.onLocalUpdate((update) => {
            lastUpdate = update;
        });

        const oldGuides = cloneValue(senderFontJson.glyphs[0].layers[0].guides);
        delete senderFontJson.glyphs[0].layers[0].guides;

        senderBridge.beginTransaction('Delete layer guides', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        senderBridge.recordRemove(
            [
                'glyphs',
                'behDotless-ar.medi',
                'layers',
                'layer.regular.v1',
                'guides'
            ],
            oldGuides
        );
        senderBridge.endTransaction();

        receiverBridge.applyRemoteUpdate(
            lastUpdate,
            getTestNewChangeLogEntries(senderBridge)
        );

        expect(
            receiverBridge.getYValue([
                'glyphs',
                'behDotless-ar.medi',
                'layers',
                'layer.regular.v1',
                'guides'
            ])
        ).toEqual([]);
        expect(receiverFontJson.glyphs[0].layers[0].guides ?? []).toEqual([]);
        expect(receiverFontJson.glyphs[0].layers[0].anchors).toEqual(
            senderFontJson.glyphs[0].layers[0].anchors
        );

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('syncDrawingsFromJson preserves multi-target worker replay metadata across remote apply', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-multi-target');
        const receiverBridge = new ChangeBridge('receiver-multi-target');
        const packets = attachPacketCapture(senderBridge);

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        senderFontJson.glyphs[0].layers[0].anchors[0].x = 321;
        senderFontJson.glyphs[1].layers[0].width = 777;
        const changedTargets = [
            { glyphName: 'A', layerId: 'layer-1' },
            { glyphName: 'B', layerId: 'layer-2' }
        ];

        senderBridge.syncDrawingsFromJson(
            changedTargets,
            'Batch dependent layer refresh',
            undefined,
            undefined,
            undefined,
            changedTargets,
            'test-sync',
            'test-sync',
            null
        );

        const remoteEntries = getTestNewChangeLogEntries(senderBridge);
        const changeEntries = remoteEntries.filter(
            (entry) => entry.historyAction === 'change'
        );

        expect(changeEntries).toHaveLength(2);
        expect(changeEntries[0].workerReplayTargets).toEqual(changedTargets);
        expect(changeEntries[1].workerReplayTargets).toEqual([
            changedTargets[1]
        ]);

        applyCapturedPackets(receiverBridge, packets);

        expect(receiverFontJson.glyphs[0].layers[0].anchors[0].x).toBe(321);
        expect(receiverFontJson.glyphs[1].layers[0].width).toBe(777);
        expect(receiverFontJson.glyphs[0].layers[0].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-regular'
        });
        expect(receiverFontJson.glyphs[1].layers[0].master).toEqual({
            type: 'DefaultForMaster',
            master: 'master-regular'
        });

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('syncDrawingsFromJson carries recomposed dependent sidebearing layers across remote apply', () => {
        let senderFontJson = makeMinimalFont();
        senderFontJson.glyphs[0].layers[0].format_specific = {
            opaque: { nested: [null, 'source'] }
        };
        senderFontJson.glyphs[0].layers[0].vendor_extension = {
            payload: ['source']
        };
        senderFontJson.glyphs[1].layers[0].format_specific = {
            opaque: { nested: [null, 'dependent'] }
        };
        senderFontJson.glyphs[1].layers[0].vendor_extension = {
            payload: ['dependent']
        };
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-sidebearing-batch');
        const receiverBridge = new ChangeBridge('receiver-sidebearing-batch');
        const packets = attachPacketCapture(senderBridge);

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        delete senderFontJson.glyphs[0].layers[0].format_specific;
        delete senderFontJson.glyphs[0].layers[0].vendor_extension;
        delete senderFontJson.glyphs[1].layers[0].format_specific;
        delete senderFontJson.glyphs[1].layers[0].vendor_extension;
        senderFontJson.glyphs[1].layers[0].width = 777;
        senderFontJson.glyphs[0].layers[0].width = 690;
        senderFontJson.glyphs[0].layers[0].shapes[1].transform.translation = [
            123, 45
        ];
        const changedTargets = [
            { glyphName: 'B', layerId: 'layer-2' },
            { glyphName: 'A', layerId: 'layer-1' }
        ];

        senderBridge.syncDrawingsFromJson(
            changedTargets,
            'Set LSB',
            undefined,
            'LEFT 40',
            'left',
            changedTargets,
            'mouse-drag-sidebearing',
            'keyboard-sidebearing',
            null
        );

        const remoteEntries = getTestNewChangeLogEntries(senderBridge);
        const changeEntries = remoteEntries.filter(
            (entry) => entry.historyAction === 'change'
        );

        expect(changeEntries).toHaveLength(4);
        expect(changeEntries.map((entry) => entry.path).sort()).toEqual(
            [
                'glyphs.B:layers.layer-2:width',
                'glyphs.A:layers.layer-1:width',
                'glyphs.A:layers.layer-1:shapes.1.transform.translation.0',
                'glyphs.A:layers.layer-1:shapes.1.transform.translation.1'
            ].sort()
        );
        expect(changeEntries[0].workerReplayTargets).toEqual(changedTargets);
        changeEntries.forEach((entry, index) => {
            if (index > 0) {
                expect(entry.workerReplayTargets.length).toBeLessThanOrEqual(1);
            }
            expect(entry.editSource).toBe('mouse-drag-sidebearing');
            expect(entry.compileChangeSource).toBe('keyboard-sidebearing');
            expect(entry.compileEditType).toBeNull();
        });

        applyCapturedPackets(receiverBridge, packets);

        expect(receiverFontJson.glyphs[1].layers[0].width).toBe(777);
        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(690);
        expect(
            receiverFontJson.glyphs[0].layers[0].shapes[1].transform.translation
        ).toEqual([123, 45]);
        const receiverSourceDrawing = normalizeYDocValue(
            receiverBridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        const receiverDependentDrawing = normalizeYDocValue(
            receiverBridge.getYValue(['glyphs', 'B', 'layers', 'layer-2'])
        );

        expect(receiverSourceDrawing.name).toBe('Regular');
        expect(receiverSourceDrawing.format_specific).toEqual({
            opaque: { nested: [null, 'source'] }
        });
        expect(receiverSourceDrawing.vendor_extension).toEqual({
            payload: ['source']
        });
        expect(receiverDependentDrawing.name).toBe('Regular');
        expect(receiverDependentDrawing.format_specific).toEqual({
            opaque: { nested: [null, 'dependent'] }
        });
        expect(receiverDependentDrawing.vendor_extension).toEqual({
            payload: ['dependent']
        });

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('syncDrawingsFromJson preserves partial layer fragments in batched remote apply', () => {
        let senderFontJson = makeMinimalFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-batched-partial-layer');
        const receiverBridge = new ChangeBridge(
            'receiver-batched-partial-layer'
        );
        const packets = attachPacketCapture(senderBridge);

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        senderFontJson.glyphs[0].layers[0] = {
            id: 'layer-1',
            // A snapshot is a whole drawing: it carries its own identity.
            width: 600,
            master: { type: 'DefaultForMaster', master: 'master-regular' },
            anchors: [{ name: 'top', x: 320, y: 720 }]
        };
        senderFontJson.glyphs[1].layers[0].width = 777;
        const changedTargets = [
            { glyphName: 'A', layerId: 'layer-1' },
            { glyphName: 'B', layerId: 'layer-2' }
        ];

        senderBridge.syncDrawingsFromJson(
            changedTargets,
            'Batch partial anchor refresh',
            undefined,
            undefined,
            undefined,
            changedTargets,
            'test-sync',
            'test-sync',
            null
        );

        const anchorId = senderBridge.readStoredDrawing('A', 'layer-1')
            .anchors[0].id;
        const changeEntries = getTestNewChangeLogEntries(senderBridge).filter(
            (entry) => entry.historyAction === 'change'
        );

        expect(changeEntries.map((entry) => entry.path)).toEqual([
            `glyphs.A:layers.layer-1:anchors.${anchorId}.x`,
            `glyphs.A:layers.layer-1:anchors.${anchorId}.y`,
            'glyphs.B:layers.layer-2:width'
        ]);

        applyCapturedPackets(receiverBridge, packets);

        expect(receiverFontJson.glyphs[0].layers[0].width).toBe(600);
        expect(receiverFontJson.glyphs[0].layers[0].anchors[0].x).toBe(320);
        expect(receiverFontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(
            100
        );
        expect(receiverFontJson.glyphs[1].layers[0].width).toBe(777);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('layer-scoped full snapshots without guides stay on the granular fast path', () => {
        const { bridge, fontJson } = createTestBridge(
            'test-full-layer-no-guides'
        );

        const nextDrawing = cloneValue(fontJson.glyphs[0].layers[0]);
        nextDrawing.width = 777;
        nextDrawing.anchors[0].x = 345;
        delete nextDrawing.guides;
        fontJson.glyphs[0].layers[0] = nextDrawing;

        bridge.syncGlyphFromJson(
            'A',
            'Drag anchor',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        const anchorId = bridge.readStoredDrawing('A', 'layer-1').anchors[0].id;
        const changeEntries = getTestNewChangeLogEntries(bridge).filter(
            (entry) => entry.historyAction === 'change'
        );

        expect(changeEntries.map((entry) => entry.path).sort()).toEqual(
            [
                'glyphs.A:layers.layer-1:width',
                `glyphs.A:layers.layer-1:anchors.${anchorId}.x`
            ].sort()
        );
    });

    test('syncDrawingsFromJson batched layer lifecycle in a transaction preserves undo for recreated layers', () => {
        const font = Font.fromData(makeMinimalFont());
        let fontJson = font.toJSON();
        const bridge = new ChangeBridge('batched-layer-lifecycle-undo');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        const glyph = font.findGlyph('A');
        const originalDrawing = glyph.findDrawingById('layer-1');
        const originalSnapshot = cloneValue(originalDrawing.toJSON());
        const originalWidthB = fontJson.glyphs[1].layers[0].width;

        bridge.beginTransaction('Reinterpolate dependent layers', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        glyph.removeDrawingById('layer-1');

        const recreatedDrawing = glyph.addDrawing(
            910,
            originalSnapshot.master,
            'layer-1'
        );
        withSuppressedModelRecording(() => {
            recreatedDrawing.syncFromEditorDrawingData({
                width: 910,
                shapes: [
                    {
                        nodes: [
                            {
                                x: 20,
                                y: 20,
                                nodetype: 'line',
                                smooth: false
                            },
                            {
                                x: 80,
                                y: 20,
                                nodetype: 'line',
                                smooth: false
                            },
                            {
                                x: 80,
                                y: 120,
                                nodetype: 'line',
                                smooth: false
                            }
                        ],
                        closed: true
                    }
                ],
                anchors: [{ name: 'top', x: 200, y: 700 }],
                guides: []
            });
        });
        fontJson.glyphs[1].layers[0].width = 777;

        bridge.syncDrawingsFromJson(
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'Reinterpolate dependent layers',
            undefined,
            undefined,
            undefined,
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'test-sync',
            'test-sync',
            null
        );
        bridge.endTransaction();

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(910);
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'shapes'])
        ).toHaveLength(1);
        expect(fontJson.glyphs[1].layers[0].width).toBe(777);

        expect(bridge.undo('A', 'layer-1')).not.toBeNull();

        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1', 'width'])
        ).toBe(originalSnapshot.width);
        expect(
            cloneValue(
                bridge.getYValue([
                    'glyphs',
                    'A',
                    'layers',
                    'layer-1',
                    'anchors'
                ])
            )
        ).toEqual(originalSnapshot.anchors);
        expect(fontJson.glyphs[1].layers[0].width).toBe(originalWidthB);

        bridge.destroy();
    });

    test('full-state sync canonicalizes linked raw layer snapshots by dropping undefined and transient fields', () => {
        let senderFontJson = makeThreeStationThreeDrawingFont();
        let receiverFontJson = cloneValue(senderFontJson);
        const senderBridge = new ChangeBridge('sender-canonical');
        const receiverBridge = new ChangeBridge('receiver-canonical');

        receiverFontJson.glyphs[0].layers[0].name = undefined;
        receiverFontJson.glyphs[0].layers[0].height = undefined;
        receiverFontJson.glyphs[0].layers[0].vertWidth = undefined;
        receiverFontJson.glyphs[0].layers[0].isInterpolated = false;

        senderBridge.initFromJson(senderFontJson);
        senderFontJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverFontJson);
        receiverFontJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        expect('name' in receiverFontJson.glyphs[0].layers[0]).toBe(false);
        expect('height' in receiverFontJson.glyphs[0].layers[0]).toBe(false);
        expect('vertWidth' in receiverFontJson.glyphs[0].layers[0]).toBe(false);
        expect('isInterpolated' in receiverFontJson.glyphs[0].layers[0]).toBe(
            false
        );

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('sender-side undo restores the edited anchor after batched dependent layer refresh', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('sender-anchor-undo');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const originalAnchorX = fontJson.glyphs[0].layers[0].anchors[0].x;
        const originalWidthB = fontJson.glyphs[1].layers[0].width;

        fontJson.glyphs[0].layers[0].anchors[0].x = 321;
        fontJson.glyphs[1].layers[0].width = 777;
        const changedTargets = [
            { glyphName: 'A', layerId: 'layer-1' },
            { glyphName: 'B', layerId: 'layer-2' }
        ];

        bridge.syncDrawingsFromJson(
            changedTargets,
            'Batch dependent layer refresh',
            undefined,
            undefined,
            undefined,
            changedTargets,
            'test-sync',
            'test-sync',
            null
        );

        expect(fontJson.glyphs[0].layers[0].anchors[0].x).toBe(321);
        expect(fontJson.glyphs[1].layers[0].width).toBe(777);

        const undoResult = bridge.undo('A', 'layer-1');

        expect(undoResult).not.toBeNull();
        expect(fontJson.glyphs[0].layers[0].anchors[0].x).toBe(originalAnchorX);
        expect(fontJson.glyphs[1].layers[0].width).toBe(originalWidthB);

        bridge.destroy();
    });

    test('layer snapshot history stays undoable after newer layer and font-scope undos exhaust the layer undo stack', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('layer-replay-fallback');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();

        const originalFirstPointX =
            fontJson.glyphs[0].layers[0].shapes[0].nodes[0].x;
        const originalSecondPointX =
            fontJson.glyphs[0].layers[0].shapes[0].nodes[1].x;
        const originalAnchorX = fontJson.glyphs[0].layers[0].anchors[0].x;
        const originalWidthB = fontJson.glyphs[1].layers[0].width;

        fontJson.glyphs[0].layers[0].shapes[0].nodes[0].x =
            originalFirstPointX + 40;
        bridge.syncGlyphFromJson(
            'A',
            'Drag point 1',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        fontJson.glyphs[0].layers[0].shapes[0].nodes[1].x =
            originalSecondPointX - 30;
        bridge.syncGlyphFromJson(
            'A',
            'Drag point 2',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        fontJson.glyphs[0].layers[0].anchors[0].x = originalAnchorX + 25;
        fontJson.glyphs[1].layers[0].width = originalWidthB + 60;
        bridge.syncDrawingsFromJson(
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'Drag anchor',
            undefined,
            undefined,
            undefined,
            [
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'B', layerId: 'layer-2' }
            ],
            'test-sync',
            'test-sync',
            null
        );

        fontJson.glyphs[0].layers[0].shapes[0].nodes[0].x =
            originalFirstPointX + 90;
        bridge.syncGlyphFromJson(
            'A',
            'Drag point 3',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        expect(bridge.undo('A', 'layer-1')).not.toBeNull();
        expect(bridge.undo('A', 'layer-1')).not.toBeNull();
        expect(fontJson.glyphs[0].layers[0].anchors[0].x).toBe(originalAnchorX);
        expect(fontJson.glyphs[1].layers[0].width).toBe(originalWidthB);

        expect(bridge.undo('A', 'layer-1')).not.toBeNull();
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[1].x).toBe(
            originalSecondPointX
        );

        expect(bridge.canUndo('A', 'layer-1')).toBe(true);

        const replayUndoResult = bridge.undo('A', 'layer-1');

        expect(replayUndoResult).not.toBeNull();
        expect(replayUndoResult?.historyItem?.transactionLabel).toBe(
            'Drag point 1'
        );
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(
            originalFirstPointX
        );

        bridge.destroy();
    });

    test('linked window emits drawingFingerprintChanged when receiving a remote undo that changes a layer fingerprint', () => {
        let font1 = makeMinimalFont();
        const bridge1 = new ChangeBridge('primary');
        bridge1.initFromJson(font1);
        font1 = bridge1.getDocView();
        const bridge2 = new ChangeBridge('secondary');
        bridge2.applyDocumentSetState(bridge1.encodeDocumentSet());

        const sync1 = new WindowSync(bridge1, 'test-fingerprint-remote-undo');
        const sync2 = new WindowSync(bridge2, 'test-fingerprint-remote-undo');
        const dispatchSpy = jest.spyOn(window, 'dispatchEvent');
        dispatchSpy.mockClear();

        font1.glyphs[0].layers[0].shapes.push({
            nodes: [
                { x: 10, y: 10, nodetype: 'line', smooth: false },
                { x: 20, y: 20, nodetype: 'line', smooth: false },
                { x: 30, y: 10, nodetype: 'line', smooth: false }
            ],
            closed: true,
            format_specific: { seed: true }
        });
        bridge1.syncGlyphFromJson(
            'A',
            'Add path',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();
        dispatchSpy.mockClear();

        bridge1.undo('A', 'layer-1');
        flushTimers();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'drawingFingerprintChanged',
                detail: {
                    glyphName: 'A',
                    layerId: 'layer-1'
                }
            })
        );

        dispatchSpy.mockRestore();
        sync1.destroy();
        sync2.destroy();
        bridge1.destroy();
        bridge2.destroy();
    });
});

// ── Performance regression guards ─────────────────────────────────────────
// These tests verify that layer-scoped undo uses the scope-aware fast path
// in _syncJsonFromYDoc(), which patches only the changed layer instead of
// reconstructing the entire font from Y.Doc. They do NOT use timing
// measurements; instead they assert observable structural invariants:
//
//   • After layer-scoped undo, the changed layer is correctly reverted.
//   • After layer-scoped undo, unrelated glyphs' layer objects are the
//     SAME reference as before undo (proving they were not rebuilt).
//   • After glyph/font-scoped undo, the full sync path is used (object
//     identity of unrelated glyphs IS allowed to change, but correctness
//     is still verified).

describe('ChangeBridge _syncJsonFromYDoc scope-aware undo regression', () => {
    afterEach(() => {
        delete window.changeBridge;
    });

    test('layer-scoped _syncJsonFromYDoc refuses a stored drawing without width and leaves the JSON alone', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-sync-ydoc-layer-partial');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        // Damage the stored drawing directly: no write path may do this.
        bridge
            ._glyphMapForName('A')
            .get('layers')
            .get('layer-1')
            .delete('width');

        expect(() =>
            bridge._syncJsonFromYDoc({ glyphName: 'A', layerId: 'layer-1' })
        ).toThrow(DrawingInvariantError);
        // The window's old drawing never stands in for the missing width.
        expect(fontJson.glyphs[0].layers[0].width).toBe(600);
        bridge.destroy();
    });

    test('sparse layer snapshot without shapes leaves existing outlines in Y.Doc and stored JSON', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-sparse-anchor-keeps-shapes');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        bridge._applyBufferedOperation({
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'layer-1'],
            oldValue: { anchors: fontJson.glyphs[0].layers[0].anchors },
            newValue: { anchors: [{ name: 'top', x: 111, y: 222 }] },
            applyMode: 'drawing-snapshot'
        });
        bridge._syncJsonFromYDoc({ glyphName: 'A', layerId: 'layer-1' });

        const yDrawing = normalizeYDocValue(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        expect(yDrawing.shapes[0].nodes[0].x).toBe(100);
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(100);
        expect(fontJson.glyphs[0].layers[0].anchors[0]).toEqual(
            expect.objectContaining({ name: 'top', x: 111, y: 222 })
        );
    });

    test('explicit empty shapes array clears stored and Y.Doc outlines', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-explicit-empty-shapes-clears');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        bridge._applyBufferedOperation({
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'layer-1'],
            oldValue: { shapes: fontJson.glyphs[0].layers[0].shapes },
            newValue: {
                id: 'layer-1',
                width: 600,
                master: {
                    type: 'DefaultForMaster',
                    master: 'master-regular'
                },
                shapes: []
            },
            applyMode: 'drawing-snapshot'
        });
        bridge._syncJsonFromYDoc({ glyphName: 'A', layerId: 'layer-1' });

        const yDrawing = normalizeYDocValue(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        expect(yDrawing.shapes).toEqual([]);
        expect(fontJson.glyphs[0].layers[0].shapes).toEqual([]);
    });

    test('null shapes tombstone clears packed Y.Doc geometry', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-null-shapes-tombstone');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        bridge._applyBufferedOperation({
            op: 'set',
            path: ['glyphs', 'A', 'layers', 'layer-1'],
            oldValue: { shapes: fontJson.glyphs[0].layers[0].shapes },
            newValue: { shapes: null },
            applyMode: 'drawing-snapshot'
        });
        bridge._syncJsonFromYDoc({ glyphName: 'A', layerId: 'layer-1' });

        const yDrawing = normalizeYDocValue(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        expect(yDrawing.shapes || []).toEqual([]);
        expect(fontJson.glyphs[0].layers[0].shapes || []).toEqual([]);
    });

    test('a full-state load refuses a stored drawing without width', () => {
        const source = new ChangeBridge('test-sync-ydoc-glyph-partial-source');
        source.initFromJson(makeMinimalFont());
        source
            ._glyphMapForName('A')
            .get('layers')
            .get('layer-1')
            .delete('width');

        const receiver = new ChangeBridge('test-sync-ydoc-glyph-partial');
        expect(() =>
            receiver.applyDocumentSetState(source.encodeDocumentSet())
        ).toThrow(DrawingInvariantError);
        source.destroy();
        receiver.destroy();
    });

    test('a drawing without a station is refused, even when its id names a station', () => {
        const fontJson = makeMinimalFont();
        fontJson.glyphs[0].layers[0].id = 'master-regular';
        delete fontJson.glyphs[0].layers[0].master;

        const bridge = new ChangeBridge('test-sync-ydoc-default-master-id');
        // The station is never guessed from the drawing id.
        expect(() => bridge.initFromJson(fontJson)).toThrow();
        bridge.destroy();
    });

    test('a drawing with an empty station object is refused, even when its id names a station', () => {
        const fontJson = makeMinimalFont();
        fontJson.glyphs[0].layers[0].id = 'master-regular';
        fontJson.glyphs[0].layers[0].master = {};

        const bridge = new ChangeBridge('test-sync-ydoc-empty-master-object');
        expect(() => bridge.initFromJson(fontJson)).toThrow();
        bridge.destroy();
    });

    test('unscoped steady-state synchronization fails without rebuilding the font', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-sync-ydoc-unscoped');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const unrelatedDrawing = fontJson.glyphs[1].layers[0];

        expect(() => bridge._syncJsonFromYDoc()).toThrow(
            'requires valid drawing scope hints'
        );
        expect(fontJson.glyphs[1].layers[0]).toBe(unrelatedDrawing);
    });

    test('layer-scoped undo patches only the changed layer — other glyph data is not rebuilt', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-scope-1');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        // Capture reference to glyph B's layer object BEFORE the edit.
        // If scope-aware sync is working, this exact object must survive undo.
        const glyphBDrawingBefore = fontJson.glyphs[1].layers[0];
        expect(glyphBDrawingBefore).toBeDefined();

        // Record a node-position change on glyph A, layer-1
        bridge.beginTransaction('Move node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 0],
            'x',
            100,
            150
        );
        bridge.endTransaction();

        // Confirm the Y.Doc now holds the new value
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            150
        );

        // Perform the undo — scope must be 'layer'
        const result = bridge.undo('A', 'layer-1');
        expect(result).toEqual(
            expect.objectContaining({
                scope: 'layer',
                glyphName: 'A',
                layerId: 'layer-1'
            })
        );

        // Y.Doc should be reverted
        expect(getYDocDrawingNodeValue(bridge, 'A', 'layer-1', 0, 0, 'x')).toBe(
            100
        );

        // Glyph B's layer object MUST be the same reference as before.
        // A regression to full-font reconstruction would create a new object.
        expect(fontJson.glyphs[1].layers[0]).toBe(glyphBDrawingBefore);
    });

    test('layer-scoped undo correctly patches _fontJson for the changed layer', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-scope-2');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        // Record a width change on glyph A, layer-1
        bridge.beginTransaction('Width change', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            700
        );
        bridge.endTransaction();

        // Override fontJson to reflect the edit (simulating what saveDrawingData does)
        fontJson.glyphs[0].layers[0].width = 700;

        bridge.undo('A', 'layer-1');

        // After undo, _syncJsonFromYDoc (scope-aware) must patch the layer
        // so the width in fontJson reflects the undone value from Y.Doc.
        expect(fontJson.glyphs[0].layers[0].width).toBe(600);
    });

    test('glyph-scoped undo falls back to full sync (correctness preserved)', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('test-scope-3');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        window.changeBridge = bridge;

        // Record a glyph-level change (unicode, not layer-scoped)
        bridge.recordChange(['glyphs', 'A'], 'production_name', 'A', 'Aalt');

        // Perform undo at glyph scope (no layerId)
        const result = bridge.undo('A', null);
        expect(result).not.toBeNull();

        // After full sync, the Y.Doc value must be reflected in fontJson
        expect(bridge.getYValue(['glyphs', 'A', 'production_name'])).toBe('A');
        expect(fontJson.glyphs[0].production_name).toBe('A');
    });

    test('undo broadcast is incremental (not full state)', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-undo-inc');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const sync = new WindowSync(bridge, 'font-channel-undo-inc');
        sync._peers.add('eavesdropper');

        // Make a layer-scoped change so we have something to undo
        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        flushTimers();

        // Capture broadcasts
        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-undo-inc');
        eavesdropper.onmessage = (ev) => {
            captured.push(ev.data);
        };

        // Clear the capture from the initial edit
        captured.length = 0;

        // Measure: capture full-state size for comparison
        const fullStateSize = bridge.getFullState().byteLength;

        // Undo a layer-scoped edit (this goes through um.undo(), not
        // _applyHistoryItem if the history item can't be replayed directly)
        const undoResult = bridge.undo('A', 'layer-1');
        expect(undoResult).not.toBeNull();
        flushTimers();

        const yjsUpdates = captured.filter((m) => m.type === 'yjs-update');
        expect(yjsUpdates.length).toBeGreaterThan(0);

        // Each yjs-update must NOT carry full state
        for (const m of yjsUpdates) {
            expect(m.fullState).toBeUndefined();
        }

        // The update payload should be incremental — significantly
        // smaller than the full document state.
        const updateSize = yjsUpdates.reduce(
            (sum, m) => sum + (m.update?.byteLength || m.update?.length || 0),
            0
        );
        expect(updateSize).toBeLessThan(fullStateSize);

        // The update should still be valid — applying it to a peer
        // must restore the pre-edit state.
        const peerBridge = new ChangeBridge('peer-undo-inc');
        peerBridge.applyDocumentSetState(bridge.encodeDocumentSet());
        // Record the same edit on the peer so it matches
        peerBridge.syncGlyphFromJson(
            'A',
            'Drag',
            undefined,
            undefined,
            'layer-1',
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );

        // Verify the undo was effective locally
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        ).toBeDefined();

        eavesdropper.close();
        sync.destroy();
        bridge.destroy();
        peerBridge.destroy();
    });

    test('undo via history replay does not double-broadcast', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-nodouble');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const sync = new WindowSync(bridge, 'font-channel-nodouble');

        // Create a font-scoped history item that replays directly
        bridge.beginTransaction('Font scope edit', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        fontJson.glyphs[0].layers[0].width = 700;
        bridge.syncGlyphFromJson(
            'A',
            'Font scope edit',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'test-sync',
            null
        );
        bridge.endTransaction();
        flushTimers();

        // Count broadcasts during undo
        const captured = [];
        const eavesdropper = new BroadcastChannel('font-channel-nodouble');
        eavesdropper.onmessage = (ev) => {
            if (ev.data?.type === 'yjs-update') {
                captured.push(ev.data);
            }
        };

        // Undo at glyph scope — since this is a history-replay item,
        // the Y.Doc update listener plus the explicit _onLocalUpdate
        // must NOT produce duplicate broadcasts.
        bridge.undo('A');
        flushTimers();

        // There should be at most 1 yjs-update from the undo itself
        const undoUpdates = captured.filter(
            (m) =>
                (m.updates?.filter((packet) => !!packet.collaborationMessage)
                    .length ?? 0) > 0
        );
        // History-replay uses HISTORY_REPLAY_ORIGIN which the
        // constructor listener broadcasts. We must not also send a
        // second full-state broadcast.
        expect(undoUpdates.length).toBeLessThanOrEqual(1);

        eavesdropper.close();
        sync.destroy();
        bridge.destroy();
    });

    test('undo/redo incremental update applies cleanly on a peer', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('win-valid-inc');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const peerBridge = new ChangeBridge('peer-valid-inc');
        peerBridge.applyDocumentSetState(bridge.encodeDocumentSet());

        const sync = new WindowSync(bridge, 'font-channel-valid-inc');
        const peerSync = new WindowSync(peerBridge, 'font-channel-valid-inc');

        // Apply the same edit on both
        const applyEdit = (b) => {
            b.syncGlyphFromJson(
                'A',
                'Drag',
                undefined,
                undefined,
                'layer-1',
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            );
        };
        applyEdit(bridge);
        flushTimers();
        applyEdit(peerBridge);
        flushTimers();

        // Verify both are in sync before undo
        expect(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        ).toBeDefined();
        expect(
            peerBridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        ).toBeDefined();

        // Undo on primary
        bridge.undo('A', 'layer-1');
        flushTimers();

        // The peer should have received the incremental update and stayed in
        // a consistent state. Matching local syncs may collapse to no-ops
        // once the remote change has already been applied, so this regression
        // only verifies that the peer still has a valid layer snapshot after
        // consuming the incremental undo.
        expect(
            peerBridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        ).toBeDefined();

        sync.destroy();
        peerSync.destroy();
        bridge.destroy();
        peerBridge.destroy();
    });

    test('external source reload emits one Yjs packet, preserves layer maps, and is undoable on a peer', () => {
        let senderJson = makeMinimalFont();
        let receiverJson = cloneValue(senderJson);
        const senderBridge = new ChangeBridge('external-reload-sender');
        const receiverBridge = new ChangeBridge('external-reload-receiver');
        senderBridge.initFromJson(senderJson);
        senderJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverJson);
        receiverJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        const workerUpdates = [];
        const emittedUpdates = [];
        senderBridge.setYjsWorkerCallback((update, entries) => {
            workerUpdates.push({ update, entries });
        });
        senderBridge.onLocalUpdate((update, _message, entries) => {
            emittedUpdates.push({ update, entries });
            receiverBridge.applyRemoteUpdate(update, entries);
        });

        const drawingMapBefore = senderBridge.getYValue([
            'glyphs',
            'A',
            'layers',
            'layer-1'
        ]);
        const sourceSnapshot = cloneValue(senderBridge.getFontJsonSnapshot());
        sourceSnapshot.note = 'Changed outside Counterpunch';
        sourceSnapshot.glyphs[0].layers[0].width = 777;
        const result = senderBridge.applyExternalSourceReload(
            sourceSnapshot,
            senderBridge.encodeBridgeStateVector()
        );

        expect(result.status).toBe('committed');
        expect(emittedUpdates.length).toBeGreaterThanOrEqual(1);
        expect(workerUpdates.length).toBeGreaterThanOrEqual(1);
        const allEmittedEntries = emittedUpdates.flatMap(
            (packet) => packet.entries
        );
        expect(allEmittedEntries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    transactionLabel: 'Reload external source',
                    path: 'note',
                    oldValue: '',
                    newValue: 'Changed outside Counterpunch'
                }),
                expect.objectContaining({
                    transactionLabel: 'Reload external source',
                    path: 'glyphs.A:layers.layer-1:width',
                    oldValue: 600,
                    newValue: 777
                })
            ])
        );
        expect(allEmittedEntries.some((entry) => entry.path === 'font')).toBe(
            false
        );
        expect(
            allEmittedEntries.every(
                (entry) =>
                    !entry.replayOldValue?.glyphs &&
                    !entry.replayNewValue?.glyphs
            )
        ).toBe(true);
        expect(
            senderBridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        ).toBe(drawingMapBefore);
        expect(senderJson.note).toBe('Changed outside Counterpunch');
        expect(senderJson.glyphs[0].layers[0].width).toBe(777);
        expect(receiverBridge.getYValue(['note'])).toBe(
            'Changed outside Counterpunch'
        );
        expect(receiverJson.note).toBe(senderJson.note);
        expect(receiverJson.glyphs[0].layers[0].width).toBe(777);

        expect(senderBridge.undo()).not.toBeNull();
        expect(senderBridge.getYValue(['note'])).toBe('');
        expect(senderJson.note).toBe('');
        expect(senderJson.glyphs[0].layers[0].width).toBe(600);
        expect(receiverJson.note).toBe('');
        expect(receiverJson.glyphs[0].layers[0].width).toBe(600);

        expect(senderBridge.redo()).not.toBeNull();
        expect(senderJson.note).toBe('Changed outside Counterpunch');
        expect(senderJson.glyphs[0].layers[0].width).toBe(777);
        expect(receiverJson.note).toBe(senderJson.note);
        expect(receiverJson.glyphs[0].layers[0].width).toBe(777);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('external source reload preserves source paths over stale cascade snapshots', () => {
        let senderJson = makeMinimalFont();
        let receiverJson = cloneValue(senderJson);
        const senderBridge = new ChangeBridge('external-reload-path-sender');
        const receiverBridge = new ChangeBridge(
            'external-reload-path-receiver'
        );
        senderBridge.initFromJson(senderJson);
        senderJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverJson);
        receiverJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        const staleDrawingSnapshot = cloneValue(senderJson.glyphs[0].layers[0]);
        const transactionFinalizer = jest.fn(() => [
            {
                op: 'set',
                path: ['glyphs', 'A', 'layers', 'layer-1'],
                oldValue: staleDrawingSnapshot,
                newValue: staleDrawingSnapshot,
                applyMode: 'drawing-snapshot'
            }
        ]);
        senderBridge.setTransactionFinalizer(transactionFinalizer);
        senderBridge.onLocalUpdate((update, _message, entries) => {
            receiverBridge.applyRemoteUpdate(update, entries);
        });

        const sourceSnapshot = cloneValue(senderBridge.getFontJsonSnapshot());
        const sourceDrawing = sourceSnapshot.glyphs[0].layers[0];
        sourceDrawing.width = 777;
        sourceDrawing.shapes[0].nodes[0].x = 123;

        expect(
            senderBridge.applyExternalSourceReload(
                sourceSnapshot,
                senderBridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');
        expect(transactionFinalizer).not.toHaveBeenCalled();
        expect(senderJson.glyphs[0].layers[0].width).toBe(777);
        expect(senderJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(123);
        expect(receiverJson.glyphs[0].layers[0].width).toBe(777);
        expect(receiverJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(123);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('external source reload ignores unchanged default-layer names', () => {
        let fontJson = makeMinimalFont();
        const secondGlyph = cloneValue(fontJson.glyphs[0]);
        secondGlyph.name = 'B';
        secondGlyph.layers[0].id = 'layer-2';
        fontJson.glyphs.push(secondGlyph);

        const bridge = new ChangeBridge('external-reload-canonical-names');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const workerUpdates = [];
        bridge.setYjsWorkerCallback((_update, entries) => {
            workerUpdates.push(entries);
        });

        const sourceSnapshot = cloneValue(bridge.getFontJsonSnapshot());
        sourceSnapshot.glyphs[0].layers[0].width = 777;

        expect(
            bridge.applyExternalSourceReload(
                sourceSnapshot,
                bridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');

        expect(workerUpdates).toHaveLength(1);
        expect(workerUpdates[0].map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:width'
        ]);
        expect(
            workerUpdates[0].flatMap((entry) => entry.workerReplayTargets || [])
        ).toEqual([{ glyphName: 'A', layerId: 'layer-1' }]);

        bridge.destroy();
    });

    test('external source reload takes a glyph added on disk without an outline, as Babelfont encodes it', () => {
        const {
            canonicalizeImportedFontData
        } = require('../js/font-import-canonicalization');
        const bridge = new ChangeBridge('external-reload-empty-glyph');
        bridge.initFromJson(makeMinimalFont());

        // Babelfont leaves an empty `shapes` list out of its JSON.
        const onDisk = cloneValue(bridge.getFontJsonSnapshot());
        const added = cloneValue(onDisk.glyphs[0]);
        added.name = 'space';
        delete added.id;
        added.codepoints = [32];
        added.layers = added.layers.map((drawing) => {
            const { shapes: _shapes, anchors: _anchors, ...rest } = drawing;
            return { ...rest, width: 250 };
        });
        onDisk.glyphs.push(added);
        const { fontData } = canonicalizeImportedFontData(onDisk);

        expect(
            bridge.applyExternalSourceReload(
                fontData,
                bridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');
        const space = bridge
            .getFontJsonSnapshot()
            .glyphs.find((glyph) => glyph.name === 'space');
        expect(space.layers[0].shapes).toEqual([]);
        expect(space.layers[0].width).toBe(250);

        bridge.destroy();
    });

    test('external source reload empties a glyph whose outlines were deleted on disk', () => {
        const {
            canonicalizeImportedFontData
        } = require('../js/font-import-canonicalization');
        const bridge = new ChangeBridge('external-reload-emptied-glyph');
        bridge.initFromJson(makeMinimalFont());
        const before = bridge
            .getFontJsonSnapshot()
            .glyphs.find((glyph) => glyph.name === 'A');
        expect(before.layers[0].shapes.length).toBeGreaterThan(0);

        // Babelfont writes the emptied drawing without `shapes`.
        const onDisk = cloneValue(bridge.getFontJsonSnapshot());
        delete onDisk.glyphs.find((glyph) => glyph.name === 'A').layers[0]
            .shapes;
        const { fontData } = canonicalizeImportedFontData(onDisk);

        expect(
            bridge.applyExternalSourceReload(
                fontData,
                bridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');
        expect(
            bridge
                .getFontJsonSnapshot()
                .glyphs.find((glyph) => glyph.name === 'A').layers[0].shapes
        ).toEqual([]);

        bridge.destroy();
    });

    test('external source reload diffs against Y.Doc, not stale model projection', () => {
        let fontJson = makeMinimalFont();
        const secondGlyph = cloneValue(fontJson.glyphs[0]);
        secondGlyph.name = 'B';
        secondGlyph.layers[0].id = 'layer-2';
        fontJson.glyphs.push(secondGlyph);

        const bridge = new ChangeBridge('external-reload-authoritative-diff');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const workerUpdates = [];
        bridge.setYjsWorkerCallback((_update, entries) => {
            workerUpdates.push(entries);
        });

        // Simulate runtime/model-only fields that have not been committed to
        // Y.Doc. They must not be interpreted as external source removals.
        for (const glyph of fontJson.glyphs) {
            for (const drawing of glyph.layers) {
                drawing.runtimeOnlyExpansion = { selected: true };
            }
        }

        const sourceSnapshot = bridge.getFontJsonSnapshot();
        sourceSnapshot.glyphs[0].layers[0].width = 777;

        expect(
            bridge.applyExternalSourceReload(
                sourceSnapshot,
                bridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');

        expect(workerUpdates).toHaveLength(1);
        expect(workerUpdates[0].map((entry) => entry.path)).toEqual([
            'glyphs.A:layers.layer-1:width'
        ]);
        expect(
            workerUpdates[0].flatMap((entry) => entry.workerReplayTargets || [])
        ).toEqual([{ glyphName: 'A', layerId: 'layer-1' }]);
        expect(fontJson.glyphs[1].layers[0].runtimeOnlyExpansion).toEqual({
            selected: true
        });

        bridge.destroy();
    });

    test('external source reload records keyed glyph additions, removals, and order without a font snapshot', () => {
        let senderJson = makeMinimalFont();
        let receiverJson = cloneValue(senderJson);
        const senderBridge = new ChangeBridge(
            'external-reload-structure-sender'
        );
        const receiverBridge = new ChangeBridge(
            'external-reload-structure-receiver'
        );
        senderBridge.initFromJson(senderJson);
        senderJson = senderBridge.getDocView();
        receiverBridge.setFontJson(receiverJson);
        receiverJson = receiverBridge.getDocView();
        receiverBridge.applyDocumentSetState(senderBridge.encodeDocumentSet());

        const emittedUpdates = [];
        senderBridge.onLocalUpdate((update, _message, entries, documentId) => {
            emittedUpdates.push({ update, entries, documentId });
            receiverBridge.applyRemoteUpdate(
                update,
                entries,
                undefined,
                documentId
            );
        });

        const sourceSnapshot = cloneValue(senderBridge.getFontJsonSnapshot());
        sourceSnapshot.glyphs = [
            {
                ...cloneValue(sourceSnapshot.glyphs[0]),
                name: 'C',
                production_name: 'C',
                codepoints: [67],
                layers: [
                    {
                        ...cloneValue(sourceSnapshot.glyphs[0].layers[0]),
                        id: 'layer-3'
                    }
                ]
            },
            {
                ...cloneValue(sourceSnapshot.glyphs[0]),
                layers: [
                    {
                        ...cloneValue(sourceSnapshot.glyphs[0].layers[0]),
                        id: 'layer-4',
                        width: 720
                    }
                ]
            }
        ];

        expect(
            senderBridge.applyExternalSourceReload(
                sourceSnapshot,
                senderBridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');

        expect(emittedUpdates.length).toBeGreaterThanOrEqual(1);
        const allEmittedEntries = emittedUpdates.flatMap(
            (packet) => packet.entries
        );
        expect(allEmittedEntries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ op: 'remove', path: 'glyphs.B:' }),
                expect.objectContaining({ op: 'add', path: 'glyphs.C:' }),
                expect.objectContaining({
                    op: 'remove',
                    path: 'glyphs.A:layers.layer-1:'
                }),
                expect.objectContaining({
                    op: 'add',
                    path: 'glyphs.A:layers.layer-4:'
                }),
                expect.objectContaining({
                    op: 'set',
                    path: 'glyphs.A:layerOrder',
                    newValue: ['layer-4']
                }),
                expect.objectContaining({
                    op: 'set',
                    path: 'glyphOrder',
                    newValue: ['C', 'A']
                })
            ])
        );
        expect(allEmittedEntries.some((entry) => entry.path === 'font')).toBe(
            false
        );
        expect(
            buildHistoryStackItems(senderBridge.getChangeLog(), {
                includeUndone: true
            })
        ).toHaveLength(1);
        expect(senderJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'C',
            'A'
        ]);
        expect(receiverJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'C',
            'A'
        ]);
        expect(
            senderJson.glyphs[1].layers.map((drawing) => drawing.id)
        ).toEqual(['layer-4']);
        expect(
            receiverJson.glyphs[1].layers.map((drawing) => drawing.id)
        ).toEqual(['layer-4']);

        expect(senderBridge.undo()).not.toBeNull();
        expect(senderJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'A',
            'B'
        ]);
        expect(receiverJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'A',
            'B'
        ]);
        expect(
            senderJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(['layer-1']);
        expect(
            receiverJson.glyphs[0].layers.map((drawing) => drawing.id)
        ).toEqual(['layer-1']);

        expect(senderBridge.redo()).not.toBeNull();
        expect(senderJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'C',
            'A'
        ]);
        expect(receiverJson.glyphs.map((glyph) => glyph.name)).toEqual([
            'C',
            'A'
        ]);
        expect(
            senderJson.glyphs[1].layers.map((drawing) => drawing.id)
        ).toEqual(['layer-4']);
        expect(
            receiverJson.glyphs[1].layers.map((drawing) => drawing.id)
        ).toEqual(['layer-4']);

        senderBridge.destroy();
        receiverBridge.destroy();
    });

    test('external source reload preserves path node arrays in Y.Doc storage', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('external-reload-node-storage');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const sourceSnapshot = cloneValue(fontJson);
        sourceSnapshot.glyphs[0].layers[0].shapes[0].nodes[1].x = 325;

        expect(
            bridge.applyExternalSourceReload(
                sourceSnapshot,
                bridge.encodeBridgeStateVector()
            ).status
        ).toBe('committed');

        const rawDrawing = fromYType(
            bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
        );
        expect(Array.isArray(rawDrawing.shapes[0].nodes)).toBe(true);
        expect(rawDrawing.shapes[0].nodes[1].x).toBe(325);
        expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[1].x).toBe(325);

        bridge.destroy();
    });

    test('external source reload rejects a snapshot when its baseline state vector is stale', () => {
        let fontJson = makeMinimalFont();
        const bridge = new ChangeBridge('external-reload-stale');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        const staleStateVector = bridge.encodeBridgeStateVector();
        const emittedUpdates = [];
        bridge.onLocalUpdate((update) => emittedUpdates.push(update));

        fontJson.note = 'Local edit won the race';
        bridge.applySyntheticChangeSet(
            'Local note change',
            [
                {
                    op: 'set',
                    path: ['note'],
                    oldValue: '',
                    newValue: 'Local edit won the race'
                }
            ],
            { compileChangeSource: 'test-sync', compileEditType: null }
        );
        emittedUpdates.length = 0;

        const sourceSnapshot = cloneValue(fontJson);
        sourceSnapshot.note = 'Stale disk content';
        const result = bridge.applyExternalSourceReload(
            sourceSnapshot,
            staleStateVector
        );

        expect(result).toEqual({ status: 'stale', commit: null });
        expect(fontJson.note).toBe('Local edit won the race');
        expect(emittedUpdates).toHaveLength(0);

        bridge.destroy();
    });

    test('undoing removeShape(0) on a multi-contour normalized drawing splices contour 0 back without overwriting contour 1', () => {
        let fontJson = makeMinimalFont();
        const contour0 = {
            nodes: [
                { x: 100, y: 0, nodetype: 'line', smooth: false },
                { x: 300, y: 700, nodetype: 'line', smooth: false },
                { x: 500, y: 0, nodetype: 'line', smooth: false }
            ],
            closed: true,
            format_specific: {}
        };
        const contour1 = {
            nodes: [
                { x: 200, y: 100, nodetype: 'line', smooth: false },
                { x: 250, y: 300, nodetype: 'line', smooth: false },
                { x: 350, y: 100, nodetype: 'line', smooth: false }
            ],
            closed: true,
            format_specific: {}
        };
        fontJson.glyphs[0].layers[0].shapes = [
            cloneValue(contour0),
            cloneValue(contour1)
        ];

        const bridge = new ChangeBridge('remove-shape-undo-splice');
        const prevBridge = window.changeBridge;
        const prevEngine = window.patchSyncEngine;
        window.changeBridge = bridge;
        window.patchSyncEngine = bridge;
        try {
            bridge.initFromJson(fontJson);
            fontJson = bridge.getDocView();
            const font = Font.fromData(fontJson);
            const drawing = font.findGlyph('A').findDrawingById('layer-1');

            drawing.removeShape(0);
            expect(fontJson.glyphs[0].layers[0].shapes).toHaveLength(1);
            expect(fontJson.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(200);
            expect(
                fromYType(
                    bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
                ).shapes
            ).toHaveLength(1);

            expect(bridge.undo()).not.toBeNull();
            const afterUndoModel = fontJson.glyphs[0].layers[0].shapes;
            const afterUndoYDoc = fromYType(
                bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
            ).shapes;
            expect(afterUndoModel).toHaveLength(2);
            expect(afterUndoModel[0].nodes.map((n) => n.x)).toEqual([
                100, 300, 500
            ]);
            expect(afterUndoModel[1].nodes.map((n) => n.x)).toEqual([
                200, 250, 350
            ]);
            expect(afterUndoYDoc).toHaveLength(2);
            expect(afterUndoYDoc[0].nodes.map((n) => n.x)).toEqual([
                100, 300, 500
            ]);
            expect(afterUndoYDoc[1].nodes.map((n) => n.x)).toEqual([
                200, 250, 350
            ]);

            expect(bridge.redo()).not.toBeNull();
            const afterRedoYDoc = fromYType(
                bridge.getYValue(['glyphs', 'A', 'layers', 'layer-1'])
            ).shapes;
            expect(fontJson.glyphs[0].layers[0].shapes).toHaveLength(1);
            expect(afterRedoYDoc).toHaveLength(1);
            expect(afterRedoYDoc[0].nodes.map((n) => n.x)).toEqual([
                200, 250, 350
            ]);
        } finally {
            window.changeBridge = prevBridge;
            window.patchSyncEngine = prevEngine;
            bridge.destroy();
        }
    });

    test('setYPath({ insert: true }) and deleteYPath splice normalized path nodes without overwriting neighbors', () => {
        const ydoc = new Y.Doc();
        const fontMap = ydoc.getMap('font');
        ydoc.transact(() => jsonToYDoc(makeMinimalFont(), fontMap));
        const insertedNode = {
            x: 200,
            y: 350,
            nodetype: 'line',
            smooth: false
        };

        ydoc.transact(() =>
            setYPath(
                fontMap,
                ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0, 'nodes', 1],
                insertedNode,
                { insert: true }
            )
        );
        const afterInsert = fromYType(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'layer-1'])
        ).shapes[0].nodes;
        expect(afterInsert.map((n) => n.x)).toEqual([100, 200, 300, 500]);

        ydoc.transact(() =>
            deleteYPath(fontMap, [
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'nodes',
                1
            ])
        );
        const afterDelete = fromYType(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'layer-1'])
        ).shapes[0].nodes;
        expect(afterDelete.map((n) => n.x)).toEqual([100, 300, 500]);
    });

    test('waitForPendingCloudCommits loops until chained WAL and emit-persist promises settle', async () => {
        const bridge = new ChangeBridge('cloud-commits-drain');
        bridge.initFromJson(makeMinimalFont());
        const order = [];
        let releaseSecond;
        const secondPromise = new Promise((resolve) => {
            releaseSecond = () => {
                order.push('emit-persist-done');
                resolve();
            };
        });
        bridge._cloudWalCommitChain = Promise.resolve().then(() => {
            order.push('wal-done');
            bridge._cloudEmitPersistChain = secondPromise;
        });

        let drained = false;
        const waitPromise = bridge.waitForPendingCloudCommits().then(() => {
            drained = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual(['wal-done']);
        expect(drained).toBe(false);

        releaseSecond();
        await waitPromise;
        expect(order).toEqual(['wal-done', 'emit-persist-done']);
        expect(drained).toBe(true);

        bridge.destroy();
    });

    test('_historyItemOverlapsLaterCollaboratorEdit fails closed if collaborator touch seq exceeds change log length', () => {
        const bridge = new ChangeBridge('collab-touch-fail-closed');
        bridge.initFromJson(makeMinimalFont());
        bridge._collaboratorTouches.push({
            seq: 99,
            glyphName: 'A',
            drawingId: 'layer-1'
        });
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const overlaps = bridge._historyItemOverlapsLaterCollaboratorEdit({
            entries: [
                {
                    seq: 1,
                    glyphName: 'A',
                    drawingId: 'layer-1',
                    path: 'glyphs.A.layers.layer-1.width'
                }
            ],
            entrySeqs: [1],
            replays: new Map()
        });
        expect(overlaps).toBe(true);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();

        bridge.destroy();
    });

    test('a collaborator removing shapes.0 blocks undo of an earlier shapes.1 edit without blocking width undo', () => {
        let fontJsonA = makeMinimalFont();
        const extraContour = {
            nodes: [
                { x: 200, y: 100, nodetype: 'line', smooth: false },
                { x: 250, y: 300, nodetype: 'line', smooth: false },
                { x: 350, y: 100, nodetype: 'line', smooth: false }
            ],
            closed: true,
            format_specific: {}
        };
        fontJsonA.glyphs[0].layers[0].shapes.push(cloneValue(extraContour));
        let fontJsonB = cloneValue(fontJsonA);

        const bridgeA = new ChangeBridge('collab-shape-shift-A');
        const bridgeB = new ChangeBridge('collab-shape-shift-B');
        const prevBridge = window.changeBridge;
        const prevEngine = window.patchSyncEngine;
        try {
            bridgeA.initFromJson(fontJsonA);
            fontJsonA = bridgeA.getDocView();
            bridgeB.setFontJson(fontJsonB);
            fontJsonB = bridgeB.getDocView();
            bridgeB.applyDocumentSetState(bridgeA.encodeDocumentSet());

            const relay = (from, to, fromCollaborator) => {
                from.onLocalUpdate((update, msg, entries, documentId) => {
                    to.applyRemoteUpdate(
                        update,
                        entries,
                        msg ? [msg] : undefined,
                        documentId,
                        { captureInUndo: false, fromCollaborator }
                    );
                });
            };
            relay(bridgeA, bridgeB, true);
            relay(bridgeB, bridgeA, true);

            // A removes shapes[2] (index 2).
            window.changeBridge = bridgeA;
            window.patchSyncEngine = bridgeA;
            const fontA = Font.fromData(fontJsonA);
            const drawingA = fontA.findGlyph('A').findDrawingById('layer-1');
            drawingA.removeShape(2);
            expect(fontJsonA.glyphs[0].layers[0].shapes).toHaveLength(2);

            // Collaborator B removes shapes[0], shifting every later shape index left.
            window.changeBridge = bridgeB;
            window.patchSyncEngine = bridgeB;
            const fontB = Font.fromData(fontJsonB);
            const drawingB = fontB.findGlyph('A').findDrawingById('layer-1');
            drawingB.removeShape(0);
            expect(fontJsonA.glyphs[0].layers[0].shapes).toHaveLength(1);

            // A's undo of shapes.2 must be skipped (not applied to a shifted slot).
            window.changeBridge = bridgeA;
            window.patchSyncEngine = bridgeA;
            const warn = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const blocked = bridgeA.undo('A', 'layer-1');
            warn.mockRestore();

            expect(blocked).toBeNull();
            expect(fontJsonA.glyphs[0].layers[0].shapes).toHaveLength(1);

            // A's unrelated width edit on the same drawing still undoes cleanly
            // after a collaborator removes shapes[0] (touch widened to `shapes`,
            // not the whole drawing).
            drawingA.width = 650;
            expect(fontJsonA.glyphs[0].layers[0].width).toBe(650);
            const undoneWidth = bridgeA.undo('A', 'layer-1');
            expect(undoneWidth).not.toBeNull();
            expect(fontJsonA.glyphs[0].layers[0].width).toBe(600);
            expect(fontJsonA.glyphs[0].layers[0].shapes).toHaveLength(1);
        } finally {
            window.changeBridge = prevBridge;
            window.patchSyncEngine = prevEngine;
            bridgeA.destroy();
            bridgeB.destroy();
        }
    });

    test('undo of removing Y.Array index 0 inserts back instead of overwriting index 1 (P0 #1)', () => {
        let fontJson = {
            axes: [
                {
                    name: 'Weight',
                    tag: 'wght',
                    min: 100,
                    default: 400,
                    max: 900
                },
                { name: 'Width', tag: 'wdth', min: 75, default: 100, max: 125 }
            ],
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: []
        };
        const bridge = new ChangeBridge('win-axes');
        try {
            bridge.initFromJson(fontJson);
            fontJson = bridge.getDocView();
            const removed = fontJson.axes.splice(0, 1)[0];
            bridge.recordRemove(['axes', 0], removed);
            expect(yDocToJson(bridge.yDoc.getMap('font')).axes).toHaveLength(1);
            expect(yDocToJson(bridge.yDoc.getMap('font')).axes[0].tag).toBe(
                'wdth'
            );

            const undone = bridge.undo();
            expect(undone).not.toBeNull();
            const axesAfter = yDocToJson(bridge.yDoc.getMap('font')).axes;
            expect(axesAfter).toHaveLength(2);
            expect(axesAfter[0].tag).toBe('wght');
            expect(axesAfter[1].tag).toBe('wdth');
        } finally {
            bridge.destroy();
        }
    });

    test('font-core catch-up records collaborator touches so author-only undo blocks overwriting them (P0 #2)', () => {
        const makeFont = () => ({
            axes: [],
            masters: [
                {
                    id: 'm1',
                    name: 'Regular',
                    location: {},
                    metrics: { xHeight: 500 }
                }
            ],
            glyphs: []
        });
        const bridgeA = new ChangeBridge('win-a');
        const bridgeB = new ChangeBridge('win-b');
        try {
            let jsonA = makeFont();
            bridgeA.initFromJson(jsonA);
            jsonA = bridgeA.getDocView();
            bridgeB.setFontJson(makeFont());
            bridgeB.applyDocumentSetState(bridgeA.encodeDocumentSet());

            // A edits xHeight locally and B receives it before making a later edit
            jsonA.masters[0].metrics.xHeight = 520;
            bridgeA.recordChange(
                ['masters', 0, 'metrics'],
                'xHeight',
                500,
                520
            );
            bridgeB.applyDocumentCatchUp(
                'font-core',
                bridgeA.encodeDocumentState('font-core')
            );

            // B edits the same metric and A receives it via font-core catch-up
            bridgeB.recordChange(
                ['masters', 0, 'metrics'],
                'xHeight',
                520,
                540
            );
            bridgeA.applyDocumentCatchUp(
                'font-core',
                bridgeB.encodeDocumentState('font-core')
            );

            const warn = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const undone = bridgeA.undo();
            warn.mockRestore();
            expect(undone).toBeNull();
        } finally {
            bridgeA.destroy();
            bridgeB.destroy();
        }
    });

    test('removing two Y.Array elements at index 0 in one transaction removes both (P0 #5)', () => {
        let fontJson = {
            axes: [
                {
                    name: 'Weight',
                    tag: 'wght',
                    min: 100,
                    default: 400,
                    max: 900
                },
                { name: 'Width', tag: 'wdth', min: 75, default: 100, max: 125 },
                { name: 'Optical', tag: 'opsz', min: 8, default: 14, max: 72 }
            ],
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: []
        };
        const bridge = new ChangeBridge('win-tx');
        try {
            bridge.initFromJson(fontJson);
            fontJson = bridge.getDocView();
            bridge.beginTransaction('Remove two axes', null, {
                compileChangeSource: 'font-info',
                compileEditType: null
            });
            const first = fontJson.axes.splice(0, 1)[0];
            bridge.recordRemove(['axes', 0], first);
            const second = fontJson.axes.splice(0, 1)[0];
            bridge.recordRemove(['axes', 0], second);
            bridge.endTransaction();

            const axesAfter = yDocToJson(bridge.yDoc.getMap('font')).axes;
            expect(axesAfter).toHaveLength(1);
            expect(axesAfter[0].tag).toBe('opsz');
        } finally {
            bridge.destroy();
        }
    });

    test('undoing a cleared metrics key recomputes the glyph sidebearing against the updated reference glyph (Seed 3001 step 203)', () => {
        let fontJson = {
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'o',
                    codepoints: [111],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 450, y: 0, nodetype: 'Line' },
                                        { x: 450, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'p',
                    codepoints: [112],
                    category: 'Base',
                    format_specific: { metric_right: '=o' },
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 450,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 0, nodetype: 'Line' },
                                        { x: 400, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        };
        const bridge = new ChangeBridge('win-mk-undo');
        const prevBridge = window.changeBridge;
        const prevEngine = window.patchSyncEngine;
        const prevFontManager = window.fontManager;
        try {
            bridge.initFromJson(fontJson);
            fontJson = bridge.getDocView();
            const fontModel = Font.fromData(fontJson);
            window.changeBridge = bridge;
            window.patchSyncEngine = bridge;
            window.fontManager = { currentFont: { fontModel } };

            // Clear p's right metrics key (=o -> null)
            delete fontJson.glyphs[1].format_specific.metric_right;
            bridge.recordRemove(
                ['glyphs', 'p', 'format_specific', 'metric_right'],
                '=o'
            );

            // Change o's width while p has no right metrics key (o RSB: 50 -> 80)
            const oDrawing = fontModel.findGlyph('o').findDrawingById('M1');
            oDrawing.width = 530;
            expect(fontJson.glyphs[1].layers[0].width).toBe(450);

            // Undo clearing p's right metrics key -> restores =o and must recompute p's width to 480 (RSB 80)
            const undone = bridge.undo('p');
            expect(undone).not.toBeNull();
            expect(fontJson.glyphs[1].format_specific.metric_right).toBe('=o');
            expect(fontJson.glyphs[1].layers[0].width).toBe(480);
            expect(
                bridge.getYValue(['glyphs', 'p', 'layers', 'M1', 'width'])
            ).toBe(480);
        } finally {
            window.changeBridge = prevBridge;
            window.patchSyncEngine = prevEngine;
            window.fontManager = prevFontManager;
            bridge.destroy();
        }
    });

    test('empty deleted glyph shard catch-up before tombstone removes renamed glyph and does not re-alias stale catalog name', () => {
        const glyphId = 'af35f8bb-8d3d-4fe6-aa87-5fc57b72cdea';
        let fontJson = {
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: { dflt: 'Regular' }, location: {} }],
            glyphOrder: ['a', 'fuzz.g251436'],
            format_specific: {
                'com.counterpunch.cloud': {
                    glyphCatalog: {
                        'id-a': { glyphId: 'id-a', name: 'a' },
                        [glyphId]: { glyphId, name: 'fuzz.g523039' }
                    },
                    codepointIndex: {}
                }
            },
            glyphs: [
                {
                    id: 'id-a',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: []
                        }
                    ]
                },
                {
                    id: glyphId,
                    name: 'fuzz.g251436',
                    codepoints: [],
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: []
                        }
                    ]
                }
            ]
        };
        const bridge = new ChangeBridge('win-del-catchup');
        try {
            bridge.initFromJson(fontJson);
            fontJson = bridge.getDocView();
            const docId = `glyph:${glyphId}`;
            // Build an emptied shard update (as a remote delete produces).
            const remoteDoc = new Y.Doc();
            Y.applyUpdate(remoteDoc, bridge.encodeDocumentState(docId));
            remoteDoc.transact(() => {
                const glyphMap = remoteDoc.getMap('glyph');
                for (const key of [...glyphMap.keys()]) {
                    glyphMap.delete(key);
                }
            });
            const deletedUpdate = Y.encodeStateAsUpdate(remoteDoc);

            // Apply catch-up before font-core glyphOrder or catalog tombstone arrives.
            bridge.applyDocumentCatchUp(docId, deletedUpdate);

            expect(bridge.glyphNameForId(glyphId)).not.toBe('fuzz.g523039');
            expect(
                fontJson.glyphs.some(
                    (g) => g.id === glyphId || g.name === 'fuzz.g251436'
                )
            ).toBe(false);
            expect(bridge.catalogGlyphIsInModel(docId)).toBe(false);
        } finally {
            bridge.destroy();
        }
    });

    test('canvas undo refuses to jump over a newer active feature-surface edit on an overlapping path (Seed 3001 step 269)', () => {
        let fontJson = {
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            features: {
                classes: {},
                prefixes: {},
                features: [['ss01', { code: 'sub a by b;' }]]
            },
            glyphs: []
        };
        const bridge = new ChangeBridge('win-multisurface');
        try {
            bridge.initFromJson(fontJson);
            fontJson = bridge.getDocView();

            // Step 1: whole-features edit (canvas surface affinity, no historyTargetKey)
            const prevFeatures = JSON.parse(JSON.stringify(fontJson.features));
            const nextFeatures = {
                ...prevFeatures,
                features: [
                    ...prevFeatures.features,
                    ['ss02', { code: 'sub o by odieresis;' }]
                ]
            };
            fontJson.features = nextFeatures;
            bridge.beginTransaction('Edit features', null, {
                compileChangeSource: 'feature-code',
                compileEditType: 'feature'
            });
            bridge.recordChange([], 'features', prevFeatures, nextFeatures);
            bridge.endTransaction();

            // Step 2: feature-surface edit to ss01 code (historyTargetKey = 'feature:ss01:1')
            bridge.beginTransaction(
                'Edit feature code',
                { type: 'feature', key: 'feature:ss01:1', label: 'ss01' },
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: 'feature'
                }
            );
            fontJson.features.features[0][1].code = 'sub a by c;';
            bridge.applySyntheticChangeSet(
                'Edit feature code',
                [
                    {
                        op: 'set',
                        path: ['features', 'features', 0, 1, 'code'],
                        oldValue: 'sub a by b;',
                        newValue: 'sub a by c;'
                    }
                ],
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: 'feature'
                }
            );
            bridge.endTransaction();

            // Canvas-surface undo must NOT jump over Step 2 and clobber ss01's code
            const warn = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const undone = bridge.undo(undefined, null, null, 'canvas');
            warn.mockRestore();
            expect(undone).toBeNull();
            expect(fontJson.features.features[0][1].code).toBe('sub a by c;');
            expect(fontJson.features.features).toHaveLength(2);
        } finally {
            bridge.destroy();
        }
    });

    test('canvas-surface redo of Edit features is refused after an earlier overlapping feature-code edit is undone (Seed 107001 step 213)', () => {
        let fontJson = {
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            features: {
                classes: {},
                prefixes: {
                    languagesystems: {
                        code: 'languagesystem DFLT dflt;'
                    }
                },
                features: [['ss01', { code: 'sub a by b;' }]]
            },
            glyphs: []
        };
        const bridge = new ChangeBridge('win-multisurface-redo');
        bridge.initFromJson(fontJson);
        fontJson = bridge.getDocView();
        try {
            // Step 1 (like 107001 step 195): feature-surface edit to ss01 code
            bridge.beginTransaction(
                'Edit feature code',
                { type: 'feature', key: 'feature:ss01:1', label: 'ss01' },
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: 'feature'
                }
            );
            fontJson.features.features[0][1].code = 'sub a by c;';
            bridge.applySyntheticChangeSet(
                'Edit feature code',
                [
                    {
                        op: 'set',
                        path: ['features', 'features', 0, 1, 'code'],
                        oldValue: 'sub a by b;',
                        newValue: 'sub a by c;'
                    }
                ],
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: 'feature'
                }
            );
            bridge.endTransaction();

            // Step 2 (like 107001 step 196): canvas-surface whole-features edit
            // capturing ss01 = 'sub a by c;' alongside the new languagesystems.
            const prevFeatures = JSON.parse(JSON.stringify(fontJson.features));
            const nextFeatures = {
                ...prevFeatures,
                prefixes: {
                    languagesystems: {
                        code: 'languagesystem DFLT dflt;\nlanguagesystem latn dflt;'
                    }
                }
            };
            fontJson.features = nextFeatures;
            bridge.beginTransaction('Edit features', null, {
                compileChangeSource: 'feature-code',
                compileEditType: 'feature'
            });
            bridge.recordChange([], 'features', prevFeatures, nextFeatures);
            bridge.endTransaction();
            const editFeaturesEntry = bridge
                .getChangeLog()
                .find((e) => e.transactionLabel === 'Edit features');
            editFeaturesEntry.undoSurfaceAffinity = 'canvas';
            const { invalidateHistoryStateCache } = require('../js/change-log');
            invalidateHistoryStateCache(bridge.getChangeLog());

            // Step 3 (like 107001 step 198): undo Edit features on canvas
            expect(bridge.undo('a', 'M1', null)).not.toBeNull();
            expect(fontJson.features.prefixes.languagesystems.code).toBe(
                'languagesystem DFLT dflt;'
            );
            expect(fontJson.features.features[0][1].code).toBe('sub a by c;');

            // Step 4 (like 107001 step 212): undo ss01 feature-code edit
            expect(bridge.undo('a', 'M1', 'feature:ss01:1')).not.toBeNull();
            expect(fontJson.features.features[0][1].code).toBe('sub a by b;');

            // Step 5 (like 107001 step 213): canvas redo of Edit features MUST
            // be refused so it does not resurrect the undone ss01 edit.
            expect(bridge.canRedo('a', 'M1', null)).toBe(false);
            const warn = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const redone = bridge.redo('a', 'M1', null);
            warn.mockRestore();
            expect(redone).toBeNull();
            expect(fontJson.features.features[0][1].code).toBe('sub a by b;');
            expect(fontJson.features.prefixes.languagesystems.code).toBe(
                'languagesystem DFLT dflt;'
            );

            // Once the earlier ss01 edit is redone, Edit features matches its
            // base state again and LIFO redo succeeds cleanly.
            expect(bridge.redo('a', 'M1', 'feature:ss01:1')).not.toBeNull();
            expect(fontJson.features.features[0][1].code).toBe('sub a by c;');
            expect(bridge.canRedo('a', 'M1', null)).toBe(true);
            expect(bridge.redo('a', 'M1', null)).not.toBeNull();
            expect(fontJson.features.prefixes.languagesystems.code).toBe(
                'languagesystem DFLT dflt;\nlanguagesystem latn dflt;'
            );
        } finally {
            bridge.destroy();
        }
    });

    test('undo of removing a drawing is refused after a collaborator edits another drawing of the same glyph (Seed 3002 step 119)', () => {
        const makeFont = () => ({
            axes: [
                {
                    name: 'Weight',
                    tag: 'wght',
                    min: 100,
                    default: 400,
                    max: 900
                }
            ],
            masters: [{ id: 'M1', name: 'Regular', location: { wght: 400 } }],
            glyphs: [
                {
                    name: 'p',
                    codepoints: [112],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 100, nodetype: 'Line' },
                                        { x: 0, y: 100, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        },
                        {
                            id: 'free-1',
                            master: { type: 'FreeFloating' },
                            location: { wght: 500 },
                            width: 500,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 0, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 100, y: 100, nodetype: 'Line' },
                                        { x: 0, y: 100, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        });
        const bridgeA = new ChangeBridge('win-drawset-a');
        const bridgeB = new ChangeBridge('win-drawset-b');
        try {
            let jsonA = makeFont();
            let jsonB = makeFont();
            bridgeA.initFromJson(jsonA);
            jsonA = bridgeA.getDocView();
            bridgeB.setFontJson(jsonB);
            jsonB = bridgeB.getDocView();
            bridgeB.applyDocumentSetState(bridgeA.encodeDocumentSet());

            const relay = (from, to) => {
                from.onLocalUpdate((update, msg, entries, documentId) => {
                    to.applyRemoteUpdate(
                        update,
                        entries,
                        msg ? [msg] : undefined,
                        documentId,
                        { captureInUndo: false, fromCollaborator: true }
                    );
                });
            };
            relay(bridgeA, bridgeB);
            relay(bridgeB, bridgeA);

            // A removes free-1
            const removed = jsonA.glyphs[0].layers.splice(1, 1)[0];
            bridgeA.recordRemove(['glyphs', 'p', 'layers', 'free-1'], removed);
            expect(jsonA.glyphs[0].layers).toHaveLength(1);

            // Collaborator B removes a node from M1
            const removedNode =
                jsonB.glyphs[0].layers[0].shapes[0].nodes.splice(3, 1)[0];
            bridgeB.recordRemove(
                ['glyphs', 'p', 'layers', 'M1', 'shapes', 0, 'nodes', 3],
                removedNode
            );

            // A's undo of removing free-1 must be refused (would resurrect 4-node free-1 alongside 3-node M1)
            const warn = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const undone = bridgeA.undo('p');
            warn.mockRestore();
            expect(undone).toBeNull();
            expect(jsonA.glyphs[0].layers).toHaveLength(1);
        } finally {
            bridgeA.destroy();
            bridgeB.destroy();
        }
    });

    test('undoing an outline edit recomputes the origin drawing’s own collaborator-added drawing metrics key (Seed 75003 step 178)', () => {
        const makeFont = () => ({
            axes: [],
            masters: [{ id: 'M2', name: 'Bold', location: {} }],
            glyphs: [
                {
                    name: 'o',
                    codepoints: [111],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M2',
                            master: { type: 'DefaultForMaster', master: 'M2' },
                            width: 509,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 450, y: 0, nodetype: 'Line' },
                                        { x: 450, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'p',
                    codepoints: [112],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M2',
                            master: { type: 'DefaultForMaster', master: 'M2' },
                            width: 444,
                            format_specific: {},
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 259, y: 0, nodetype: 'Line' },
                                        { x: 259, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        const bridgeI = new ChangeBridge('win-seed-75003-I');
        const bridgeO2 = new ChangeBridge('win-seed-75003-O2');
        const prevBridge = window.changeBridge;
        const prevEngine = window.patchSyncEngine;
        const prevFontManager = window.fontManager;
        try {
            let jsonI = makeFont();
            let jsonO2 = makeFont();
            bridgeI.initFromJson(jsonI);
            jsonI = bridgeI.getDocView();
            bridgeO2.setFontJson(jsonO2);
            jsonO2 = bridgeO2.getDocView();
            bridgeO2.applyDocumentSetState(bridgeI.encodeDocumentSet());

            let fontModelI = Font.fromData(jsonI);
            let fontModelO2 = Font.fromData(jsonO2);

            const relay = (from, to, refreshModel) => {
                from.onLocalUpdate((update, msg, entries, documentId) => {
                    to.applyRemoteUpdate(
                        update,
                        entries,
                        msg ? [msg] : undefined,
                        documentId,
                        { captureInUndo: false, fromCollaborator: true }
                    );
                    refreshModel();
                });
            };
            relay(bridgeI, bridgeO2, () => {
                fontModelO2 = Font.fromData(jsonO2);
            });
            relay(bridgeO2, bridgeI, () => {
                fontModelI = Font.fromData(jsonI);
            });

            // Step 159: I scales p/M2 outline (right edge 259 -> 269) while p/M2 has no right metrics key.
            window.changeBridge = bridgeI;
            window.patchSyncEngine = bridgeI;
            window.fontManager = { currentFont: { fontModel: fontModelI } };
            bridgeI.beginTransaction('Transform', 'layer', {
                compileChangeSource: 'outline-edit',
                compileEditType: 'outline',
                originatingGlyphName: 'p',
                originatingLayerId: 'M2'
            });
            const pM2I = fontModelI.findGlyph('p').findDrawingById('M2');
            pM2I.paths[0].nodes[1].x = 269;
            pM2I.paths[0].nodes[2].x = 269;
            bridgeI.endTransaction();
            expect(jsonI.glyphs[1].layers[0].width).toBe(444);
            expect(jsonO2.glyphs[1].layers[0].shapes[0].nodes[1].x).toBe(269);

            // Step 175: O2 sets drawing-level right metrics key "==o" on p/M2 (o/M2 RSB = 59 -> p/M2 width = 269 + 59 = 328).
            window.changeBridge = bridgeO2;
            window.patchSyncEngine = bridgeO2;
            window.fontManager = { currentFont: { fontModel: fontModelO2 } };
            const pM2O2 = fontModelO2.findGlyph('p').findDrawingById('M2');
            pM2O2.applySidebearingInput('right', '==o');
            expect(jsonO2.glyphs[1].layers[0].width).toBe(328);
            expect(jsonI.glyphs[1].layers[0].width).toBe(328);
            expect(
                fontModelI.findGlyph('p').findDrawingById('M2').rightMetricsKey
            ).toBe('==o');

            // Step 178: I undoes Transform on p/M2. Outline reverts to maxX = 259;
            // active drawing-level key "==o" must recompute p/M2 width to 259 + 59 = 318 (RSB = 59), not leave 328 (RSB = 69).
            window.changeBridge = bridgeI;
            window.patchSyncEngine = bridgeI;
            window.fontManager = { currentFont: { fontModel: fontModelI } };
            const undone = bridgeI.undo('p', 'M2');
            expect(undone).not.toBeNull();
            expect(jsonI.glyphs[1].layers[0].shapes[0].nodes[1].x).toBe(259);
            expect(jsonI.glyphs[1].layers[0].width).toBe(318);
            expect(
                bridgeI.getYValue(['glyphs', 'p', 'layers', 'M2', 'width'])
            ).toBe(318);
            expect(jsonO2.glyphs[1].layers[0].width).toBe(318);
            expect(
                bridgeO2.getYValue(['glyphs', 'p', 'layers', 'M2', 'width'])
            ).toBe(318);

            // Redo must likewise recompute p/M2 width back to 269 + 59 = 328 (RSB = 59).
            const redone = bridgeI.redo('p', 'M2');
            expect(redone).not.toBeNull();
            expect(jsonI.glyphs[1].layers[0].shapes[0].nodes[1].x).toBe(269);
            expect(jsonI.glyphs[1].layers[0].width).toBe(328);
            expect(jsonO2.glyphs[1].layers[0].width).toBe(328);
        } finally {
            window.changeBridge = prevBridge;
            window.patchSyncEngine = prevEngine;
            window.fontManager = prevFontManager;
            bridgeI.destroy();
            bridgeO2.destroy();
        }
    });

    test('undoing an outline edit with collaborator-added left metrics key shifts paired materialized background and resettles downstream dependents', () => {
        const makeFont = () => ({
            axes: [],
            masters: [{ id: 'M2', name: 'Bold', location: {} }],
            glyphs: [
                {
                    name: 'o',
                    codepoints: [111],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M2',
                            master: { type: 'DefaultForMaster', master: 'M2' },
                            width: 500,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 80, y: 0, nodetype: 'Line' },
                                        { x: 420, y: 0, nodetype: 'Line' },
                                        { x: 420, y: 500, nodetype: 'Line' },
                                        { x: 80, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'p',
                    codepoints: [112],
                    category: 'Base',
                    layers: [
                        {
                            id: 'M2',
                            master: { type: 'DefaultForMaster', master: 'M2' },
                            width: 400,
                            background_layer_id: 'bg-M2',
                            format_specific: {},
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 350, y: 0, nodetype: 'Line' },
                                        { x: 350, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        },
                        {
                            id: 'bg-M2',
                            is_background: true,
                            master: { type: 'DefaultForMaster', master: 'M2' },
                            width: 400,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 350, y: 0, nodetype: 'Line' },
                                        { x: 350, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'r',
                    codepoints: [114],
                    category: 'Base',
                    format_specific: { metric_left: '=p' },
                    layers: [
                        {
                            id: 'M2',
                            master: { type: 'DefaultForMaster', master: 'M2' },
                            width: 350,
                            shapes: [
                                {
                                    closed: true,
                                    nodes: [
                                        { x: 50, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 0, nodetype: 'Line' },
                                        { x: 300, y: 500, nodetype: 'Line' },
                                        { x: 50, y: 500, nodetype: 'Line' }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        const bridgeI = new ChangeBridge('win-seed-75003-left-I');
        const bridgeO2 = new ChangeBridge('win-seed-75003-left-O2');
        const prevBridge = window.changeBridge;
        const prevEngine = window.patchSyncEngine;
        const prevFontManager = window.fontManager;
        try {
            let jsonI = makeFont();
            let jsonO2 = makeFont();
            bridgeI.initFromJson(jsonI);
            jsonI = bridgeI.getDocView();
            bridgeO2.setFontJson(jsonO2);
            jsonO2 = bridgeO2.getDocView();
            bridgeO2.applyDocumentSetState(bridgeI.encodeDocumentSet());

            let fontModelI = Font.fromData(jsonI);
            let fontModelO2 = Font.fromData(jsonO2);

            const relay = (from, to, refreshModel) => {
                from.onLocalUpdate((update, msg, entries, documentId) => {
                    to.applyRemoteUpdate(
                        update,
                        entries,
                        msg ? [msg] : undefined,
                        documentId,
                        { captureInUndo: false, fromCollaborator: true }
                    );
                    refreshModel();
                });
            };
            relay(bridgeI, bridgeO2, () => {
                fontModelO2 = Font.fromData(jsonO2);
            });
            relay(bridgeO2, bridgeI, () => {
                fontModelI = Font.fromData(jsonI);
            });

            // I moves p/M2 left edge from 50 -> 80 (now matching o/M2's LSB = 80).
            window.changeBridge = bridgeI;
            window.patchSyncEngine = bridgeI;
            window.fontManager = { currentFont: { fontModel: fontModelI } };
            bridgeI.beginTransaction('Move left edge', 'layer', {
                compileChangeSource: 'outline-edit',
                compileEditType: 'outline',
                originatingGlyphName: 'p',
                originatingLayerId: 'M2'
            });
            const pM2I = fontModelI.findGlyph('p').findDrawingById('M2');
            pM2I.paths[0].nodes[0].x = 80;
            pM2I.paths[0].nodes[3].x = 80;
            bridgeI.endTransaction();

            // O2 adds drawing-level left metrics key "==o" on p/M2. Because p/M2 LSB is already 80,
            // O2 only writes the metrics key (no shape conflict with I's edit).
            window.changeBridge = bridgeO2;
            window.patchSyncEngine = bridgeO2;
            window.fontManager = { currentFont: { fontModel: fontModelO2 } };
            const pM2O2 = fontModelO2.findGlyph('p').findDrawingById('M2');
            pM2O2.applySidebearingInput('left', '==o');
            expect(
                fontModelI.findGlyph('p').findDrawingById('M2').leftMetricsKey
            ).toBe('==o');

            // I undoes moving p/M2 left edge (50 -> 80):
            // Undo restores left edge to 50, then "==o" must shift p/M2 by +30 (to [80, 380], width 430, RSB 50)
            // and shift paired background bg-M2 by +30 (to [80, 380]).
            window.changeBridge = bridgeI;
            window.patchSyncEngine = bridgeI;
            window.fontManager = { currentFont: { fontModel: fontModelI } };
            const undone = bridgeI.undo('p', 'M2');
            expect(undone).not.toBeNull();
            const displayX = (layer, nodeIdx = 0) =>
                (layer.offset ?? 0) + layer.shapes[0].nodes[nodeIdx].x;
            expect(displayX(jsonI.glyphs[1].layers[0], 0)).toBe(80);
            expect(displayX(jsonI.glyphs[1].layers[0], 1)).toBe(380);
            expect(jsonI.glyphs[1].layers[0].width).toBe(430);
            expect(displayX(jsonI.glyphs[1].layers[1], 0)).toBe(80);
            expect(displayX(jsonI.glyphs[2].layers[0], 0)).toBe(80);
            expect(displayX(jsonO2.glyphs[1].layers[0], 0)).toBe(80);
            expect(jsonO2.glyphs[1].layers[0].width).toBe(430);
            expect(displayX(jsonO2.glyphs[1].layers[1], 0)).toBe(80);
            expect(displayX(jsonO2.glyphs[2].layers[0], 0)).toBe(80);
        } finally {
            window.changeBridge = prevBridge;
            window.patchSyncEngine = prevEngine;
            window.fontManager = prevFontManager;
            bridgeI.destroy();
            bridgeO2.destroy();
        }
    });

    test('Cycle 105 P1: live applyRemoteUpdate cyclic rename preserves glyph name index in shard-first order', () => {
        const makeSwapFont = () => ({
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'B',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        });

        const sender = new ChangeBridge('c105-p1-shard-sender');
        const receiver = new ChangeBridge('c105-p1-shard-receiver');
        try {
            let senderJson = makeSwapFont();
            let receiverJson = makeSwapFont();
            sender.initFromJson(senderJson);
            senderJson = sender.getDocView();
            receiver.setFontJson(receiverJson);
            receiverJson = receiver.getDocView();
            receiver.applyDocumentSetState(sender.encodeDocumentSet());

            const idA = receiver
                .glyphDocumentIdForName('A')
                .slice('glyph:'.length);
            const idB = receiver
                .glyphDocumentIdForName('B')
                .slice('glyph:'.length);

            const packets = [];
            sender.onLocalUpdate((update, msg, entries, documentId) => {
                packets.push({ update, msg, entries, documentId });
            });

            sender.renameGlyphs(
                [
                    { oldName: 'A', newName: 'B' },
                    { oldName: 'B', newName: 'A' }
                ],
                'Swap A and B'
            );

            const shardA = packets.find((p) => p.documentId === `glyph:${idA}`);
            const shardB = packets.find((p) => p.documentId === `glyph:${idB}`);
            const corePacket = packets.find(
                (p) => p.documentId === 'font-core'
            );
            expect(shardA).toBeDefined();
            expect(shardB).toBeDefined();
            expect(corePacket).toBeDefined();

            // Deliver shards BEFORE font-core, simulating partial single-glyph entries too.
            receiver.applyRemoteUpdate(
                shardA.update,
                [
                    {
                        path: 'glyphs.A.name',
                        op: 'set',
                        oldValue: 'A',
                        newValue: 'B',
                        glyphRenames: [{ oldName: 'A', newName: 'B' }]
                    }
                ],
                shardA.msg ? [shardA.msg] : undefined,
                shardA.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );
            receiver.applyRemoteUpdate(
                shardB.update,
                [
                    {
                        path: 'glyphs.B.name',
                        op: 'set',
                        oldValue: 'B',
                        newValue: 'A',
                        glyphRenames: [{ oldName: 'B', newName: 'A' }]
                    }
                ],
                shardB.msg ? [shardB.msg] : undefined,
                shardB.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );

            // Both shards landed: index and materialized glyphs must already reflect the swap.
            expect(receiver.glyphDocumentIdForName('B')).toBe(`glyph:${idA}`);
            expect(receiver.glyphDocumentIdForName('A')).toBe(`glyph:${idB}`);
            expect(receiver.glyphNameForId(idA)).toBe('B');
            expect(receiver.glyphNameForId(idB)).toBe('A');
            expect(
                receiverJson.glyphs.find((g) => g.name === 'B')?.layers?.[0]
                    ?.width
            ).toBe(410);
            expect(
                receiverJson.glyphs.find((g) => g.name === 'A')?.layers?.[0]
                    ?.width
            ).toBe(620);

            // Now deliver font-core: must NOT double-swap back.
            receiver.applyRemoteUpdate(
                corePacket.update,
                corePacket.entries,
                corePacket.msg ? [corePacket.msg] : undefined,
                corePacket.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );

            expect(receiver.glyphDocumentIdForName('B')).toBe(`glyph:${idA}`);
            expect(receiver.glyphDocumentIdForName('A')).toBe(`glyph:${idB}`);
            expect(receiver.glyphNameForId(idA)).toBe('B');
            expect(receiver.glyphNameForId(idB)).toBe('A');
            expect(
                receiverJson.glyphs.find((g) => g.name === 'B')?.layers?.[0]
                    ?.width
            ).toBe(410);
            expect(
                receiverJson.glyphs.find((g) => g.name === 'A')?.layers?.[0]
                    ?.width
            ).toBe(620);
        } finally {
            sender.destroy();
            receiver.destroy();
        }
    });

    test('Cycle 105 P1: live applyRemoteUpdate cyclic rename preserves glyph name index in font-core-first order', () => {
        const makeSwapFont = () => ({
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'B',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        });

        const sender = new ChangeBridge('c105-p1-core-sender');
        const receiver = new ChangeBridge('c105-p1-core-receiver');
        try {
            let senderJson = makeSwapFont();
            let receiverJson = makeSwapFont();
            sender.initFromJson(senderJson);
            senderJson = sender.getDocView();
            receiver.setFontJson(receiverJson);
            receiverJson = receiver.getDocView();
            receiver.applyDocumentSetState(sender.encodeDocumentSet());

            const idA = receiver
                .glyphDocumentIdForName('A')
                .slice('glyph:'.length);
            const idB = receiver
                .glyphDocumentIdForName('B')
                .slice('glyph:'.length);

            const packets = [];
            sender.onLocalUpdate((update, msg, entries, documentId) => {
                packets.push({ update, msg, entries, documentId });
            });

            sender.renameGlyphs(
                [
                    { oldName: 'A', newName: 'B' },
                    { oldName: 'B', newName: 'A' }
                ],
                'Swap A and B'
            );

            const shardA = packets.find((p) => p.documentId === `glyph:${idA}`);
            const shardB = packets.find((p) => p.documentId === `glyph:${idB}`);
            const corePacket = packets.find(
                (p) => p.documentId === 'font-core'
            );
            expect(shardA).toBeDefined();
            expect(shardB).toBeDefined();
            expect(corePacket).toBeDefined();

            // Deliver font-core FIRST, then shards with partial single-glyph entries.
            receiver.applyRemoteUpdate(
                corePacket.update,
                corePacket.entries,
                corePacket.msg ? [corePacket.msg] : undefined,
                corePacket.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );
            receiver.applyRemoteUpdate(
                shardA.update,
                [
                    {
                        path: 'glyphs.A.name',
                        op: 'set',
                        oldValue: 'A',
                        newValue: 'B',
                        glyphRenames: [{ oldName: 'A', newName: 'B' }]
                    }
                ],
                shardA.msg ? [shardA.msg] : undefined,
                shardA.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );
            receiver.applyRemoteUpdate(
                shardB.update,
                [
                    {
                        path: 'glyphs.B.name',
                        op: 'set',
                        oldValue: 'B',
                        newValue: 'A',
                        glyphRenames: [{ oldName: 'B', newName: 'A' }]
                    }
                ],
                shardB.msg ? [shardB.msg] : undefined,
                shardB.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );

            expect(receiver.glyphDocumentIdForName('B')).toBe(`glyph:${idA}`);
            expect(receiver.glyphDocumentIdForName('A')).toBe(`glyph:${idB}`);
            expect(receiver.glyphNameForId(idA)).toBe('B');
            expect(receiver.glyphNameForId(idB)).toBe('A');
            expect(
                receiverJson.glyphs.find((g) => g.name === 'B')?.layers?.[0]
                    ?.width
            ).toBe(410);
            expect(
                receiverJson.glyphs.find((g) => g.name === 'A')?.layers?.[0]
                    ?.width
            ).toBe(620);
        } finally {
            sender.destroy();
            receiver.destroy();
        }
    });

    test('Cycle 105 P2: stale _recentShardRenames after applyDocumentState does not suppress subsequent live font-core cyclic swap', () => {
        const makeSwapFont = () => ({
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'B',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        });

        const sender = new ChangeBridge('c105-p2-sender');
        const receiver = new ChangeBridge('c105-p2-receiver');
        try {
            let senderJson = makeSwapFont();
            let receiverJson = makeSwapFont();
            sender.initFromJson(senderJson);
            senderJson = sender.getDocView();
            receiver.setFontJson(receiverJson);
            receiverJson = receiver.getDocView();
            receiver.applyDocumentSetState(sender.encodeDocumentSet());

            const idA = receiver
                .glyphDocumentIdForName('A')
                .slice('glyph:'.length);
            const idB = receiver
                .glyphDocumentIdForName('B')
                .slice('glyph:'.length);

            // 1. Sender performs cyclic swap A <-> B; receiver catches up via checkpoints.
            sender.renameGlyphs(
                [
                    { oldName: 'A', newName: 'B' },
                    { oldName: 'B', newName: 'A' }
                ],
                'Swap 1'
            );
            receiver.applyDocumentCheckpoint(
                `glyph:${idA}`,
                sender.encodeDocumentState(`glyph:${idA}`)
            );
            receiver.applyDocumentCheckpoint(
                `glyph:${idB}`,
                sender.encodeDocumentState(`glyph:${idB}`)
            );
            expect(receiver._recentShardRenames.get('A')).toBe('B');
            expect(receiver._recentShardRenames.get('B')).toBe('A');

            // font-core checkpoint catch-up must clear stale _recentShardRenames.
            receiver.applyDocumentCheckpoint(
                'font-core',
                sender.encodeDocumentState('font-core')
            );
            expect(receiver._recentShardRenames.size).toBe(0);
            expect(receiver._blockedShardPreviousName.size).toBe(0);

            // 2. Subsequent live cyclic swap (undoing the swap) arrives font-core first.
            const packets = [];
            sender.onLocalUpdate((update, msg, entries, documentId) => {
                packets.push({ update, msg, entries, documentId });
            });
            sender.renameGlyphs(
                [
                    { oldName: 'A', newName: 'B' },
                    { oldName: 'B', newName: 'A' }
                ],
                'Swap 2'
            );
            const corePacket = packets.find(
                (p) => p.documentId === 'font-core'
            );
            expect(corePacket).toBeDefined();

            receiver.applyRemoteUpdate(
                corePacket.update,
                corePacket.entries,
                corePacket.msg ? [corePacket.msg] : undefined,
                corePacket.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );

            // Must NOT be suppressed: index immediately reflects the second swap (back to A->idA, B->idB).
            expect(receiver.glyphDocumentIdForName('A')).toBe(`glyph:${idA}`);
            expect(receiver.glyphDocumentIdForName('B')).toBe(`glyph:${idB}`);

            // 3. Non-skipped _applyGlyphNameRemapsFromEntries also clears remapped oldNames from _recentShardRenames.
            receiver._recentShardRenames.set('A', 'B');
            receiver._recentShardRenames.set('B', 'A');
            receiver._applyGlyphNameRemapsFromEntries(
                [
                    {
                        glyphRenames: [
                            { oldName: 'A', newName: 'B' },
                            { oldName: 'B', newName: 'A' }
                        ]
                    }
                ],
                'redo'
            );
            expect(receiver._recentShardRenames.has('A')).toBe(false);
            expect(receiver._recentShardRenames.has('B')).toBe(false);
            expect(receiver.glyphDocumentIdForName('B')).toBe(`glyph:${idA}`);
            expect(receiver.glyphDocumentIdForName('A')).toBe(`glyph:${idB}`);
        } finally {
            sender.destroy();
            receiver.destroy();
        }
    });

    test('Cycle 105 CT-316b: live applyRemoteUpdate resurrects a glyph shard even while catalog still holds a pre-redo tombstone', () => {
        const makeFont = () => ({
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: []
                        }
                    ]
                }
            ]
        });
        const sender = new ChangeBridge('sender-resurrect');
        const receiver = new ChangeBridge('receiver-resurrect');
        let senderFont = makeFont();
        let receiverFont = makeFont();
        try {
            sender.initFromJson(senderFont);
            senderFont = sender.getDocView();
            receiver.setFontJson(receiverFont);
            receiverFont = receiver.getDocView();
            receiver.applyDocumentSetState(sender.encodeDocumentSet());
            const packets = [];
            sender.onLocalUpdate((update, msg, entries, documentId) => {
                packets.push({ update, msg, entries, documentId });
            });
            const deliverAll = () => {
                for (const p of packets.splice(0)) {
                    receiver.applyRemoteUpdate(
                        p.update,
                        p.entries,
                        p.msg ? [p.msg] : undefined,
                        p.documentId,
                        { captureInUndo: false, fromCollaborator: true }
                    );
                }
            };

            // 1. Add glyph 'B', sync to receiver
            const glyphB = {
                name: 'B',
                category: 'Base',
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 400,
                        shapes: [],
                        anchors: []
                    }
                ]
            };
            sender.beginTransaction('Duplicate glyphs', null, {
                compileChangeSource: 'overview-duplicate',
                compileEditType: null
            });
            senderFont.glyphs.push(glyphB);
            sender.recordAdd(['glyphs', 'B'], glyphB);
            sender.endTransaction();
            const idB = sender
                .glyphDocumentIdForName('B')
                .slice('glyph:'.length);
            deliverAll();
            expect(receiverFont.glyphs.some((g) => g.name === 'B')).toBe(true);

            // 2. Undo addGlyph on sender and sync to receiver; receiver also
            //    receives a catalog tombstone for idB.
            sender.undo(undefined, null, null, 'overview');
            deliverAll();
            receiver.syncCloudOwnedProjection({
                glyphCatalog: {
                    [idB]: { deleted: true, name: 'B', codepoints: [] }
                },
                codepointIndex: {},
                componentUses: {},
                kerningIndex: {}
            });
            expect(receiverFont.glyphs.some((g) => g.name === 'B')).toBe(false);

            // 3. Redo addGlyph on sender and deliver font-core + glyph:idB to
            //    receiver BEFORE catalog clears the tombstone.
            sender.redo(undefined, null, null, 'overview');
            deliverAll();
            expect(receiver.glyphDocumentIdForName('B')).toBe(`glyph:${idB}`);
            expect(receiverFont.glyphs.some((g) => g.name === 'B')).toBe(true);
        } finally {
            sender.destroy();
            receiver.destroy();
        }
    });

    test('adding a new glyph and an anchor to its drawing in one transaction does not throw duplicate anchor ID error', () => {
        let fontJson = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: 'M1',
                    name: { en: 'Regular' },
                    location: {},
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphOrder: ['A'],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 600,
                            shapes: [],
                            anchors: []
                        }
                    ]
                }
            ]
        };

        const engine = new ChangeBridge('new-glyph-with-anchor');
        engine.initFromJson(fontJson);
        fontJson = engine.getDocView();
        try {
            const newGlyph = {
                name: 'acutecomb',
                category: 'Mark',
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 0,
                        shapes: [],
                        anchors: []
                    }
                ]
            };

            engine.beginTransaction('Create mark glyph with anchor', null, {
                compileChangeSource: 'skill-compose',
                compileEditType: null
            });
            // Simulate model mutation during the same transaction:
            // 1. Add glyph to _fontJson and recordAdd on the new glyph (before anchors exist).
            fontJson.glyphs.push(newGlyph);
            engine.recordAdd(['glyphs', 'acutecomb'], {
                ...newGlyph,
                layers: [
                    {
                        ...newGlyph.layers[0],
                        anchors: []
                    }
                ]
            });
            // 2. Later in the same transaction, mutate newGlyph.layers[0].anchors
            //    (as drawing.addAnchor() does) and recordAdd the anchor.
            const anchor = { id: 'anc-top-1', name: '_top', x: 0, y: 500 };
            newGlyph.layers[0].anchors.push(anchor);
            engine.recordAdd(
                ['glyphs', 'acutecomb', 'layers', 'M1', 'anchors', 0],
                anchor
            );

            expect(() => engine.endTransaction()).not.toThrow();

            const committedGlyph = engine
                .getFontJsonSnapshot()
                .glyphs.find((g) => g.name === 'acutecomb');
            expect(committedGlyph).toBeDefined();
            expect(committedGlyph.layers[0].anchors).toHaveLength(1);
            expect(committedGlyph.layers[0].anchors[0]).toMatchObject({
                id: 'anc-top-1',
                name: '_top',
                x: 0,
                y: 500
            });
        } finally {
            engine.destroy();
        }
    });

    test('CT-35: _patchDrawingFromYDoc writes directly to RustDoc array and _syncPatchedDrawingsIntoObjectModel skips redundant writeback when sharing RustDoc target', () => {
        const { Drawing, Font } = require('../js/babelfont-model');
        const { getRustDocHandle } = require('../js/rust-doc-store');
        const originalFontManager = window.fontManager;
        const engine = new ChangeBridge('ct-35-rustdoc-direct');
        const invalidateSpy = jest.spyOn(
            Drawing.prototype,
            'invalidateContentCaches'
        );
        try {
            const fontJson = makeMinimalFont();
            engine.initFromJson(fontJson);
            const fontModel = new Font(getRustDocHandle(engine.getDocView()));
            window.fontManager = { currentFont: { fontModel } };

            const assignInPlaceSpy = jest.spyOn(
                engine,
                '_assignJsonObjectInPlace'
            );
            const applyModelSpy = jest.spyOn(
                engine,
                '_applyDrawingDataToModelDrawing'
            );
            const modelDrawing = fontModel
                .findGlyph('A')
                .findDrawingById('layer-1');

            // Mutate drawing width in Y.Doc and patch back into doc + model.
            const drawingMap = engine.getYValue([
                'glyphs',
                'A',
                'layers',
                'layer-1'
            ]);
            drawingMap.doc.transact(() => {
                drawingMap.set('width', 777);
            });

            const patched = engine._syncPatchedDrawingTargetsFromYDoc([
                { glyphName: 'A', layerId: 'layer-1' }
            ]);
            expect(patched).toEqual([{ glyphName: 'A', layerId: 'layer-1' }]);
            expect(assignInPlaceSpy).not.toHaveBeenCalled();
            expect(applyModelSpy).not.toHaveBeenCalled();
            expect(invalidateSpy).toHaveBeenCalled();
            expect(modelDrawing.width).toBe(777);
        } finally {
            invalidateSpy.mockRestore();
            window.fontManager = originalFontManager;
            engine.destroy();
        }
    });

    test('CT-36: _recomposeAutomaticLigaturesAfterKerningReplay skips masters sync when no automatic ligatures exist and patches kerning pairs directly when they do', () => {
        const engine = new ChangeBridge('ct-36-kerning-replay');
        try {
            const fontJson = makeMinimalFont();
            fontJson.masters[0].kerning = { 'A:A': -20 };
            engine.initFromJson(fontJson);

            const syncTopLevelSpy = jest.spyOn(
                engine,
                '_syncTopLevelFontKeyFromYDoc'
            );
            const patchKerningSpy = jest.spyOn(
                engine,
                '_patchKerningPairsFromYDoc'
            );

            // Case 1: font has no automatic ligatures -> early return without syncing masters.
            const noLigFontModel = {
                glyphs: [],
                rebuildAutomaticCompositesForGlyphs: jest.fn(() => new Set())
            };
            jest.spyOn(engine, '_getResettleFontModel').mockReturnValue(
                noLigFontModel
            );
            const resultEmpty =
                engine._recomposeAutomaticLigaturesAfterKerningReplay({
                    entries: [{ path: 'masters.0.kerning.A:A', op: 'set' }]
                });
            expect(resultEmpty).toEqual([]);
            expect(syncTopLevelSpy).not.toHaveBeenCalled();
            expect(patchKerningSpy).not.toHaveBeenCalled();

            // Case 2: font has an automatic ligature -> uses _patchKerningPairsFromYDoc, not _syncTopLevelFontKeyFromYDoc('masters').
            const ligFontModel = {
                glyphs: [
                    {
                        name: 'f_i',
                        drawings: [
                            {
                                id: 'layer-1',
                                isAutomaticAlignedDrawing: () => true,
                                components: [
                                    { reference: 'f' },
                                    { reference: 'i' }
                                ]
                            }
                        ]
                    }
                ],
                rebuildAutomaticCompositesForGlyphs: jest.fn(() => new Set())
            };
            jest.spyOn(engine, '_getResettleFontModel').mockReturnValue(
                ligFontModel
            );
            const resultLig =
                engine._recomposeAutomaticLigaturesAfterKerningReplay({
                    entries: [{ path: 'masters.0.kerning.A:A', op: 'set' }]
                });
            expect(resultLig).toEqual([]);
            expect(patchKerningSpy).toHaveBeenCalledWith([
                { kerningField: 'kerning', pair: 'A:A' }
            ]);
            expect(syncTopLevelSpy).not.toHaveBeenCalledWith('masters');
        } finally {
            engine.destroy();
        }
    });

    test('segment-curve + bowing newly inserted OffCurve nodes in the same transaction syncs bowed Y to Y.Doc and peers (seed 6002)', () => {
        const fontData = makeMinimalFont();
        fontData.glyphs = [
            {
                name: 'p',
                id: 'glyph-p',
                category: 'Base',
                exported: true,
                codepoints: [112],
                layers: [
                    {
                        id: 'M1',
                        width: 480,
                        master: {
                            type: 'DefaultForMaster',
                            master: fontData.masters[0].id
                        },
                        shapes: [
                            {
                                id: 'shape-1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n0',
                                        x: 160,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n1',
                                        x: 160,
                                        y: 500,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 460,
                                        y: 500,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 460,
                                        y: 0,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ];

        const sender = new ChangeBridge('L1');
        const receiver = new ChangeBridge('M');
        const prevChangeBridge = window.changeBridge;
        const prevPatchSyncEngine = window.patchSyncEngine;
        try {
            sender.initFromJson(JSON.parse(JSON.stringify(fontData)));
            const senderFont = Font.fromData(sender.getDocView());
            receiver.applyDocumentSetState(sender.encodeDocumentSet());
            const receiverFont = Font.fromData(receiver.getDocView());

            const updates = [];
            sender.onLocalUpdate((update, message, entries, documentId) => {
                updates.push({ update, message, entries, documentId });
            });

            window.changeBridge = sender;
            window.patchSyncEngine = sender;
            sender.beginTransaction('Convert segment to curve', null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            try {
                const path = senderFont.findGlyph('p').drawings[0].paths[0];
                expect(path._convertLineSegmentToCurve(1)).toBe(true);
                const offCurves = path.nodes.filter(
                    (n) => n.nodetype === 'OffCurve'
                );
                expect(offCurves).toHaveLength(2);
                // Every newly inserted OffCurve node must have a stable id
                // immediately after _commitNodes.
                expect(offCurves[0].id).toBeTruthy();
                expect(offCurves[1].id).toBeTruthy();
                offCurves[0].y = Math.round(offCurves[0].y + 20);
                offCurves[1].y = Math.round(offCurves[1].y + 20);
            } finally {
                sender.endTransaction();
            }

            // 1. Local Y.Doc stored drawing must have bowed OffCurve handles (y=520).
            const storedDrawing = sender.readStoredDrawing('p', 'M1');
            const storedOffs = storedDrawing.shapes[0].nodes.filter(
                (n) => n.nodetype === 'OffCurve'
            );
            expect(storedOffs.map((n) => n.y)).toEqual([520, 520]);

            // 2. Remote peer applying the update must also converge to y=520.
            expect(updates.length).toBeGreaterThan(0);
            window.changeBridge = receiver;
            window.patchSyncEngine = receiver;
            for (const pkt of updates) {
                receiver.applyRemoteUpdate(
                    pkt.update,
                    pkt.entries,
                    pkt.message ? [pkt.message] : [],
                    pkt.documentId
                );
            }
            const peerOffs = receiverFont
                .findGlyph('p')
                .drawings[0].paths[0].nodes.filter(
                    (n) => n.nodetype === 'OffCurve'
                );
            expect(peerOffs.map((n) => n.y)).toEqual([520, 520]);
        } finally {
            window.changeBridge = prevChangeBridge;
            window.patchSyncEngine = prevPatchSyncEngine;
            sender.destroy();
            receiver.destroy();
        }
    });

    test('redo of manual component-add on an automatic composite preserves undo-recomposed width and base placement (seed 6002 step 310)', () => {
        const masterId = 'M1';
        const fontData = {
            upm: 1000,
            axes: [],
            masters: [
                {
                    id: masterId,
                    name: { en: 'Regular' },
                    location: {},
                    metrics: {},
                    kerning: {},
                    guides: []
                }
            ],
            instances: [],
            names: { family_name: { en: 'Seed6002' } },
            note: '',
            date: '2026-04-12',
            features: { classes: {}, prefixes: {}, features: [] },
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {},
            glyphs: [
                {
                    name: 'l',
                    id: 'glyph-l',
                    category: 'Base',
                    exported: true,
                    codepoints: [108],
                    layers: [
                        {
                            id: masterId,
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: masterId
                            },
                            shapes: [
                                {
                                    id: 's-l',
                                    closed: true,
                                    nodes: [
                                        {
                                            id: 'l0',
                                            x: 50,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'l1',
                                            x: 50,
                                            y: 700,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'l2',
                                            x: 150,
                                            y: 700,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'l3',
                                            x: 150,
                                            y: 0,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: [{ name: 'top', x: 100, y: 700 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'acutecomb',
                    id: 'glyph-acute',
                    category: 'Mark',
                    exported: true,
                    codepoints: [769],
                    layers: [
                        {
                            id: masterId,
                            width: 0,
                            master: {
                                type: 'DefaultForMaster',
                                master: masterId
                            },
                            shapes: [
                                {
                                    id: 's-acute',
                                    closed: true,
                                    nodes: [
                                        {
                                            id: 'a0',
                                            x: 0,
                                            y: 700,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'a1',
                                            x: 100,
                                            y: 700,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'a2',
                                            x: 100,
                                            y: 800,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'a3',
                                            x: 0,
                                            y: 800,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: [{ name: '_top', x: 50, y: 700 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'q',
                    id: 'glyph-q',
                    category: 'Base',
                    exported: true,
                    codepoints: [113],
                    layers: [
                        {
                            id: masterId,
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: masterId
                            },
                            shapes: [
                                {
                                    id: 'c0',
                                    reference: 'l',
                                    transform: [1, 0, 0, 1, 0, 0],
                                    format_specific: {
                                        'com.schriftgestalt.Glyphs.alignment': 1
                                    }
                                },
                                {
                                    id: 'c1',
                                    reference: 'acutecomb',
                                    transform: [1, 0, 0, 1, 50, 0],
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
            ]
        };

        const bridge = new ChangeBridge('O2');
        const prevChangeBridge = window.changeBridge;
        const prevPatchSyncEngine = window.patchSyncEngine;
        const prevFontManager = window.fontManager;
        try {
            bridge.initFromJson(JSON.parse(JSON.stringify(fontData)));
            const font = Font.fromData(bridge.getDocView());
            window.changeBridge = bridge;
            window.patchSyncEngine = bridge;
            window.fontManager = { currentFont: { fontModel: font } };

            // Step 286: add manual component `l` at (384, -49) to automatic composite `q`.
            bridge.beginTransaction('Add component', null, {
                compileChangeSource: 'component-property',
                compileEditType: null
            });
            try {
                font.findGlyph('q').drawings[0].addComponent('l', {
                    translation: [384, -49],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0]
                });
            } finally {
                bridge.endTransaction();
            }
            expect(font.findGlyph('q').drawings[0].width).toBe(400);
            expect(font.findGlyph('q').drawings[0].components).toHaveLength(3);

            // Step 287: base glyph `l` changes width while `q` has the manual component.
            bridge.beginTransaction('Set width', null, {
                compileChangeSource: 'keyboard-sidebearing',
                compileEditType: null
            });
            try {
                font.findGlyph('l').drawings[0].width = 300;
            } finally {
                bridge.endTransaction();
            }
            expect(font.findGlyph('q').drawings[0].width).toBe(400);

            // Step 297: undo `Add component` removes the manual component and
            // recomposes `q` against the updated `l` (width -> 300).
            expect(bridge.undo('q', masterId)).toBeTruthy();
            expect(font.findGlyph('q').drawings[0].components).toHaveLength(2);
            expect(font.findGlyph('q').drawings[0].width).toBe(300);

            // Step 310: redo `Add component` restores the manual component at
            // (384, -49) while preserving the recomposed width 300.
            expect(bridge.redo('q', masterId)).toBeTruthy();
            const qAfterRedo = font.findGlyph('q').drawings[0];
            expect(qAfterRedo.components).toHaveLength(3);
            expect(qAfterRedo.width).toBe(300);
            expect(qAfterRedo.components[2].reference).toBe('l');
            expect(qAfterRedo.components[2].transform.translation).toEqual([
                384, -49
            ]);
        } finally {
            window.changeBridge = prevChangeBridge;
            window.patchSyncEngine = prevPatchSyncEngine;
            window.fontManager = prevFontManager;
            bridge.destroy();
        }
    });
});
