/**
 * Every route by which a font can change, and what each reader of its
 * “unsaved” state says after it, after a save, and after an edit made while
 * a save runs. The fonts, the engine and its wiring, the canvas, Font info,
 * the Save button and the cloud plugin are the real ones; only the storage,
 * the compile worker and the room behind them are stand-ins.
 */
const fs = require('fs');
const path = require('path');
const {
    fontCompilation,
    fullFontCompilation
} = require('../js/font-compilation');

/** A jQuery stand-in: every call returns itself; `ready` runs at once. */
function jqueryStub() {
    const chain = new Proxy(function () {}, {
        get: (_target, key) =>
            key === 'ready' ? (callback) => callback() : () => chain,
        apply: () => chain
    });
    return chain;
}
global.$ = jqueryStub();

const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default;
const { OpenedFont } = fontManagerModule;
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { WindowSync } = require('../js/window-sync');
require('../js/change-bridge-init');
require('../js/save-button');
require('../js/tab-lifecycle');
require('../js/font-windows/font-window');
require('../js/python-ui-sync');
require('../js/python-post-execution');
const { fontInfoManager } = require('../js/font-info');
const { saveCurrentFontAs } = require('../js/font-files');
const { readFolderSource } = require('../js/folder-source');
const {
    ensureStartupStateReady,
    resetStartupStateReady
} = require('../js/state-restore');
const confirmDialog = require('../js/ui/confirm-dialog');
const { pluginRegistry } = require('../js/filesystem-plugins/registry');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { open_font_file } = require('../wasm-dist/babelfont_fontc_web');

const PATH = '/Routes.babelfont';
const ASSET = 'asset-a';
const COPY = 'asset-b';

const box = (left, right) => ({
    nodes: [
        [left, 0],
        [right, 0],
        [right, 100],
        [left, 100]
    ].map(([x, y]) => ({ x, y, nodetype: 'Line' })),
    closed: true
});
const glyph = (name, codepoint, shapes) => ({
    name,
    id: `id-${name}`,
    category: 'Base',
    codepoints: [codepoint],
    exported: true,
    layers: [
        {
            id: 'M1',
            width: 300,
            master: { type: 'DefaultForMaster', master: 'M1' },
            shapes,
            anchors: [],
            guides: []
        }
    ]
});
const fontJson = () => ({
    upm: 1000,
    version: [1, 0],
    date: '2026-01-01T00:00:00Z',
    note: '',
    names: { family_name: { dflt: 'Routes' } },
    axes: [],
    instances: [
        { id: 'i1', name: { dflt: 'Bold' }, location: {}, custom_names: {} }
    ],
    masters: [
        {
            id: 'M1',
            name: { dflt: 'Regular' },
            location: {},
            guides: [],
            metrics: { XHeight: 500 },
            kerning: { 'a:b': -10 }
        }
    ],
    glyphs: [
        glyph('a', 97, [box(50, 250)]),
        glyph('b', 98, [box(20, 200)]),
        glyph('c', 99, [box(10, 100)])
    ],
    features: {
        classes: {},
        prefixes: {},
        features: [['liga', { code: 'sub a by b;', automatic: false }]]
    }
});

const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition) {
    for (let i = 0; i < 200 && !condition(); i++) await settle(10);
    if (!condition()) throw new Error(`Waited in vain: ${condition}`);
}

/** Bytes of this realm: Node’s TextEncoder makes arrays of another. */
const bytesOf = (text) => new Uint8Array(new TextEncoder().encode(text));

/** Storage in memory. `gate` holds the next write until it is released. */
function storage(id = 'memory', files = new Map()) {
    const store = { files, gate: null, failure: null, writes: 0 };
    const adapter = {
        async writeFile(path, content) {
            store.writes += 1;
            if (store.failure) throw store.failure;
            if (store.gate) await store.gate.promise;
            files.set(
                path,
                typeof content === 'string' ? bytesOf(content) : content
            );
        },
        async readFile(path) {
            if (!files.has(path)) throw new Error(`No such file: ${path}`);
            return files.get(path);
        },
        async deleteItem(path) {
            files.delete(path);
        },
        fileExists: async (path) => files.has(path),
        async scanDirectory(directory) {
            const prefix = `${directory.replace(/\/+$/, '')}/`;
            const items = {};
            for (const file of files.keys()) {
                if (!file.startsWith(prefix)) continue;
                const [first, ...rest] = file.slice(prefix.length).split('/');
                items[prefix + first] = {
                    path: prefix + first,
                    is_dir: rest.length > 0,
                    mtime: ''
                };
            }
            return items;
        }
    };
    store.plugin = {
        getId: () => id,
        getName: () => id,
        getIcon: () => '',
        getAdapter: () => adapter,
        afterSave: jest.fn(async () => {})
    };
    store.hold = () => {
        store.gate = {};
        store.gate.promise = new Promise((resolve) => {
            store.gate.release = () => {
                store.gate = null;
                resolve();
            };
        });
        return store.gate;
    };
    store.json = (path = PATH) =>
        JSON.parse(new TextDecoder().decode(files.get(path)));
    return store;
}

const MAIN = {
    isMainWindow: () => true,
    isLinkedWindow: () => false,
    getRoleLabel: () => 'Main',
    getTitleSuffix: () => '(Main)',
    instanceId: 'main',
    sessionId: 'session'
};
const LINKED = {
    ...MAIN,
    isMainWindow: () => false,
    isLinkedWindow: () => true,
    getRoleLabel: () => 'Linked',
    instanceId: 'linked'
};

// The close prompt is off in development, where these tests otherwise run.
beforeAll(() => {
    const { isDevelopment } = window;
    window.isDevelopment = () => false;
    window.tabLifecycleManager.setupBeforeUnloadWarning();
    window.isDevelopment = isDevelopment;
});

let store;
let canvas;
const saved = {};
const KEPT_KEYS = [
    'fontManager',
    'glyphCanvas',
    'windowRole',
    'cloudPlugin',
    'saveFontAs',
    'counterpunchWindows',
    'close',
    'alert',
    'fetch'
];
const model = () => window.currentFontModel;
const engine = () => window.patchSyncEngine;
const drawing = (name) => model().findGlyph(name).drawings[0];
const storedGlyph = (json, name) => json.glyphs.find((g) => g.name === name);

async function open(plugin = store.plugin, path = PATH) {
    await fontManager.loadFont(JSON.stringify(fontJson()), path, plugin);
    await settle(10);
    return fontManager.currentFont;
}

beforeEach(async () => {
    for (const key of KEPT_KEYS) saved[key] = window[key];
    for (const level of ['log', 'warn', 'info', 'debug'])
        jest.spyOn(console, level).mockImplementation(() => {});
    jest.spyOn(fontManager, 'compileEditingFont').mockResolvedValue(undefined);
    jest.spyOn(fontManager, 'awaitWorkerCacheUpdate').mockResolvedValue(
        undefined
    );
    for (const compilation of [fontCompilation, fullFontCompilation]) {
        jest.spyOn(compilation, 'sendMessage').mockResolvedValue({});
        jest.spyOn(compilation, 'seedWorkerDocumentSet').mockResolvedValue();
        jest.spyOn(
            compilation,
            'awaitWorkerDocumentReadyForCompile'
        ).mockResolvedValue(undefined);
    }
    window.fontManager = fontManager;
    window.windowRole = MAIN;
    window.close = jest.fn();
    window.alert = jest.fn();
    window.counterpunchWindows = { documentKey: 'doc', instance: 'me' };
    fontManager.dirtyIndicator = document.createElement('span');
    document.body.innerHTML = '<div id="test-container"></div>';
    canvas = new GlyphCanvas('test-container');
    window.glyphCanvas = canvas;
    store = storage();
    await open();
});

afterEach(async () => {
    canvas.outlineEditor.keyboardPreviewEditFunnel.reset();
    canvas.editorTabs.cancelPendingSync();
    clearTimeout(canvas.textRunEditor.saveTextBufferToFontTimer);
    canvas.destroy();
    resetStartupStateReady();
    await settle(10);
    jest.restoreAllMocks();
    Object.assign(window, saved);
    document.body.innerHTML = '';
});

const unsaved = () => fontManager.hasUnsyncedChanges(fontManager.currentFont);

// ── Readers ────────────────────────────────────────────────────

/** Does the browser ask before this window is closed? */
function asksBeforeLeaving() {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
}

/** Does this window refuse to hand its font to another (font-window.ts)? */
async function refusesHandover() {
    const channel = new BroadcastChannel('counterpunch-handover');
    try {
        return await new Promise((resolve) => {
            channel.addEventListener('message', ({ data }) => {
                if (data.type === 'reply' && data.to === 'other')
                    resolve(!data.ok);
            });
            channel.postMessage({
                type: 'request',
                key: 'doc',
                instance: 'other'
            });
        });
    } finally {
        channel.close();
    }
}

/** What every reader of the unsaved state says. */
async function readers() {
    const font = fontManager.currentFont;
    await fontManager.updateDirtyIndicator();
    const { dirtyIndicator } = fontManager;
    return {
        state: font.documentState.isUnsaved,
        unsynced: fontManager.hasUnsyncedChanges(font),
        saveButton: window.saveButton.canSave(),
        dot: dirtyIndicator.classList.contains('visible'),
        title: document.title.startsWith('● '),
        closePrompt: asksBeforeLeaving(),
        handover: await refusesHandover()
    };
}
const all = (value) => ({
    state: value,
    unsynced: value,
    saveButton: value,
    dot: value,
    title: value,
    closePrompt: value,
    handover: value
});
const UNSAVED = all(true);
const CLEAN = all(false);
/** A cloud font has no file to differ from: it counts what isn’t sent. */
const UNSENT = { ...UNSAVED, state: false };

const NOTHING = { glyphs: [], fontLevel: false };
const EVERYTHING = { glyphs: null, fontLevel: true };
const FONT_LEVEL = { glyphs: [], fontLevel: true };
const glyphs = (...names) => ({ glyphs: names, fontLevel: false });
const topology = (...names) => ({ glyphs: names, fontLevel: true });
/** What the save tracker names, without “nothing named: everything”. */
const tracked = () =>
    fontManager.currentFont.documentState.changes.summary(false);
const version = () => fontManager.currentFont.documentState.changeVersion;

// ── Edits, each through the code its UI runs ───────────────────

function editOnCanvas(name) {
    const { outlineEditor } = canvas;
    canvas.getCurrentGlyphName = () => name;
    outlineEditor.currentGlyphName = name;
    outlineEditor.active = true;
    outlineEditor.selectedDrawingId = 'M1';
    outlineEditor.refreshSelectedDrawingFromModel();
    return outlineEditor;
}

async function python(script) {
    const context = window.beforePythonExecution('script');
    script();
    await window.afterPythonExecution({ succeeded: true }, context);
}

/** A peer engine with the same documents, and what it sent. */
function peerOf(source = engine(), id = 'peer') {
    const peer = new PatchSyncEngine(id);
    peer.setFontJson(fontJson());
    peer.applyDocumentSetState(source.encodeDocumentSet());
    const sent = [];
    peer.onLocalUpdate((update, message, entries, documentId) =>
        sent.push({ update, message, entries, documentId })
    );
    return { peer, sent };
}

/** Give `target` what a peer’s edit sent. */
function receive(edit, options, target = engine()) {
    const { peer, sent } = peerOf(target);
    // The peer is another window: its edit is not in this one’s outbox.
    const { cloudPlugin } = window;
    window.cloudPlugin = undefined;
    edit(peer);
    window.cloudPlugin = cloudPlugin;
    expect(sent.length).toBeGreaterThan(0);
    for (const { update, message, documentId } of sent) {
        target.applyRemoteUpdate(
            update,
            undefined,
            [message],
            documentId,
            options
        );
    }
    peer.destroy();
}
const setWidth = (peer, name, value) =>
    peer.recordChange(['glyphs', name, 'layers', 'M1'], 'width', 300, value);

/**
 * `edit(n)` makes the n-th edit; `value(json)` reads what it changed from a
 * saved file. `tracks` is what the save tracker names after one edit.
 * `versions` is how far one edit moves `changeVersion`.
 */
const ROUTES = [
    {
        name: 'canvas outline edit (arrow key)',
        edit: async () => {
            const outlineEditor = editOnCanvas('a');
            outlineEditor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
            await outlineEditor.onKeyDown({
                key: 'ArrowRight',
                preventDefault() {},
                stopPropagation() {}
            });
            await outlineEditor.flushPendingKeyboardPreviewCommit();
        },
        value: (json) => storedGlyph(json, 'a').layers[0].shapes[0],
        tracks: glyphs('a'),
        // The canvas marks the font and the engine’s commit does again.
        versions: 2
    },
    {
        name: 'sidebar value (left sidebearing)',
        edit: async (n) => {
            editOnCanvas('a');
            await canvas.commitPropertyPanelValue('left', String(60 + n));
        },
        value: (json) => storedGlyph(json, 'a').layers[0].width,
        tracks: glyphs('a'),
        versions: 2
    },
    {
        name: 'kerning on the canvas',
        edit: (n) =>
            canvas.commitTextModeKerningValueDirectly(-20 - n, {
                station: model().stations[0],
                selectedFirstKey: 'a',
                selectedSecondKey: 'b',
                isRTL: false
            }),
        value: (json) => json.masters[0].kerning,
        tracks: FONT_LEVEL
    },
    {
        name: 'features editor',
        edit: (n) => {
            fontInfoManager.featuresEditor = {
                getValue: () => `sub b by a; # ${n}`
            };
            fontInfoManager._featureCodeEdit = {
                kind: 'clean',
                item: { type: 'feature', key: 0 },
                featureTag: 'liga'
            };
            fontInfoManager.onFeatureCodeChanged();
            fontInfoManager.flushPendingFeatureCodeCommit();
        },
        value: (json) => json.features.features[0][1].code,
        tracks: FONT_LEVEL
    },
    {
        name: 'font info name',
        edit: (n) =>
            fontInfoManager.commitNameFieldValue('designer', {
                dflt: `Me ${n}`
            }),
        value: (json) => json.names.designer,
        tracks: FONT_LEVEL
    },
    {
        name: 'glyph added',
        edit: (n) => model().addGlyph(`new${n}`, 'Base'),
        value: (json) => json.glyphs.map(({ name }) => name),
        tracks: topology('new1')
    },
    {
        name: 'glyph renamed',
        edit: (n) =>
            model().renameGlyphs(
                new Map([n === 1 ? ['a', 'a.x1'] : ['a.x1', 'a.x2']])
            ),
        value: (json) => json.glyphs.map(({ name }) => name),
        tracks: topology('a', 'a.x1')
    },
    {
        name: 'glyph deleted',
        edit: (n) => model().removeGlyph(n === 1 ? 'b' : 'c'),
        value: (json) => json.glyphs.map(({ name }) => name),
        tracks: topology('b')
    },
    {
        name: 'station metric in Font info',
        edit: (n) =>
            fontInfoManager.commitStationMetricValue(0, 'XHeight', 500 + n),
        value: (json) => json.masters[0].metrics,
        tracks: FONT_LEVEL
    },
    {
        name: 'station name in Font info',
        edit: (n) =>
            fontInfoManager.commitRecordNameFieldValue('station', 0, {
                dflt: `Station ${n}`
            }),
        value: (json) => json.masters[0].name,
        tracks: FONT_LEVEL
    },
    {
        name: 'instance added in Font info',
        edit: () => fontInfoManager.addInstanceRecord(),
        value: (json) => json.instances.length,
        tracks: FONT_LEVEL
    },
    {
        name: 'instance name in Font info',
        edit: (n) =>
            fontInfoManager.commitRecordNameFieldValue('instance', 0, {
                dflt: `Bold ${n}`
            }),
        value: (json) => json.instances[0].name,
        tracks: FONT_LEVEL
    },
    {
        name: 'undo',
        prepare: () => {
            drawing('a').width = 410;
            drawing('a').width = 420;
        },
        edit: () => engine().undo(),
        value: (json) => storedGlyph(json, 'a').layers[0].width,
        tracks: glyphs('a')
    },
    {
        name: 'redo',
        prepare: () => {
            drawing('a').width = 410;
            drawing('a').width = 420;
            engine().undo();
            engine().undo();
        },
        edit: () => engine().redo(),
        value: (json) => storedGlyph(json, 'a').layers[0].width,
        tracks: glyphs('a')
    },
    {
        name: 'Python with a bridge',
        edit: (n) => python(() => (drawing('a').width = 440 + n)),
        value: (json) => storedGlyph(json, 'a').layers[0].width,
        tracks: glyphs('a')
    },
    {
        name: 'plugin setting',
        edit: (n) => model().setPluginSetting('plugin', 'amount', n),
        value: (json) => json.format_specific,
        tracks: FONT_LEVEL
    },
    {
        name: 'packet of the compile worker (add station, interpolate)',
        edit: (n) => {
            const { peer, sent } = peerOf();
            setWidth(peer, 'a', 450 + n);
            engine().applyLocalGeneratedYjsUpdate(
                sent[0].update,
                [
                    {
                        op: 'set',
                        path: ['glyphs', 'a', 'layers', 'M1', 'width'],
                        oldValue: drawing('a').width,
                        newValue: 450 + n,
                        compileChangeSource: null,
                        compileEditType: null
                    }
                ],
                'Worker edit',
                null,
                sent.map(({ documentId, update }) => ({ documentId, update }))
            );
            peer.destroy();
        },
        value: (json) => storedGlyph(json, 'a').layers[0].width,
        tracks: glyphs('a')
    },
    {
        name: 'a linked window’s edit, in the main window',
        edit: (n) =>
            receive((peer) => setWidth(peer, 'b', 500 + n), {
                fromLinkedWindow: true
            }),
        value: (json) => storedGlyph(json, 'b').layers[0].width,
        tracks: glyphs('b')
    },
    {
        name: 'a tab made by the user',
        prepare: () => {
            canvas.editorTabs.loadFromFont(undefined, {
                fallbackText: 'abc',
                applyToCanvas: false
            });
            canvas.editorTabs.flushToFont({ force: true });
        },
        edit: (n) => canvas.editorTabs.createTab(`tab ${n}`),
        value: (json) =>
            json.format_specific['com.counterpunch.tabs'].tabs.length,
        tracks: FONT_LEVEL
    }
];

describe.each(ROUTES)(
    'a local font: $name',
    ({ prepare, edit, value, tracks, versions = 1 }) => {
        beforeEach(async () => {
            if (!prepare) return;
            await prepare();
            const font = fontManager.currentFont;
            await font.save();
        });

        test('reads as unsaved, moves the version and is named for the save', async () => {
            expect(await readers()).toEqual(CLEAN);
            const before = version();
            await edit(1);
            expect(tracked()).toEqual(tracks);
            expect(version() - before).toBe(versions);
            expect(await readers()).toEqual(UNSAVED);
        });

        test('is clean after a save, and in the file', async () => {
            await fontManager.currentFont.save();
            await edit(1);
            const before = store.files.has(PATH) ? value(store.json()) : null;
            expect(await window.saveButton.handleSave()).toBe('saved');
            expect(value(store.json())).not.toEqual(before);
            expect(await readers()).toEqual(CLEAN);
            expect(tracked()).toEqual(NOTHING);
        });

        test('made while a save runs, it is unsaved and in the next save', async () => {
            await edit(1);
            const held = store.hold();
            const { writes } = store;
            const saving = window.saveButton.handleSave();
            await until(() => store.writes > writes);
            await edit(2);
            const during = tracked();
            held.release();
            expect(await saving).toBe('saved');
            const first = value(store.json());
            expect(during).not.toEqual(NOTHING);
            expect(tracked()).toEqual(during);
            expect(await readers()).toEqual(UNSAVED);

            expect(await window.saveButton.handleSave()).toBe('saved');
            expect(value(store.json())).not.toEqual(first);
            expect(await readers()).toEqual(CLEAN);
        });
    }
);

// A UFO’s save writes these files alone. A second mark of an edit that the
// engine has named must not turn it into a save of every file (PM-29).
describe('a local font: the save plan stays partial after', () => {
    const plan = () =>
        fontManager.currentFont.documentState.changes.plan('ufo', true);
    const ofGlyphs = (...names) => ({
        glyphs: names,
        fontLevel: false,
        full: false
    });
    const OF_FONT = { glyphs: [], fontLevel: true, full: false };
    const route = (name) => ROUTES.find((route) => route.name === name).edit;
    const node = (index) => drawing('a').shapes[0].asPath().nodes[index];
    const select = (...nodeIndexes) => {
        const outlineEditor = editOnCanvas('a');
        outlineEditor.selectedPoints = nodeIndexes.map((nodeIndex) => ({
            contourIndex: 0,
            nodeIndex
        }));
        return outlineEditor;
    };

    test.each([
        ['a Font info name', route('font info name'), OF_FONT],
        [
            'a Font info value',
            () => fontInfoManager.commitRootFontFieldValue('note', 'new'),
            OF_FONT
        ],
        ['feature code', route('features editor'), OF_FONT],
        [
            'a feature class',
            () => {
                fontInfoManager.featuresEditor = null;
                fontInfoManager.commitFeatureStructureChange({
                    label: 'Add class',
                    mutate: (features) => {
                        features.classes.C = { code: 'a b', automatic: false };
                    }
                });
            },
            OF_FONT
        ],
        ['kerning', route('kerning on the canvas'), OF_FONT],
        [
            'a kerning group',
            () =>
                canvas.updateTextModeKerningGroupMembership(
                    'first',
                    'a',
                    'G',
                    true
                ),
            OF_FONT
        ],
        [
            'a glyph’s codepoints',
            () => (model().findGlyph('a').codepoints = [97, 170]),
            { ...OF_FONT, glyphs: ['a'] }
        ],
        [
            'a glyph’s export flag',
            () => (model().findGlyph('a').exported = false),
            { ...OF_FONT, glyphs: ['a'] }
        ],
        [
            'an outline moved by key',
            route('canvas outline edit (arrow key)'),
            ofGlyphs('a')
        ],
        [
            'a sidebearing',
            route('sidebar value (left sidebearing)'),
            ofGlyphs('a')
        ],
        [
            'nodes deleted on the canvas',
            () => select(1).deleteSelectedNodes(),
            ofGlyphs('a')
        ],
        [
            'a node made smooth',
            async () => {
                node(1).smooth = true;
                await fontManager.currentFont.save();
                const outlineEditor = select(1);
                outlineEditor.togglePointSmoothSelection(
                    outlineEditor.selectedPoints
                );
            },
            ofGlyphs('a')
        ],
        [
            'a drawing deleted on the canvas',
            async () => {
                const { id } = model().findGlyph('a').addDrawing(400, {
                    type: 'AssociatedWithMaster',
                    master: 'M1'
                });
                await fontManager.currentFont.save();
                expect(
                    await editOnCanvas('a').deleteDrawingById(id, {
                        glyphName: 'a'
                    })
                ).toBe(true);
            },
            // Recorded as the whole glyph, which lib.plist mentions, too.
            { ...OF_FONT, glyphs: ['a'] }
        ],
        [
            'text typed on the canvas',
            async () => {
                await ensureStartupStateReady(canvas);
                const before = version();
                canvas.textRunEditor.insertText('b');
                await until(() => version() > before);
            },
            OF_FONT
        ],
        [
            'a linked window’s edit',
            route('a linked window’s edit, in the main window'),
            ofGlyphs('b')
        ]
    ])('%s', async (_name, edit, expected) => {
        const before = version();
        await edit(1);
        await until(() => version() > before);
        await settle(30);
        expect(fontManager.currentFont.documentState.isUnsaved).toBe(true);
        expect(plan()).toEqual(expected);
    });

    test('an undo that a metrics key passes on: both glyphs', async () => {
        model().findGlyph('a').rightMetricsKey = '=b';
        drawing('b').rsb = 77;
        await fontManager.currentFont.save();
        engine().undo();
        const { glyphs: names, ...rest } = plan();
        expect(names.sort()).toEqual(['a', 'b']);
        expect(rest).toEqual({ fontLevel: false, full: false });
    });
});

describe('a local font: changes that skip markDirty', () => {
    test('what the tabs look like is noted for the next save, and is no edit', async () => {
        canvas.editorTabs.loadFromFont(undefined, {
            fallbackText: 'abc',
            applyToCanvas: false
        });
        expect(canvas.editorTabs.flushToFont({ force: true })).toBe(true);
        expect(version()).toBe(0);
        expect(tracked()).toEqual(FONT_LEVEL);
        expect(await readers()).toEqual(CLEAN);
        // Save has nothing to do; the tabs go along with the next edit.
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(store.writes).toBe(0);
        drawing('a').width = 444;
        await window.saveButton.handleSave();
        expect(
            store.json().format_specific['com.counterpunch.tabs'].tabs
        ).toHaveLength(1);
    });

    test('text typed on the canvas is an edit, through its tab', async () => {
        // The tab holding the text is written 800 ms later (editor-tabs.ts),
        // and every source format stores the tabs, so a save has to write it.
        await ensureStartupStateReady(canvas);
        const before = version();
        canvas.textRunEditor.insertText('b');
        await settle(50);
        expect(version()).toBe(before);
        expect(fontManager.currentFont.documentState.isUnsaved).toBe(false);
        await until(() => version() > before);
        expect(version()).toBe(before + 1);
        expect(tracked()).toEqual(FONT_LEVEL);
        expect(await readers()).toEqual(UNSAVED);
    });

    test('the canvas text noted in the font is no edit', async () => {
        canvas.textRunEditor.textBuffer = 'typed';
        const { APP_SETTINGS } = window;
        window.APP_SETTINGS = { ...APP_SETTINGS, APP_ID: 'app' };
        await canvas.textRunEditor.saveTextBufferToFont();
        window.APP_SETTINGS = APP_SETTINGS;
        const data = fontManager.currentFont.babelfontData;
        expect(data.format_specific['app.display_string']).toBe('typed');
        expect(version()).toBe(0);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    describe('without a bridge (a font is not left open like that)', () => {
        beforeEach(() => {
            engine().destroy();
            window.patchSyncEngine = undefined;
        });
        const edits = [
            ['a script', python],
            ['the model', async (edit) => edit()]
        ];

        test.each(edits)('%s changes a font value', async (_by, run) => {
            await run(() => (model().note = 'changed'));
            expect(version()).toBeGreaterThan(0);
            // Nothing is named, so the save covers everything.
            expect(tracked()).toEqual(EVERYTHING);
            expect(await readers()).toEqual(UNSAVED);
        });

        test.each(edits)('%s changes a width', async (_by, run) => {
            await run(() => (drawing('a').width = 444));
            expect(version()).toBeGreaterThan(0);
            expect(tracked()).toEqual(EVERYTHING);
            expect(await readers()).toEqual(UNSAVED);
            expect(await window.saveButton.handleSave()).toBe('saved');
            expect(storedGlyph(store.json(), 'a').layers[0].width).toBe(444);
            expect(await readers()).toEqual(CLEAN);
        });
    });

    test.each([
        ['undo', 410],
        ['redo', 300]
    ])(
        'a failed %s is taken back, so the font stays saved',
        async (action, width) => {
            const error = jest
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            drawing('a').width = 410;
            if (action === 'redo') engine().undo();
            await window.saveButton.handleSave();
            const before = version();
            const apply = engine()._applyHistoryItem;
            engine()._applyHistoryItem = function (...args) {
                apply.apply(this, args);
                throw new Error('replay broke');
            };
            expect(() => engine()[action]()).toThrow('replay broke');
            delete engine()._applyHistoryItem;
            error.mockRestore();

            expect(drawing('a').width).toBe(width);
            expect(
                storedGlyph(engine().captureYDocFontJson(), 'a').layers[0].width
            ).toBe(width);
            expect(version()).toBe(before);
            // Written and taken back: named, but nothing to save.
            expect(tracked()).toEqual(topology('a'));
            expect(await readers()).toEqual(CLEAN);
        }
    );
});

describe('the font itself changes', () => {
    /** Change the file, and say so as the file watcher does. */
    async function changeOnDisk(change) {
        const json = store.json();
        change(json);
        store.files.set(PATH, bytesOf(JSON.stringify(json)));
        await fontManager.handleExternalSourceChanges([PATH]);
    }

    async function savedOnce() {
        drawing('a').width = 410;
        await window.saveButton.handleSave();
        return version();
    }

    test('an external change of a saved font: reloaded and clean', async () => {
        const before = await savedOnce();
        const dialog = jest.spyOn(confirmDialog, 'showProceedDialog');
        await changeOnDisk((json) => (json.upm = 2000));
        expect(dialog).not.toHaveBeenCalled();
        expect(model().upm).toBe(2000);
        // The reload moves the version, and that version is the saved one.
        expect(version()).toBe(before + 1);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    test('an external change of an edited font: kept, then discarded', async () => {
        const before = await savedOnce();
        const dialog = jest
            .spyOn(confirmDialog, 'showProceedDialog')
            .mockResolvedValue(false);
        drawing('a').width = 420;
        await changeOnDisk((json) => (json.upm = 2000));
        expect(dialog).toHaveBeenCalledTimes(1);
        expect(model().upm).toBe(1000);
        expect(version()).toBe(before + 1);
        expect(tracked()).toEqual(glyphs('a'));
        expect(await readers()).toEqual(UNSAVED);

        dialog.mockResolvedValue(true);
        await changeOnDisk((json) => (json.upm = 2100));
        expect(model().upm).toBe(2100);
        expect(drawing('a').width).toBe(410);
        expect(version()).toBe(before + 2);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    test('an edit made while a reload reads the file stays unsaved', async () => {
        await savedOnce();
        const dialog = jest
            .spyOn(confirmDialog, 'showProceedDialog')
            .mockResolvedValue(false);
        const read = fontManager.loadBabelfontJsonFromSource;
        jest.spyOn(
            fontManager,
            'loadBabelfontJsonFromSource'
        ).mockImplementationOnce(async (...args) => {
            const json = await read.apply(fontManager, args);
            drawing('b').width = 430;
            return json;
        });
        await changeOnDisk((json) => (json.upm = 2000));
        // The reload tries again, and now has to ask.
        await until(() => dialog.mock.calls.length > 0);
        await settle(20);
        expect(model().upm).toBe(1000);
        expect(tracked()).toEqual(glyphs('b'));
        expect(await readers()).toEqual(UNSAVED);
    });

    describe('a glyph file of a UFO changes', () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const root = `/fonts/${name}`;
        const textOf = (file) =>
            new TextDecoder().decode(store.files.get(file));

        beforeEach(async () => {
            const example = path.join(__dirname, '..', 'examples', name);
            const files = new Map();
            const walk = (directory) => {
                for (const entry of fs.readdirSync(directory, {
                    withFileTypes: true
                })) {
                    const file = path.join(directory, entry.name);
                    if (entry.isDirectory()) walk(file);
                    else
                        files.set(
                            `${root}/${path.relative(example, file)}`,
                            new Uint8Array(fs.readFileSync(file))
                        );
                }
            };
            walk(example);
            store = storage('disk', files);
            const { entries, state } = await readFolderSource(
                store.plugin.getAdapter(),
                root,
                'ufo'
            );
            const texts = Object.fromEntries(
                Object.entries(entries).map(([file, bytes]) => [
                    file,
                    new TextDecoder().decode(bytes)
                ])
            );
            await fontManager.loadFont(
                open_font_file(name, JSON.stringify(texts)),
                root,
                store.plugin
            );
            fontManager.currentFont.folderSource = state;
            await settle(10);
        }, 60000);

        async function changeWidthOnDisk(glyphName, width) {
            const file = `${root}/glyphs/${glyphName}_.glif`;
            const text = textOf(file).replace(
                /<advance width="[^"]*"/,
                `<advance width="${width}"`
            );
            expect(text).toContain(`"${width}"`);
            store.files.set(file, bytesOf(text));
            await fontManager.handleExternalSourceChanges([file]);
            expect(drawing(glyphName).width).toBe(width);
        }

        test('of a saved font: clean, at a new version', async () => {
            await changeWidthOnDisk('A', 777);
            expect(version()).toBe(1);
            expect(tracked()).toEqual(NOTHING);
            expect(await readers()).toEqual(CLEAN);
        }, 60000);

        test('while another glyph is edited: that edit stays unsaved', async () => {
            drawing('B').width = 500;
            await changeWidthOnDisk('A', 777);
            expect(version()).toBe(2);
            expect(tracked()).toEqual(glyphs('B'));
            expect(await readers()).toEqual(UNSAVED);
        }, 60000);

        test('and replaces the only edited glyph', async () => {
            const dialog = jest
                .spyOn(confirmDialog, 'showProceedDialog')
                .mockResolvedValue(true);
            drawing('B').width = 500;
            await changeWidthOnDisk('B', 888);
            expect(dialog).toHaveBeenCalledTimes(1);
            expect(tracked()).toEqual(NOTHING);
            expect(await readers()).toEqual(CLEAN);
        }, 60000);

        const widthOnDisk = (glyphName) =>
            Number(
                textOf(`${root}/glyphs/${glyphName}_.glif`).match(
                    /<advance width="([^"]*)"/
                )[1]
            );

        test('and replaces the only edited glyph, with tab looks noted', async () => {
            canvas.editorTabs.loadFromFont(undefined, {
                fallbackText: 'abc',
                applyToCanvas: false
            });
            canvas.editorTabs.flushToFont({ force: true });
            expect(unsaved()).toBe(false);
            jest.spyOn(confirmDialog, 'showProceedDialog').mockResolvedValue(
                true
            );
            drawing('B').width = 500;
            await changeWidthOnDisk('B', 888);
            expect(unsaved()).toBe(false);
        }, 60000);

        test('not at all, but one was edited: a save writes no other', async () => {
            const write = jest.spyOn(store.plugin.getAdapter(), 'writeFile');
            const outlineEditor = editOnCanvas('A');
            outlineEditor.selectedDrawingId = drawing('A').id;
            outlineEditor.refreshSelectedDrawingFromModel();
            await canvas.commitPropertyPanelValue('left', '60');
            expect(unsaved()).toBe(true);
            await fontManager.currentFont.save();
            const written = write.mock.calls.map(([file]) => file);
            expect(written.filter((file) => file.endsWith('.glif'))).toEqual([
                `${root}/glyphs/A_.glif`
            ]);
        }, 60000);

        test('undone, the font stays unsaved when another glyph is taken from disk', async () => {
            const before = drawing('A').width;
            await changeWidthOnDisk('A', 777);
            engine().undo();
            expect(drawing('A').width).toBe(before);
            expect(unsaved()).toBe(true);
            jest.spyOn(confirmDialog, 'showProceedDialog').mockResolvedValue(
                true
            );
            drawing('B').width = 500;
            await changeWidthOnDisk('B', 888);
            expect(drawing('A').width).toBe(before);
            expect(widthOnDisk('A')).toBe(777);
            // The font’s A differs from the file’s A.
            expect(unsaved()).toBe(true);
        }, 60000);

        test('undone, the next save writes the glyph back', async () => {
            const before = drawing('A').width;
            drawing('B').width = 500;
            await changeWidthOnDisk('A', 777);
            engine().undo();
            expect(drawing('A').width).toBe(before);
            await fontManager.currentFont.save();
            expect(widthOnDisk('B')).toBe(500);
            expect({
                unsaved: unsaved(),
                onDisk: widthOnDisk('A')
            }).toEqual({ unsaved: false, onDisk: before });
        }, 60000);

        test('after a failed Save As: the font follows the file', async () => {
            const target = storage('memory');
            target.failure = new Error('disk full');
            await expect(
                saveCurrentFontAs(target.plugin, '/Copy.ufo', { exists: false })
            ).rejects.toThrow('disk full');
            expect(unsaved()).toBe(false);
            const dialog = jest.spyOn(confirmDialog, 'showProceedDialog');
            await changeWidthOnDisk('A', 777);
            expect(dialog).not.toHaveBeenCalled();
            expect(unsaved()).toBe(false);
        }, 60000);

        test('and the user keeps their glyph: unsaved until it is saved', async () => {
            jest.spyOn(confirmDialog, 'showProceedDialog').mockResolvedValue(
                false
            );
            drawing('A').width = 500;
            // As an undone edit does: named, but the font reads as saved.
            fontManager.currentFont.documentState.matchSource();
            fontManager.currentFont.documentState.changes.recordGlyphs(['A']);
            const file = `${root}/glyphs/A_.glif`;
            store.files.set(
                file,
                bytesOf(
                    textOf(file).replace(
                        /<advance width="[^"]*"/,
                        '<advance width="777"'
                    )
                )
            );
            await fontManager.handleExternalSourceChanges([file]);
            expect(drawing('A').width).toBe(500);
            expect(await readers()).toEqual(UNSAVED);
            await fontManager.currentFont.save();
            expect(widthOnDisk('A')).toBe(500);
            expect(await readers()).toEqual(CLEAN);
        }, 60000);
    });

    test('a new font is clean until its first edit, which Save As saves', async () => {
        await savedOnce();
        const loaded = new Promise((resolve) =>
            window.addEventListener(
                'fontLoaded',
                ({ detail }) => resolve(detail),
                { once: true }
            )
        );
        await fontManager.handleNewFont();
        const { path: newPath, babelfontJson } = await loaded;
        await fontManager.loadFont(
            babelfontJson,
            newPath,
            storage('disk').plugin
        );
        expect(version()).toBe(0);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);

        model().addGlyph('q', 'Base');
        expect(version()).toBe(1);
        expect(await readers()).toEqual(UNSAVED);
        window.saveFontAs = jest.fn(async () => 'cancelled');
        expect(await window.saveButton.handleSave()).toBe('cancelled');
        expect(window.saveFontAs).toHaveBeenCalledTimes(1);
        expect(await readers()).toEqual(UNSAVED);
    });
});

describe('saves', () => {
    test('a failed save leaves the font unsaved, with its changes named', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        drawing('a').width = 410;
        store.failure = new Error('disk full');
        expect(await window.saveButton.handleSave()).toBe('failed');
        expect(version()).toBe(1);
        expect(tracked().glyphs).toEqual(['a']);
        expect(await readers()).toEqual(UNSAVED);

        store.failure = null;
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    test.each(['memory', 'disk'])('Save As to %s', async (id) => {
        const target = storage(id);
        target.plugin.getAdapter().getFileHandle = async () => null;
        const saveAs = (to) =>
            saveCurrentFontAs(target.plugin, to, { exists: false });
        drawing('a').width = 410;
        target.plugin.afterSave.mockImplementationOnce(async () => {
            drawing('b').width = 420;
        });
        await saveAs('/First.babelfont');
        expect(version()).toBe(2);
        expect(await readers()).toEqual(UNSAVED);

        await saveAs('/Second.babelfont');
        expect(
            storedGlyph(target.json('/Second.babelfont'), 'b').layers[0].width
        ).toBe(420);
        expect(version()).toBe(2);
        expect(await readers()).toEqual(CLEAN);
        expect(tracked()).toEqual(NOTHING);

        drawing('b').width = 430;
        target.failure = new Error('disk full');
        await expect(saveAs('/Third.babelfont')).rejects.toThrow('disk full');
        expect(fontManager.currentFont.path).toBe('/Second.babelfont');
        expect(await readers()).toEqual(UNSAVED);
    });
});

describe('a linked window', () => {
    let mainFont;
    let mainEngine;
    let mainSync;
    let delivering;

    /** The main window: its own font and engine, fed by this window’s. */
    beforeEach(() => {
        store = storage();
        mainFont = new OpenedFont(
            JSON.stringify(fontJson()),
            PATH,
            store.plugin
        );
        mainEngine = new PatchSyncEngine('main-window');
        mainEngine.setFontJson(mainFont.babelfontData);
        mainEngine.applyDocumentSetState(engine().encodeDocumentSet());
        mainFont.babelfontData = mainEngine.getDocView();
        mainEngine.onDirty((change) =>
            mainFont.markDirty(undefined, { change })
        );
        delivering = true;
        engine().onLocalUpdate((update, message, _entries, documentId) => {
            if (!delivering) return;
            mainEngine.applyRemoteUpdate(
                update,
                undefined,
                [message],
                documentId,
                { fromLinkedWindow: true }
            );
        });
        // Edits arrive by the lines above; this one only reports the pings.
        mainSync = new WindowSync(
            {
                windowId: 'main-window',
                onLocalUpdate() {},
                applyRemoteUpdate() {}
            },
            window.windowSync.channelName
        );
        window.windowRole = LINKED;
        const main = {
            windowRole: MAIN,
            windowSync: mainSync,
            fontManager: { currentFont: mainFont },
            saveButton: {
                handleSave: async () => {
                    await mainFont.save();
                    return 'saved';
                }
            }
        };
        Object.defineProperty(window, 'opener', {
            value: main,
            configurable: true
        });
    });
    afterEach(() => {
        mainSync.destroy();
        mainEngine.destroy();
        Object.defineProperty(window, 'opener', {
            value: null,
            configurable: true
        });
    });

    // The main window shows the state and asks before it closes.
    const LINKED_UNSAVED = {
        ...UNSAVED,
        dot: false,
        title: false,
        closePrompt: false
    };

    test('its edit is unsaved in both windows, its save cleans both', async () => {
        drawing('a').width = 444;
        expect(version()).toBe(1);
        expect(tracked()).toEqual(glyphs('a'));
        expect(await readers()).toEqual(LINKED_UNSAVED);
        expect(mainFont.documentState.isUnsaved).toBe(true);

        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(storedGlyph(store.json(), 'a').layers[0].width).toBe(444);
        expect(mainFont.documentState.isUnsaved).toBe(false);
        expect(version()).toBe(1);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    test('its edit made while the main window saves stays unsaved in both', async () => {
        drawing('a').width = 444;
        const held = store.hold();
        const saving = window.saveButton.handleSave();
        await until(() => store.writes > 0);
        drawing('a').width = 455;
        held.release();
        expect(await saving).toBe('saved');
        expect(storedGlyph(store.json(), 'a').layers[0].width).toBe(444);
        expect(mainFont.documentState.isUnsaved).toBe(true);
        expect(tracked().glyphs).toEqual(['a']);
        expect(await readers()).toEqual(LINKED_UNSAVED);

        expect(await window.saveButton.handleSave()).toBe('saved');
        expect(storedGlyph(store.json(), 'a').layers[0].width).toBe(455);
        expect(mainFont.documentState.isUnsaved).toBe(false);
        expect(await readers()).toEqual(CLEAN);
    });

    test('its edit that hasn’t reached the main window when the save ends stays unsaved', async () => {
        drawing('a').width = 444;
        const held = store.hold();
        const saving = window.saveButton.handleSave();
        await until(() => store.writes > 0);
        delivering = false;
        drawing('b').width = 455;
        held.release();
        expect(await saving).toBe('saved');
        expect(mainFont.documentState.isUnsaved).toBe(false);
        expect(tracked().glyphs).toEqual(['a', 'b']);
        expect(await readers()).toEqual(LINKED_UNSAVED);
    });
});

describe('a cloud font', () => {
    let plugin;
    let rows;
    let writing;

    /** The real plugin and session, over a device outbox in memory. */
    beforeEach(async () => {
        plugin = new CloudPlugin();
        window.cloudPlugin = plugin;
        const session = new CloudLiveSession({
            assetId: ASSET,
            websiteBaseUrl: 'https://editor.example',
            token: 'token',
            roomUrl: 'wss://rooms.example/room/asset-a',
            bridge: {},
            bootstrapMode: 'skip'
        });
        rows = new Map();
        writing = null;
        session._wal = {
            isLoaded: true,
            health: 'ready',
            get pendingCount() {
                return rows.size;
            },
            recordsFor: () => [...rows.values()],
            append: async (record) => {
                await writing;
                rows.set(record.clientTransactionId, record);
            },
            acknowledgeMany: async (_asset, _document, ids) => {
                for (const id of ids) rows.delete(id);
            },
            holdStaged() {},
            releaseStaged() {}
        };
        session._transitionWalLoad({
            kind: 'loading',
            promise: Promise.resolve(),
            attempts: 0,
            retryTimer: null
        });
        session._ensureWalLoaded = async () => {};
        plugin._activeAssetId = ASSET;
        plugin._liveSession = session;
        plugin._cacheAssetRole(ASSET, 'owner');
        await open(plugin, ASSET);
        expect(plugin.canMutateCurrentAsset()).toBe(true);
    });
    afterEach(() => plugin._disconnectCurrent());

    const tooltip = () => fontManager.dirtyIndicator.title;
    const persisted = () => until(() => !engine().hasCloudPersistInFlight);
    /** The room confirmed every row. */
    const acknowledge = () => rows.clear();
    const SYNCED = 'Cloud font — changes sync continuously';
    const FROM_ROOM = { captureInUndo: false, fromCollaborator: true };

    test('an edit is unsaved until the room has it', async () => {
        expect(await readers()).toEqual(CLEAN);
        let written;
        writing = new Promise((resolve) => (written = resolve));
        drawing('a').width = 444;
        expect(version()).toBe(1);
        expect(tracked()).toEqual(glyphs('a'));
        expect(await readers()).toEqual(UNSENT);
        expect(tooltip()).toBe('Syncing changes…');

        written();
        await persisted();
        expect(rows.size).toBe(1);
        expect(await readers()).toEqual(UNSENT);
        expect(tooltip()).toBe('Syncing 1 change…');

        // Made while the first is on its way
        drawing('b').width = 455;
        await persisted();
        rows.delete([...rows.keys()][0]);
        expect(await readers()).toEqual(UNSENT);

        acknowledge();
        expect(version()).toBe(2);
        expect(await readers()).toEqual(CLEAN);
        expect(tooltip()).toBe(SYNCED);
    });

    test('Save with an unsent edit', async () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        drawing('a').width = 444;
        await persisted();
        // Not saved yet, so that nothing discards the font (PM-36).
        expect(await window.saveButton.handleSave()).toBe('failed');
        expect(error).not.toHaveBeenCalled();
        const notices = document.querySelectorAll('.font-window-notice');
        expect(notices[notices.length - 1].textContent).toMatch(
            /^Your latest edits are still being sent to the cloud\./
        );
        await persisted();
        expect(await readers()).toEqual(UNSENT);

        acknowledge();
        expect(await window.saveButton.handleSave()).toBe('saved');
    });

    test('a collaborator’s edit moves the version and is not unsent', async () => {
        receive((peer) => setWidth(peer, 'b', 500), FROM_ROOM);
        expect(drawing('b').width).toBe(500);
        expect(version()).toBe(1);
        expect(tracked()).toEqual(glyphs('b'));
        expect(await readers()).toEqual(CLEAN);
    });

    test('a collaborator’s catalog row changes nothing', async () => {
        const row = {
            op: 'set',
            path: ['glyphCatalog', 'id-z'],
            oldValue: undefined,
            newValue: { name: 'z' },
            compileChangeSource: 'cloud-catalog',
            compileEditType: null
        };
        receive(
            (peer) => peer._queueOrCommitOperations([row], 'Update catalog'),
            FROM_ROOM
        );
        expect(engine().getYValue(['glyphCatalog', 'id-z', 'name'])).toBe('z');
        expect(version()).toBe(0);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    test('a font whose asset was deleted is unsaved without an edit', async () => {
        const get = pluginRegistry.get.bind(pluginRegistry);
        jest.spyOn(pluginRegistry, 'get').mockImplementation((id) =>
            id === 'memory' ? store.plugin : get(id)
        );
        plugin.handleDeletedAsset(ASSET);
        // No version, no glyph says so: the font has no saved version.
        expect(version()).toBe(0);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(UNSAVED);

        const held = store.hold();
        const saving = window.saveButton.handleSave();
        await until(() => store.writes > 0);
        drawing('a').width = 444;
        held.release();
        expect(await saving).toBe('saved');
        expect(await readers()).toEqual(UNSAVED);
        expect(await window.saveButton.handleSave()).toBe('saved');
        expect([...store.files.keys()]).toEqual(['/user/Routes.babelfont']);
        expect(await readers()).toEqual(CLEAN);
    });

    test('a font saved to a file while its asset is deleted is saved', async () => {
        const get = pluginRegistry.get.bind(pluginRegistry);
        jest.spyOn(pluginRegistry, 'get').mockImplementation((id) =>
            id === 'memory' ? store.plugin : get(id)
        );
        const held = store.hold();
        const saving = saveCurrentFontAs(store.plugin, '/Copy.babelfont', {
            exists: false
        });
        await until(() => store.writes > 0);
        plugin.handleDeletedAsset(ASSET);
        expect(fontManager.currentFont.path).toBe('/user/Routes.babelfont');
        held.release();
        await saving;
        expect(fontManager.currentFont.path).toBe('/Copy.babelfont');
        expect(store.json('/Copy.babelfont').glyphs).toHaveLength(3);
        expect(unsaved()).toBe(false);
    });
});

describe('Save As to the cloud', () => {
    let plugin;
    let relayed;
    let duringUpload;

    beforeEach(() => {
        plugin = new CloudPlugin();
        window.cloudPlugin = plugin;
        window.fetch = global.fetch = jest.fn(async () => ({
            ok: true,
            status: 201,
            json: async () => ({
                asset: { id: COPY, name: 'Copy', role: 'owner' }
            }),
            text: async () => ''
        }));
        duringUpload = () => {};
        jest.spyOn(
            CloudAdapter.prototype,
            'seedDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, shards) => {
            duringUpload();
            duringUpload = () => {};
            return {
                coreCheckpointLogId: null,
                attestations: shards.map((shard, index) => ({
                    shardId: shard.documentId,
                    checkpointLogId: index + 1,
                    byteLength: shard.bytes.byteLength
                }))
            };
        });
        const answers = {
            _ensureCloudUser: { id: 'u1' },
            _ensureCloudSizePolicy: null,
            getSaveAsBlocker: null,
            canAddGlyphs: { allowed: true },
            _fetchAssetLimits: null,
            _abortPendingAsset: undefined,
            _fetchRoomToken: {
                token: 'token',
                roomUrl: 'https://rooms.example/room-b'
            },
            _finalizePendingAsset: undefined
        };
        for (const [method, answer] of Object.entries(answers))
            jest.spyOn(plugin, method).mockResolvedValue(answer);
        relayed = [];
        jest.spyOn(plugin, '_attachLiveSession').mockImplementation(
            async () => {
                const session = {
                    destroy() {},
                    get pendingSyncCount() {
                        return relayed.length;
                    },
                    relayForwardedUpdate: async (_update, _envelope, id) => {
                        relayed.push(id);
                        return true;
                    }
                };
                plugin._liveSession = session;
                plugin._writeKeptRows(session, COPY);
            }
        );
    });
    afterEach(() => plugin._disconnectCurrent());

    test('leaves an edited font clean', async () => {
        drawing('a').width = 444;
        expect(await readers()).toEqual(UNSAVED);
        expect(await plugin.handleSaveAs('Copy')).toBe(true);
        await settle(20);
        expect(fontManager.currentFont.path).toBe(COPY);
        expect(relayed).toEqual([]);
        expect(tracked()).toEqual(NOTHING);
        expect(await readers()).toEqual(CLEAN);
    });

    test('an edit made during the upload is unsent, not lost', async () => {
        drawing('a').width = 444;
        duringUpload = () => (drawing('b').width = 455);
        expect(await plugin.handleSaveAs('Copy')).toBe(true);
        await until(() => relayed.length > 0);
        expect(relayed).toEqual(['glyph:id-b']);
        expect(await readers()).toEqual(UNSENT);
        relayed.length = 0;
        expect(await readers()).toEqual(CLEAN);
    });

    test('that fails leaves the font unsaved where it was', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        plugin._finalizePendingAsset.mockRejectedValue(new Error('offline'));
        drawing('a').width = 444;
        await expect(plugin.handleSaveAs('Copy')).rejects.toThrow('offline');
        expect(fontManager.currentFont.path).toBe(PATH);
        expect(tracked().glyphs).toEqual(['a']);
        expect(await readers()).toEqual(UNSAVED);
    });
});
