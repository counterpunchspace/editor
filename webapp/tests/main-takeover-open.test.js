/**
 * A former linked window opens a font that lives in a file: the one its
 * windows had, not the older one in the file. Opening, engine and history are
 * the real ones; the storage and the compile worker are stand-ins.
 */
global.structuredClone ??= function clone(value) {
    if (value === null || typeof value !== 'object') return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value);
    if (Array.isArray(value)) return value.map(clone);
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, clone(item)])
    );
};
require('fake-indexeddb/auto');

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

const {
    fontCompilation,
    fullFontCompilation
} = require('../js/font-compilation');
const fontManager = require('../js/font-manager').default;
const { namespaceHistoryItems } = require('../js/collaboration-message');
const { OPFSAdapter } = require('../js/file-system-adapter');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
require('../js/change-bridge-init');
require('../js/save-button');
require('../js/font-files');
const { fontHandoverDetail, readFontHandover } = require('../js/font-handover');
const { buildLocalSparseBootstrap } = require('../js/local-sparse-hydrator');
const { loadFontHandover, storeFontHandover } = require('../js/main-takeover');

const PATH = '/Takeover.babelfont';
const FILE = 'memory://Takeover.babelfont';

const glyph = (name, codepoint) => ({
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
            shapes: [],
            anchors: [],
            guides: []
        }
    ]
});
const fontJson = (glyphs = [glyph('a', 97), glyph('b', 98)]) => ({
    upm: 1000,
    version: [1, 0],
    date: '2026-01-01T00:00:00Z',
    note: '',
    names: { family_name: { dflt: 'Takeover' } },
    axes: [],
    instances: [],
    masters: [
        {
            id: 'M1',
            name: { dflt: 'Regular' },
            location: {},
            guides: [],
            metrics: {},
            kerning: {}
        }
    ],
    glyphs,
    features: { classes: {}, prefixes: {}, features: [] }
});

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition) {
    for (let i = 0; i < 300 && !condition(); i++) await settle();
    if (!condition()) throw new Error(`Waited in vain: ${condition}`);
}

const widthsOf = (font) =>
    Object.fromEntries(
        font.glyphs.map(({ name, layers }) => [name, layers[0].width])
    );
const widths = () =>
    Object.fromEntries(
        fontManager.currentFont.fontModel.glyphs.map(({ name, drawings }) => [
            name,
            drawings[0].width
        ])
    );
const setWidth = (engine, name, from, to) =>
    engine.recordChange(['glyphs', name, 'layers', 'M1'], 'width', from, to);

/** The linked window: a window of its own on `source`’s documents. */
function linkedEngine(source) {
    const engine = new PatchSyncEngine('linked');
    engine.setFontJson(fontJson());
    engine.applyDocumentSetState(source.encodeDocumentSet());
    engine.importChangeLog(
        namespaceHistoryItems(source.getChangeLog(), source.windowId)
    );
    return engine;
}

/** Reload as the new main, whose URL names the font’s file and the handover. */
async function handOver(engine, file = FILE, baseline = {}) {
    const id = await storeFontHandover(engine, { uri: file, baseline });
    window.history.replaceState(
        null,
        '',
        `/?file=${encodeURIComponent(file)}&handover=${id}`
    );
    return id;
}

let files;
let plugin;
let engines;
const saved = {};
const KEPT_KEYS = ['fontManager', 'windowRole', 'cloudPlugin', 'alert'];

beforeEach(() => {
    for (const key of KEPT_KEYS) saved[key] = window[key];
    for (const level of ['log', 'warn', 'info', 'debug'])
        jest.spyOn(console, level).mockImplementation(() => {});
    jest.spyOn(fontManager, 'compileEditingFont').mockResolvedValue(undefined);
    for (const compilation of [fontCompilation, fullFontCompilation]) {
        jest.spyOn(compilation, 'sendMessage').mockResolvedValue({});
        jest.spyOn(compilation, 'seedWorkerDocumentSet').mockResolvedValue();
        jest.spyOn(compilation, 'initialize').mockResolvedValue(true);
    }
    window.fontManager = fontManager;
    window.alert = jest.fn();
    window.windowRole = {
        isMainWindow: () => true,
        isLinkedWindow: () => false,
        getRoleLabel: () => 'Main',
        getTitleSuffix: () => '(Main)',
        instanceId: 'new-main',
        sessionId: 'session'
    };
    files = new Map([
        [PATH, new Uint8Array(Buffer.from(JSON.stringify(fontJson())))]
    ]);
    plugin = {
        getId: () => 'memory',
        getName: () => 'Memory',
        getIcon: () => '',
        handleOpenPath: async () => false,
        getAdapter: () => ({
            async readFile(path) {
                if (!files.has(path)) throw new Error(`No such file: ${path}`);
                return files.get(path);
            }
        })
    };
    engines = [];
    window.__fontEditorReadyState = 'ready';
});

afterEach(async () => {
    fontManager.currentFontId = null;
    for (const engine of engines) engine.destroy();
    await settle(20);
    window.history.replaceState(null, '', '/');
    jest.restoreAllMocks();
    Object.assign(window, saved);
    document.body.innerHTML = '';
});

const openFile = () =>
    window.openFont(PATH, undefined, { sourcePluginOverride: plugin });
const isOpen = () =>
    fontManager.currentFont && !window.location.search.includes('handover');

/** The windows’ font: main changed `a`, then the linked window `b`. */
async function editedFont() {
    const main = new PatchSyncEngine('main');
    main.initFromJson(fontJson());
    setWidth(main, 'a', 300, 410);
    const linked = linkedEngine(main);
    await settle();
    setWidth(linked, 'b', 300, 520);
    engines.push(main, linked);
    return linked;
}

test('every unsaved change is there, counts as unsaved and can be undone', async () => {
    await handOver(await editedFont());
    await openFile();
    await until(isOpen);

    expect(widths()).toEqual({ a: 410, b: 520 });
    expect(fontManager.currentFont.path).toBe(PATH);
    expect(fontManager.currentFont.sourcePlugin).toBe(plugin);
    expect(fontManager.currentFont.sourceFileHash).toBeTruthy();
    expect(fontManager.currentFont.documentState.isUnsaved).toBe(true);
    expect(await loadFontHandover(FILE)).toBeNull();

    window.patchSyncEngine.undo();
    expect(widths()).toEqual({ a: 410, b: 300 });
    window.patchSyncEngine.undo();
    expect(widths()).toEqual({ a: 300, b: 300 });
    window.patchSyncEngine.redo();
    expect(widths()).toEqual({ a: 410, b: 300 });
});

test('added and deleted glyphs are as the windows had them', async () => {
    const linked = await editedFont();
    linked.recordAdd(['glyphs', 'c'], glyph('c', 99));
    linked.recordRemove(['glyphs', 'a'], glyph('a', 97));
    const expected = widthsOf(linked.getFontJsonSnapshot());
    expect(Object.keys(expected).sort()).toEqual(['b', 'c']);
    await handOver(linked);
    await openFile();
    await until(isOpen);
    expect(widths()).toEqual(expected);
});

test('another font opened in that window is not replaced', async () => {
    const id = await handOver(await editedFont(), 'memory:///Other.babelfont');
    await openFile();
    await until(() => fontManager.currentFont?.path === PATH);
    await settle(30);
    expect(widths()).toEqual({ a: 300, b: 300 });
    expect(id).toBeTruthy();
});

test('a font whose file is gone opens without a file', async () => {
    files.clear();
    await handOver(await editedFont());
    await openFile();
    await until(isOpen);
    expect(widths()).toEqual({ a: 410, b: 520 });
    expect(fontManager.currentFont.sourcePlugin).not.toBe(plugin);
    expect(fontManager.currentFont.documentState.isUnsaved).toBe(true);
    expect(window.alert).not.toHaveBeenCalled();
});

test('a font that was never saved opens at startup, still without a file', async () => {
    await handOver(await editedFont(), 'disk://untitled.babelfont');
    jest.spyOn(OPFSAdapter.prototype, 'createFolder').mockResolvedValue();
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await until(isOpen);
    expect(widths()).toEqual({ a: 410, b: 520 });
    expect(fontManager.currentFont.path).toBe('untitled.babelfont');
    expect(fontManager.currentFont.fileHandle).toBeUndefined();
    expect(fontManager.currentFont.documentState.isUnsaved).toBe(true);
    expect(document.body.textContent).not.toContain('Font not found');
});

test('a large font takes the glyphs the windows hadn’t loaded from its file', async () => {
    const catalogEntry = (name, codepoint) => ({
        name,
        codepoints: [codepoint],
        category: 'Base',
        exported: true,
        component_deps: [],
        metrics_deps: []
    });
    const openSparse = () => {
        const { glyphs, ...core } = fontJson();
        const bootstrap = buildLocalSparseBootstrap({
            filename: 'Takeover.glyphs',
            coreFontJson: JSON.stringify(core),
            glyphOrder: ['a', 'b'],
            glyphCatalog: [catalogEntry('a', 97), catalogEntry('b', 98)]
        });
        bootstrap.isSparse = true;
        return bootstrap;
    };
    // The windows had loaded only “a”, and changed it.
    const before = openSparse();
    const linked = new PatchSyncEngine('linked');
    engines.push(linked);
    linked.initFromJson({
        ...before.coreData,
        glyphs: [{ ...glyph('a', 97), id: before.glyphIdByName.get('a') }]
    });
    linked.seedFontDepsFromIndex(before.fontDeps);
    linked.beginSparseWorkingSet([before.glyphIdByName.get('a')]);
    setWidth(linked, 'a', 300, 410);
    await handOver(linked);

    const handover = await loadFontHandover(FILE);
    window.dispatchEvent(
        new CustomEvent('fontLoaded', {
            detail: {
                path: '/Takeover.glyphs',
                sourcePlugin: plugin,
                ...fontHandoverDetail(handover, readFontHandover(handover), {
                    bootstrap: openSparse(),
                    initialGlyphs: [glyph('b', 98)]
                })
            }
        })
    );
    await until(isOpen);
    expect(widths()).toEqual({ a: 410 });
    expect(fontManager.isLocalSparseFont()).toBe(true);

    // “b” comes from the file, under the id it has in the documents.
    jest.spyOn(
        window.patchSyncEngine,
        'hydrateLocalGlyphsFromSharedWorker'
    ).mockReturnValue(null);
    jest.spyOn(fontCompilation, 'requestGlyphsJsonBatch').mockImplementation(
        async (names) => names.map((name) => glyph(name, name.codePointAt(0)))
    );
    jest.spyOn(fontCompilation, 'replaceWorkerDocuments').mockResolvedValue();
    await fontManager.hydrateAllLocalGlyphs();
    expect(widths()).toEqual({ a: 410, b: 300 });
    expect(
        window.patchSyncEngine.hasResidentGlyphDocument(
            `glyph:${before.glyphIdByName.get('b')}`
        )
    ).toBe(true);
    window.patchSyncEngine.undo();
    expect(widths()).toEqual({ a: 300, b: 300 });
});

describe('the file changed while main was gone', () => {
    const hashOf = (bytes) => require('../js/folder-source').hashBytes(bytes);
    const newer = () =>
        new Uint8Array(
            Buffer.from(JSON.stringify({ ...fontJson(), note: 'Newer' }))
        );
    const DISK_FILE = 'disk://Takeover.babelfont';

    async function openFromDisk(baseline, written) {
        plugin.getId = () => 'disk';
        plugin.afterSave = async () => {};
        const bytes = files.get(PATH);
        const handle = {
            name: 'Takeover.babelfont',
            queryPermission: async () => 'granted',
            getFile: async () => ({
                arrayBuffer: async () =>
                    bytes.buffer.slice(
                        bytes.byteOffset,
                        bytes.byteOffset + bytes.byteLength
                    )
            }),
            createWritable: async () => ({
                write: async (content) => written.push(content),
                close: async () => {}
            })
        };
        await handOver(await editedFont(), DISK_FILE, baseline);
        await window.openFont(PATH, handle, { sourcePluginOverride: plugin });
        await until(isOpen);
    }

    test.each([
        ['main knew the file', () => hashOf(files.get(PATH))],
        ['nobody knows what main read', () => undefined]
    ])('saving asks before it replaces it: %s', async (_name, hash) => {
        const sourceFileHash = hash();
        files.set(PATH, newer());
        const written = [];
        await openFromDisk({ sourceFileHash }, written);
        const saving = fontManager.currentFont.save();
        saving.catch(() => {});
        await until(() =>
            document.body.textContent.includes('changed on disk since')
        );
        expect(written).toEqual([]);
        [...document.querySelectorAll('button')]
            .find(({ textContent }) => textContent === 'Cancel')
            .click();
        await expect(saving).rejects.toThrow('Overwriting declined');
        expect(written).toEqual([]);
    });
});

test('a handover left in the URL is not opened as another font', async () => {
    const id = await handOver(await editedFont(), 'memory://Other.babelfont');
    window.history.replaceState(
        null,
        '',
        `/?file=${encodeURIComponent(FILE)}&handover=${id}`
    );
    await openFile();
    await until(() => fontManager.currentFont?.path === PATH);
    await settle(30);
    expect(widths()).toEqual({ a: 300, b: 300 });
});

test('File → New and Save As forget the handover in the URL', async () => {
    await openFile();
    await until(() => fontManager.currentFont?.path === PATH);
    const { saveCurrentFontAs } = require('../js/font-files');
    plugin.getAdapter = () => ({ writeFile: async () => {} });
    plugin.afterSave = async () => {};
    const inUrl = () => window.location.search.includes('handover');
    window.history.replaceState(null, '', '/?handover=old');
    await saveCurrentFontAs(plugin, '/B.babelfont', { exists: false });
    expect(inUrl()).toBe(false);

    window.history.replaceState(null, '', '/?handover=old');
    await fontManager.handleNewFont();
    expect(inUrl()).toBe(false);
});

test('a handover nobody opened is deleted only after half a year', async () => {
    const { deleteOldFontHandovers } = require('../js/main-takeover');
    const font = await editedFont();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const isThere = async () => !!(await loadFontHandover(FILE));
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now - 170 * day);
    await handOver(font);
    clock.mockReturnValue(now);
    await deleteOldFontHandovers();
    expect(await isThere()).toBe(true);
    clock.mockReturnValue(now + 11 * day);
    await deleteOldFontHandovers();
    expect(await isThere()).toBe(false);
    clock.mockRestore();
});
