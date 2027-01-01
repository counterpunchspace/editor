// Saving folder sources file by file, and following external changes to
// single glyph files, through the font manager and the real WASM serializers.

const fs = require('fs');
const path = require('path');
const fontManager = require('../js/font-manager').default;
const { fontCompilation } = require('../js/font-compilation');
const { PatchSyncEngine: ChangeBridge } = require('../js/patch-sync-engine');
const {
    collectFolderSourceEntries,
    FolderSourceState,
    hashBytes,
    describeOwnFeatures,
    describeUnread,
    readFolderSource
} = require('../js/folder-source');
const {
    canonicalizeImportedFontData
} = require('../js/font-import-canonicalization');
const confirmDialog = require('../js/ui/confirm-dialog');
const {
    open_font_file,
    save_font_source_entries
} = require('../wasm-dist/babelfont_fontc_web');

const EXAMPLES_DIR = path.join(__dirname, '..', 'examples');

// Every WASM call runs the real module in a child process.
jest.setTimeout(60000);

// Opening a font seeds the compile worker, which Jest has none of.
beforeAll(() => {
    jest.spyOn(fontCompilation, 'seedWorkerDocumentSet').mockResolvedValue();
});
afterAll(() => {
    jest.restoreAllMocks();
});

/** A disk plugin over an in-memory file tree that records writes. */
function memoryDisk(files) {
    const writes = [];
    const deletions = [];
    const adapter = {
        async scanDirectory(directory) {
            const prefix = `${directory.replace(/\/+$/, '')}/`;
            const items = {};
            for (const file of files.keys()) {
                if (!file.startsWith(prefix)) continue;
                const [first, ...rest] = file.slice(prefix.length).split('/');
                const itemPath = prefix + first;
                items[itemPath] = {
                    path: itemPath,
                    is_dir: rest.length > 0,
                    mtime: ''
                };
            }
            return items;
        },
        async readFile(file) {
            if (!files.has(file)) throw new Error(`No such file: ${file}`);
            return files.get(file);
        },
        async writeFile(file, content) {
            files.set(
                file,
                typeof content === 'string'
                    ? new TextEncoder().encode(content)
                    : content
            );
            writes.push(file);
        },
        async deleteItem(file) {
            files.delete(file);
            deletions.push(file);
        },
        async fileExists(file) {
            return files.has(file);
        }
    };
    return {
        plugin: {
            getId: () => 'disk',
            getAdapter: () => adapter,
            afterSave: jest.fn(async () => {})
        },
        writes,
        deletions
    };
}

const memoryDiskOf = (files) => ({ files, ...memoryDisk(files) });

function loadExampleTree(name, root) {
    const files = new Map();
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else {
                files.set(
                    `${root}/${path.relative(path.join(EXAMPLES_DIR, name), fullPath)}`,
                    new Uint8Array(fs.readFileSync(fullPath))
                );
            }
        }
    };
    walk(path.join(EXAMPLES_DIR, name));
    return files;
}

/** Open an example folder source the way the file browser does. */
async function openFolderSource(name, format) {
    const root = `/fonts/${name}`;
    return openFolderFiles(name, format, root, loadExampleTree(name, root));
}

async function openFolderFiles(name, format, root, files) {
    const disk = memoryDisk(files);
    const entries = await collectFolderSourceEntries(
        disk.plugin.getAdapter(),
        root,
        format
    );
    const decoded = Object.fromEntries(
        Object.entries(entries).map(([file, bytes]) => [
            file,
            new TextDecoder().decode(bytes)
        ])
    );
    await fontManager.loadFont(
        open_font_file(name, JSON.stringify(decoded)),
        root,
        disk.plugin
    );
    const font = fontManager.currentFont;
    font.folderSource = new FolderSourceState(format, entries);
    return { font, files, root, ...disk };
}

function drawingWidthEntry(glyphName, drawingId) {
    return {
        path: `glyphs.${glyphName}:layers.${drawingId}:width`,
        op: 'set',
        glyphRenames: []
    };
}

function editWidth(font, glyphName, delta) {
    const glyph = font.babelfontData.glyphs.find((g) => g.name === glyphName);
    glyph.layers[0].width += delta;
    font.markDirty(undefined, {
        change: [drawingWidthEntry(glyphName, glyph.layers[0].id)]
    });
    return glyph.layers[0].width;
}

describe('saving folder sources file by file', () => {
    let originalOpenedFonts;
    let originalCurrentFontId;

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
    });

    afterEach(() => {
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
    });

    test('a whole .glyphspackage save rewrites only what differs', async () => {
        const { font, writes, deletions, root } = await openFolderSource(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        font.documentState.changes.requireFullSave();
        await font.save();
        // Glyph files and order.plist come out as Glyphs wrote them, except
        // for the few glyphs whose metrics keys opening recomputes, and
        // fontinfo.plist, whose master value arrays wrap differently.
        expect(writes).toContain(`${root}/fontinfo.plist`);
        expect(writes).not.toContain(`${root}/order.plist`);
        expect(writes.length).toBeLessThan(20); // of 676 files
        expect(deletions).toEqual([]);
        expect(font.documentState.isUnsaved).toBe(false);

        // A second whole save finds nothing left to write.
        writes.length = 0;
        font.documentState.changes.requireFullSave();
        await font.save();
        expect(writes).toEqual([]);
    });

    test('an edited glyph saves to its own .glyph file', async () => {
        const { font, files, writes, root, plugin } = await openFolderSource(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        const width = editWidth(font, 'A', 10);
        await font.save();
        expect(writes).toEqual([`${root}/glyphs/A_.glyph`]);
        // A save publishes once, after every file of it is written, and
        // says what it changed (GitHub writes the commit message from it).
        expect(plugin.afterSave).toHaveBeenCalledTimes(1);
        expect(plugin.afterSave).toHaveBeenCalledWith(
            expect.objectContaining({ glyphs: ['A'], fontLevel: false })
        );
        expect(
            new TextDecoder().decode(files.get(`${root}/glyphs/A_.glyph`))
        ).toContain(`width = ${width};`);

        // Saving again with nothing changed writes nothing.
        writes.length = 0;
        await font.save();
        expect(writes).toEqual([]);
    });

    test('a deleted glyph loses its file', async () => {
        const { font, files, deletions, root } = await openFolderSource(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        font.babelfontData.glyphs = font.babelfontData.glyphs.filter(
            (glyph) => glyph.name !== 'A'
        );
        font.fontModel = require('../js/babelfont-model').Font.fromData(
            font.babelfontData
        );
        font.documentState.noteChange([
            { path: 'glyphs.A:', op: 'remove', glyphRenames: [] }
        ]);
        await font.save();
        expect(deletions).toEqual([`${root}/glyphs/A_.glyph`]);
        expect(files.has(`${root}/glyphs/A_.glyph`)).toBe(false);
    });

    test('an edited UFO glyph saves to its own .glif file, names kept', async () => {
        const { font, writes, deletions, root } = await openFolderSource(
            'YanoneKaffeesatz-Bold.ufo',
            'ufo'
        );
        editWidth(font, 'A', 10);
        await font.save();
        expect(writes).toEqual([`${root}/glyphs/A_.glif`]);

        // A whole save keeps every file: nothing is deleted or renamed.
        font.documentState.changes.requireFullSave();
        await font.save();
        expect(deletions).toEqual([]);
    });

    test('a glyph only a UFO’s extra layer has survives a full save', async () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const root = `/fonts/${name}`;
        const tree = loadExampleTree(name, root);
        const layer = `${root}/glyphs.B_old A_ug 15 16, 16_35`;
        const text = (file) => new TextDecoder().decode(tree.get(file));
        const glif =
            '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<glyph name="only.here" format="2"><advance width="321"/></glyph>\n';
        tree.set(`${layer}/sketch.glif`, new TextEncoder().encode(glif));
        tree.set(
            `${layer}/contents.plist`,
            new TextEncoder().encode(
                text(`${layer}/contents.plist`).replace(
                    '</dict>',
                    '<key>only.here</key><string>sketch.glif</string></dict>'
                )
            )
        );
        const { font, deletions } = await openFolderFiles(
            name,
            'ufo',
            root,
            tree
        );
        font.documentState.changes.requireFullSave();
        font.documentState.noteChange();
        await font.save();
        expect(deletions).toEqual([]);
        expect(text(`${layer}/sketch.glif`)).toBe(glif);
        expect(text(`${layer}/contents.plist`)).toContain('sketch.glif');
    });

    test.each([
        ['YanoneKaffeesatz.glyphspackage', 'glyphspackage', 'glyph'],
        ['YanoneKaffeesatz-Bold.ufo', 'ufo', 'glif']
    ])(
        'CW-36: %s keeps a glyph file its glyph list doesn’t name',
        async (name, format, suffix) => {
            const root = `/fonts/${name}`;
            const tree = loadExampleTree(name, root);
            const orphan = `glyphs/orphan.${suffix}`;
            const content = new TextEncoder().encode('{ damaged');
            tree.set(`${root}/${orphan}`, content);
            const { font, files, plugin, deletions } = await openFolderFiles(
                name,
                format,
                root,
                tree
            );
            const { state } = await readFolderSource(
                plugin.getAdapter(),
                root,
                format
            );
            expect(state.unread).toEqual({ files: [orphan], missing: [] });
            font.folderSource = state;
            font.documentState.changes.requireFullSave();
            font.documentState.noteChange();
            await font.save();

            expect(deletions).not.toContain(`${root}/${orphan}`);
            expect(files.get(`${root}/${orphan}`)).toBe(content);
        }
    );

    test('a new glyph never takes the file of a glyph that wasn’t read', async () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const root = `/fonts/${name}`;
        const tree = loadExampleTree(name, root);
        const orphan = `${root}/glyphs/orphan.glif`;
        const content = new TextEncoder().encode('{ damaged');
        tree.set(orphan, content);
        const { font, files, plugin } = await openFolderFiles(
            name,
            'ufo',
            root,
            tree
        );
        font.folderSource = (
            await readFolderSource(plugin.getAdapter(), root, 'ufo')
        ).state;
        const { glyphs } = font.babelfontData;
        const original = glyphs.find((g) => g.name === 'A');
        const copy = JSON.parse(JSON.stringify(original));
        glyphs.push({ ...copy, name: 'orphan', codepoints: [] });
        font.documentState.changes.requireFullSave();
        font.documentState.noteChange();
        await font.save();

        const text = (file) => new TextDecoder().decode(files.get(file));
        expect(text(orphan)).toBe(new TextDecoder().decode(content));
        const file = `${root}/glyphs/orphan01.glif`;
        expect(text(file)).toContain('<glyph name="orphan"');
        expect(text(`${root}/glyphs/contents.plist`)).toMatch(
            /<key>orphan<\/key>\s*<string>orphan01\.glif<\/string>/
        );
    });

    test('CW-39: a glyph renamed in a room keeps its kerning’s fractions', () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const entries = Object.fromEntries(
            [...loadExampleTree(name, '')].map(([file, bytes]) => [
                file.slice(1),
                new TextDecoder().decode(bytes)
            ])
        );
        entries['kerning.plist'] =
            '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
            '<key>A</key><dict><key>T</key><real>-12.5</real></dict>' +
            '</dict></plist>';
        const opened = canonicalizeImportedFontData(
            JSON.parse(open_font_file(name, JSON.stringify(entries)))
        ).fontData;
        const first = new ChangeBridge('first');
        first.initFromJson(opened);
        const second = new ChangeBridge('second');
        second.setFontJson(JSON.parse(JSON.stringify(opened)));
        second.applyDocumentSetState(first.encodeDocumentSet());

        const savedKerning = (data) => {
            const saved = save_font_source_entries(
                'ufo',
                JSON.stringify(data),
                JSON.stringify({
                    glyphs: null,
                    fontLevel: true,
                    layoutEntries: {}
                })
            );
            const kerning = JSON.parse(saved).files['kerning.plist'];
            return kerning.replace(/\s+/g, '');
        };
        const renamed = JSON.parse(
            JSON.stringify(second.getFontJsonSnapshot())
        );
        const glyph = renamed.glyphs.find((g) => g.name === 'A');
        expect(glyph.format_specific['norad.readName']).toBe('A');
        glyph.name = 'Aa';
        renamed.masters[0].kerning = { 'Aa:T': -12 };
        expect(savedKerning(renamed)).toContain(
            '<key>Aa</key><dict><key>T</key><real>-12.5</real>'
        );

        // A room from an earlier version doesn’t have the names. There, only
        // the fraction is lost.
        for (const g of renamed.glyphs)
            delete g.format_specific?.['norad.readName'];
        expect(savedKerning(renamed)).toContain(
            '<key>Aa</key><dict><key>T</key><integer>-12</integer>'
        );
    });

    test('a package isn’t saved over the file of a glyph that wasn’t read', async () => {
        const name = 'YanoneKaffeesatz.glyphspackage';
        const root = `/fonts/${name}`;
        const tree = loadExampleTree(name, root);
        const orphan = `${root}/glyphs/orphan.glyph`;
        const list = `${root}/order.plist`;
        const originalList = tree.get(list);
        tree.set(orphan, new TextEncoder().encode('{ damaged'));
        const { font, files, writes, deletions, plugin } =
            await openFolderFiles(name, 'glyphspackage', root, tree);
        font.folderSource = (
            await readFolderSource(plugin.getAdapter(), root, 'glyphspackage')
        ).state;
        const { glyphs } = font.babelfontData;
        const original = glyphs.find((g) => g.name === 'A');
        const copy = JSON.parse(JSON.stringify(original));
        glyphs.push({ ...copy, name: 'orphan', codepoints: [] });
        font.documentState.changes.requireFullSave();
        font.documentState.noteChange();
        const text = (file) => new TextDecoder().decode(files.get(file));

        const refusal = await font.save().catch((error) => error);
        expect(text(orphan)).toBe('{ damaged');
        expect(refusal.message).toContain('glyphs/orphan.glyph');
        expect(writes).toEqual([]);
        expect(deletions).toEqual([]);
        expect(font.documentState.isUnsaved).toBe(true);

        // Once the file is out of the way, the same save works.
        files.delete(orphan);
        await font.save();
        expect(text(orphan)).toContain('glyphname = orphan;');
        expect(text(`${root}/order.plist`)).toContain('orphan');
        expect(font.documentState.isUnsaved).toBe(false);

        // A save that stopped before the glyph list has written the file
        // already. Saving again completes it, and later edits are saved.
        files.set(list, originalList);
        font.folderSource = (
            await readFolderSource(plugin.getAdapter(), root, 'glyphspackage')
        ).state;
        expect(font.folderSource.unread.files).toEqual(['glyphs/orphan.glyph']);
        font.documentState.changes.requireFullSave();
        font.documentState.noteChange();
        await font.save();
        expect(text(list)).toContain('orphan');
        const added = glyphs.find((g) => g.name === 'orphan');
        added.layers[0].width = 1234;
        font.documentState.changes.requireFullSave();
        font.documentState.noteChange();
        await font.save();
        expect(text(orphan)).toContain('width = 1234;');
    });

    test('CW-43: included files next to a UFO are read and never written', async () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const root = `/fonts/${name}`;
        const tree = loadExampleTree(name, root);
        const put = (path, text) =>
            tree.set(path, new TextEncoder().encode(text));
        const features = 'include(caps.fea);\ninclude(gone.fea);\n';
        put(`${root}/features.fea`, features);
        put('/fonts/caps.fea', 'include(../fonts/list.fea);\n');
        put('/fonts/list.fea', '@caps = [A B];\n');
        const { files, writes, deletions, plugin } = memoryDiskOf(tree);
        const { entries, state } = await readFolderSource(
            plugin.getAdapter(),
            root,
            'ufo'
        );
        expect(state.unread.includes).toEqual(['gone.fea']);
        const texts = Object.fromEntries(
            Object.entries(entries).map(([file, bytes]) => [
                file,
                new TextDecoder().decode(bytes)
            ])
        );
        await fontManager.loadFont(
            open_font_file(name, JSON.stringify(texts)),
            root,
            plugin
        );
        const font = fontManager.currentFont;
        font.folderSource = state;
        expect(font.babelfontData.features.prefixes.anonymous.code).toBe(
            '@caps = [A B];\ninclude(gone.fea);\n'
        );

        const savedFeatures = async () => {
            font.documentState.changes.requireFullSave();
            font.documentState.noteChange();
            await font.save();
            return new TextDecoder().decode(files.get(`${root}/features.fea`));
        };
        expect(await savedFeatures()).toBe(features);
        font.babelfontData.features.prefixes.anonymous.code = '# edited\n';
        expect((await savedFeatures()).trim()).toBe('# edited');
        const outside = (file) => !file.startsWith(`${root}/`);
        expect([...writes, ...deletions].filter(outside)).toEqual([]);
    });

    test('Save As over another project never keeps its include statement', async () => {
        const { saveCurrentFontAs } = require('../js/font-files');
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const include = 'include(all.fea);\n';
        const encode = (text) => new TextEncoder().encode(text);
        const tree = new Map();
        for (const [folder, code] of [
            ['fonts', '# ours\n'],
            ['others', '# theirs\n']
        ]) {
            for (const [file, bytes] of loadExampleTree(
                name,
                `/${folder}/${name}`
            ))
                tree.set(file, bytes);
            tree.set(`/${folder}/${name}/features.fea`, encode(include));
            tree.set(`/${folder}/all.fea`, encode(code));
        }
        const { files, plugin } = memoryDiskOf(tree);
        const root = `/fonts/${name}`;
        const { entries, state } = await readFolderSource(
            plugin.getAdapter(),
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
            plugin
        );
        const font = fontManager.currentFont;
        font.folderSource = state;
        const features = (folder) =>
            new TextDecoder().decode(
                files.get(`/${folder}/${name}/features.fea`)
            );
        const { fontManager: previousManager } = window;
        window.fontManager = fontManager;
        try {
            const saveAs = (folder) =>
                saveCurrentFontAs(plugin, `/${folder}/${name}`, {
                    exists: true
                });
            // Over itself, it is still where it was read.
            await saveAs('fonts');
            expect(features('fonts')).toBe(include);
            await saveAs('others');
            expect(features('others').trim()).toBe('# ours');
            // Nor do the saves after it, once an edit is undone.
            const prefix = font.babelfontData.features.prefixes.anonymous;
            const read = prefix.code;
            for (const code of ['# edited\n', read]) {
                prefix.code = code;
                font.documentState.changes.requireFullSave();
                font.documentState.noteChange();
                await font.save();
                expect(features('others').trim()).toBe(code.trim());
            }
            expect(features('fonts')).toBe(include);
        } finally {
            window.fontManager = previousManager;
        }
    });

    test('the notice names the UFOs that keep features of their own', () => {
        expect(describeOwnFeatures(['Bold.ufo'])).toBe(
            'One UFO had other features than the ones you edited and keeps them: Bold.ufo.'
        );
        expect(describeOwnFeatures([...'abcdefg'])).toBe(
            '7 UFOs had other features than the ones you edited and keep them: a, b, c, d, e and 2 more.'
        );
    });

    test('CW-36: the notice names what a font opens without', () => {
        expect(describeUnread({ files: [], missing: [] })).toBeNull();
        expect(
            describeUnread({
                files: ['glyphs.lost/contents.plist', 'glyphs/a.glif'],
                missing: []
            })
        ).toBe(
            'The font’s glyph list doesn’t name the glyph in this file, so it isn’t shown: glyphs/a.glif. Saving leaves the file unchanged.'
        );
        expect(
            describeUnread({ files: [], missing: ['a', 'b', 'c', 'd', 'e'] })
        ).toBe(
            '5 glyphs in the font’s glyph list have no file and aren’t shown: a, b, c and 2 more.'
        );
    });

    test('CW-33: a UFO 2 that becomes a UFO 3 gets its files in an order that opens', async () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const root = `/fonts/${name}`;
        const files = loadExampleTree(name, root);
        const metainfo = `${root}/metainfo.plist`;
        const text = new TextDecoder().decode(files.get(metainfo));
        expect(text).toContain('<integer>3</integer>');
        const older = text.replace('<integer>3<', '<integer>1<');
        files.set(metainfo, new TextEncoder().encode(older));
        files.delete(`${root}/layercontents.plist`);
        // Written with its new text, so with the others
        files.set(
            `${root}/groups.plist`,
            new TextEncoder().encode(
                '<plist version="1.0"><dict><key>@MMK_L_A</key><array><string>A</string></array></dict></plist>'
            )
        );
        const { font, writes } = await openFolderFiles(
            name,
            'ufo',
            root,
            files
        );
        font.documentState.changes.requireFullSave();
        await font.save();
        expect(writes.length).toBeGreaterThan(3);
        expect(writes.slice(0, 2)).toEqual([
            `${root}/layercontents.plist`,
            `${root}/groups.plist`
        ]);
        expect(writes.at(-1)).toBe(metainfo);
    });

    test('an edited UFO glyph keeps its note, point names and binary lib', async () => {
        const name = 'YanoneKaffeesatz-Bold.ufo';
        const root = `/fonts/${name}`;
        const tree = loadExampleTree(name, root);
        const file = `${root}/glyphs/A_.glif`;
        const kept = ['Check the apex', 'name="hr00"', '<data>', 'AAEC/w=='];
        tree.set(
            file,
            new TextEncoder().encode(
                new TextDecoder()
                    .decode(tree.get(file))
                    .replace('<point ', '<point name="hr00" ')
                    .replace(/<lib>[^]*<\/lib>/, '')
                    .replace(
                        '</glyph>',
                        '<note>Check the apex</note><lib><dict>' +
                            '<key>com.example.hints</key>' +
                            '<data>AAEC/w==</data></dict></lib></glyph>'
                    )
            )
        );
        const { font, writes } = await openFolderFiles(name, 'ufo', root, tree);
        editWidth(font, 'A', 10);
        await font.save();
        expect(writes).toEqual([file]);
        const saved = new TextDecoder().decode(tree.get(file));
        for (const text of kept) expect(saved).toContain(text);
    });
});

describe('folder sources too long for one string', () => {
    const {
        serializeFolderSourceEntries,
        setMaxJsStringLengthForTests
    } = require('../js/font-manager');
    const { Font } = require('../js/babelfont-model');
    let originalOpenedFonts;
    let originalCurrentFontId;

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
    });

    afterEach(() => {
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
        setMaxJsStringLengthForTests(null);
    });

    test.each([
        ['YanoneKaffeesatz-Bold.ufo', 'ufo'],
        ['YanoneKaffeesatz.glyphspackage', 'glyphspackage']
    ])(
        'a whole %s save writes the same files without a whole-font string',
        async (name, format) => {
            const { font } = await openFolderSource(name, format);
            const request = {
                glyphs: null,
                fontLevel: true,
                layoutEntries: font.folderSource.layoutEntries()
            };
            const expected = await serializeFolderSourceEntries(
                format,
                font.fontModel.toJSONString({ compileFacing: false }),
                request
            );

            setMaxJsStringLengthForTests(1000);
            const toJSONString = jest
                .spyOn(Font.prototype, 'toJSONString')
                .mockImplementation(() => {
                    throw new RangeError('Invalid string length');
                });
            let entries;
            try {
                entries = await serializeFolderSourceEntries(
                    format,
                    font['folderSourceJson'](null),
                    request
                );
            } finally {
                toJSONString.mockRestore();
            }
            expect(entries).toEqual(expected);
        }
    );
});

describe('following external changes to folder sources', () => {
    let originalOpenedFonts;
    let originalCurrentFontId;
    let bridge;
    let showProceedDialog;

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
        // The setup file loads the font manager before any jest.mock here.
        showProceedDialog = jest
            .spyOn(confirmDialog, 'showProceedDialog')
            .mockResolvedValue(true);
    });

    afterEach(() => {
        showProceedDialog.mockRestore();
        bridge?.destroy();
        bridge = null;
        window.patchSyncEngine = undefined;
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
    });

    async function openWithBridge(name, format) {
        const opened = await openFolderSource(name, format);
        bridge = new ChangeBridge(`folder-source-${format}`);
        bridge.initFromJson(opened.font.babelfontData);
        window.patchSyncEngine = bridge;
        const committed = [];
        bridge.onLocalUpdate((_update, _message, entries) => {
            committed.push(...(entries || []));
        });
        return { ...opened, committed };
    }

    function changeFileOnDisk(files, file, edit) {
        const text = new TextDecoder().decode(files.get(file));
        const changed = edit(text);
        expect(changed).not.toBe(text);
        files.set(file, new TextEncoder().encode(changed));
    }

    test('a changed .glyph file updates that glyph alone', async () => {
        const { font, files, root, committed } = await openWithBridge(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        const reloadSpy = jest.spyOn(
            fontManager,
            'reloadCurrentFontFromSource'
        );
        const glyphFile = `${root}/glyphs/A_.glyph`;
        changeFileOnDisk(files, glyphFile, (text) =>
            text.replace(/width = (\d+);/, (_m, w) => `width = ${+w + 7};`)
        );

        await fontManager.handleExternalSourceChanges([glyphFile]);

        expect(reloadSpy).not.toHaveBeenCalled();
        expect(committed.length).toBeGreaterThan(0);
        for (const entry of committed) {
            expect(entry.path).toMatch(/^glyphs\.A:/);
        }
        expect(font.documentState.isUnsaved).toBe(false);
        // The font now matches the file: saving writes nothing.
        expect(font.documentState.changes.plan('glyphspackage', false)).toEqual(
            {
                glyphs: [],
                fontLevel: false,
                full: false
            }
        );

        // The same file reported again (e.g. a second observer record) is a no-op.
        committed.length = 0;
        await fontManager.handleExternalSourceChanges([glyphFile]);
        expect(committed).toEqual([]);
        reloadSpy.mockRestore();
    });

    test('a changed .glif file updates that glyph alone', async () => {
        const { font, files, root, committed } = await openWithBridge(
            'YanoneKaffeesatz-Bold.ufo',
            'ufo'
        );
        const reloadSpy = jest.spyOn(
            fontManager,
            'reloadCurrentFontFromSource'
        );
        const glifFile = `${root}/glyphs/A_.glif`;
        changeFileOnDisk(files, glifFile, (text) =>
            text.replace(
                /<advance width="(\d+)"/,
                (_m, w) => `<advance width="${+w + 7}"`
            )
        );

        await fontManager.handleExternalSourceChanges([glifFile]);

        expect(reloadSpy).not.toHaveBeenCalled();
        expect(committed.map((entry) => entry.path)).toEqual([
            expect.stringMatching(/^glyphs\.A:layers\..*:width$/)
        ]);
        const glyph = font.babelfontData.glyphs.find((g) => g.name === 'A');
        expect(font.documentState.isUnsaved).toBe(false);
        expect(glyph.layers[0].width).toBe(
            Number(
                new TextDecoder()
                    .decode(files.get(glifFile))
                    .match(/<advance width="(\d+)"/)[1]
            )
        );
        reloadSpy.mockRestore();
    });

    test("Counterpunch's own saves are not taken for external changes", async () => {
        const { font, root, writes, committed } = await openWithBridge(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        const reloadSpy = jest.spyOn(
            fontManager,
            'reloadCurrentFontFromSource'
        );
        editWidth(font, 'A', 10);
        await font.save();
        expect(writes).toEqual([`${root}/glyphs/A_.glyph`]);

        await fontManager.handleExternalSourceChanges(writes);
        expect(reloadSpy).not.toHaveBeenCalled();
        expect(committed).toEqual([]);
        reloadSpy.mockRestore();
    });

    test('keeping a locally edited glyph over its changed file', async () => {
        const { font, files, root, committed, writes } = await openWithBridge(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        const localWidth = editWidth(font, 'A', 10);
        const glyphFile = `${root}/glyphs/A_.glyph`;
        changeFileOnDisk(files, glyphFile, (text) =>
            text.replace(/width = (\d+);/, (_m, w) => `width = ${+w + 7};`)
        );
        showProceedDialog.mockResolvedValue(false);
        await fontManager.handleExternalSourceChanges([glyphFile]);

        expect(showProceedDialog).toHaveBeenCalledTimes(1);
        expect(committed).toEqual([]);
        await font.save();
        expect(writes).toEqual([glyphFile]);
        expect(new TextDecoder().decode(files.get(glyphFile))).toContain(
            `width = ${localWidth};`
        );
    });

    test('a changed font-level file reloads the whole source', async () => {
        const { files, root } = await openWithBridge(
            'YanoneKaffeesatz.glyphspackage',
            'glyphspackage'
        );
        const reloadSpy = jest
            .spyOn(fontManager, 'reloadCurrentFontFromSource')
            .mockResolvedValue(true);
        changeFileOnDisk(files, `${root}/fontinfo.plist`, (text) =>
            text.replace('unitsPerEm = 1000;', 'unitsPerEm = 2000;')
        );

        await fontManager.handleExternalSourceChanges([
            `${root}/fontinfo.plist`
        ]);

        expect(reloadSpy).toHaveBeenCalledTimes(1);
        reloadSpy.mockRestore();
    });
});

describe('following external changes to single-file sources', () => {
    let originalOpenedFonts;
    let originalCurrentFontId;

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
    });

    afterEach(() => {
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
    });

    test('an unchanged file is not reloaded, a changed one is', async () => {
        const packageRoot = path.join(
            EXAMPLES_DIR,
            'YanoneKaffeesatz.glyphspackage'
        );
        const packageEntries = {};
        for (const file of ['fontinfo.plist', 'order.plist']) {
            packageEntries[file] = fs.readFileSync(
                path.join(packageRoot, file),
                'utf-8'
            );
        }
        for (const file of fs.readdirSync(path.join(packageRoot, 'glyphs'))) {
            packageEntries[`glyphs/${file}`] = fs.readFileSync(
                path.join(packageRoot, 'glyphs', file),
                'utf-8'
            );
        }
        const text = open_font_file(
            'YanoneKaffeesatz.glyphspackage',
            JSON.stringify(packageEntries)
        );
        const file = '/fonts/YanoneKaffeesatz.babelfont';
        const files = new Map([[file, new TextEncoder().encode(text)]]);
        const { plugin } = memoryDisk(files);
        await fontManager.loadFont(text, file, plugin);
        fontManager.currentFont.sourceFileHash = hashBytes(files.get(file));
        const reloadSpy = jest
            .spyOn(fontManager, 'reloadCurrentFontFromSource')
            .mockResolvedValue(true);

        await fontManager.handleExternalSourceChanges([file]);
        expect(reloadSpy).not.toHaveBeenCalled();

        files.set(file, new TextEncoder().encode(`${text}\n`));
        await fontManager.handleExternalSourceChanges([file]);
        expect(reloadSpy).toHaveBeenCalledTimes(1);
        reloadSpy.mockRestore();
    });
});

describe('Glyphs 4 packages', () => {
    let originalOpenedFonts;
    let originalCurrentFontId;

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
    });

    afterEach(() => {
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
    });

    test('a removed feature loses its file', async () => {
        // A Glyphs 4 package: the example package saved as format 4.
        const name = 'YanoneKaffeesatz.glyphspackage';
        const root = `/fonts/${name}`;
        const v3 = Object.fromEntries(
            [...loadExampleTree(name, root)].map(([file, bytes]) => [
                file.slice(root.length + 1),
                new TextDecoder().decode(bytes)
            ])
        );
        const font4 = JSON.parse(open_font_file(name, JSON.stringify(v3)));
        font4.format_specific['com.schriftgestalt.Glyphs.formatVersion'] = 4;
        const v4 = JSON.parse(
            save_font_source_entries(
                'glyphspackage',
                JSON.stringify(font4),
                '{}'
            )
        ).files;
        expect(v4).toHaveProperty(['kerning.plist']);
        const featureFiles = Object.keys(v4).filter((file) =>
            file.startsWith('features/')
        );
        expect(featureFiles.length).toBeGreaterThan(1);

        const { font, writes, deletions } = await openFolderFiles(
            name,
            'glyphspackage',
            root,
            new Map(
                Object.entries(v4).map(([file, text]) => [
                    `${root}/${file}`,
                    new TextEncoder().encode(text)
                ])
            )
        );
        font.babelfontData.features.features.pop();
        font.fontModel = require('../js/babelfont-model').Font.fromData(
            font.babelfontData
        );
        font.documentState.noteChange([
            { path: 'features', op: 'set', glyphRenames: [] }
        ]);
        await font.save();

        expect(deletions).toHaveLength(1);
        expect(deletions[0]).toMatch(/\/features\/[^/]+\.fea$/);
        expect(writes).toContain(`${root}/fontinfo.plist`);
        expect(writes.some((file) => file.includes('/glyphs/'))).toBe(false);
    });
});

describe('designspace projects', () => {
    const { Font } = require('../js/babelfont-model');
    let originalOpenedFonts;
    let originalCurrentFontId;
    let bridge;
    let showProceedDialog;
    let mocks = [];

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
        showProceedDialog = jest
            .spyOn(confirmDialog, 'showProceedDialog')
            .mockResolvedValue(true);
    });

    afterEach(() => {
        showProceedDialog.mockRestore();
        for (const mock of mocks.splice(0)) mock.mockRestore();
        bridge?.destroy();
        bridge = null;
        window.patchSyncEngine = undefined;
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
    });

    const DOCUMENT = 'YanoneKaffeesatz.designspace';
    const ROOT = '/fonts/examples';

    /** The examples folder: the project among other fonts. */
    function examplesFolder() {
        const files = new Map();
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    walk(fullPath);
                } else {
                    files.set(
                        `${ROOT}/${path.relative(EXAMPLES_DIR, fullPath)}`,
                        new Uint8Array(fs.readFileSync(fullPath))
                    );
                }
            }
        };
        walk(EXAMPLES_DIR);
        return files;
    }

    async function openProject() {
        const files = examplesFolder();
        const disk = memoryDisk(files);
        const { entries, state } = await readFolderSource(
            disk.plugin.getAdapter(),
            `${ROOT}/${DOCUMENT}`,
            'designspace'
        );
        expect(
            Object.keys(entries).some((p) => p.includes('glyphspackage'))
        ).toBe(false);
        const decoded = Object.fromEntries(
            Object.entries(entries).map(([file, bytes]) => [
                file,
                new TextDecoder().decode(bytes)
            ])
        );
        await fontManager.loadFont(
            open_font_file(DOCUMENT, JSON.stringify(decoded)),
            `${ROOT}/${DOCUMENT}`,
            disk.plugin
        );
        const font = fontManager.currentFont;
        font.folderSource = state;
        bridge = new ChangeBridge('folder-source-designspace');
        bridge.initFromJson(font.babelfontData);
        window.patchSyncEngine = bridge;
        const committed = [];
        bridge.onLocalUpdate((_update, _message, entries) => {
            committed.push(...(entries || []));
        });
        return { font, files, committed, ...disk };
    }

    test('saves file by file and keeps every layer', async () => {
        const { font, writes, deletions } = await openProject();
        expect(font.babelfontData.masters).toHaveLength(2);
        font.documentState.changes.requireFullSave();
        await font.save();
        // Nothing of the UFOs is lost, history layers included.
        expect(deletions).toEqual([]);
        expect(writes).toContain(`${ROOT}/${DOCUMENT}`);

        writes.length = 0;
        font.documentState.changes.requireFullSave();
        await font.save();
        expect(writes).toEqual([]);

        const bold = font.babelfontData.masters[1].id;
        const glyph = font.babelfontData.glyphs.find((g) => g.name === 'A');
        const drawing = glyph.layers.find(
            (l) =>
                l.master?.type === 'DefaultForMaster' &&
                l.master.master === bold
        );
        drawing.width += 10;
        font.documentState.noteChange([
            {
                path: `glyphs.A:layers.${drawing.id}:width`,
                op: 'set',
                glyphRenames: []
            }
        ]);
        await font.save();
        expect(writes).toEqual([
            `${ROOT}/YanoneKaffeesatz-Bold.ufo/glyphs/A_.glif`
        ]);
    });

    test("a changed .glif in one master's UFO updates that glyph alone", async () => {
        const { font, files, committed } = await openProject();
        const reloadSpy = jest.spyOn(
            fontManager,
            'reloadCurrentFontFromSource'
        );
        const glif = `${ROOT}/YanoneKaffeesatz-Bold.ufo/glyphs/A_.glif`;
        const text = new TextDecoder().decode(files.get(glif));
        const changed = text.replace(
            /<advance width="(\d+)"/,
            (_m, w) => `<advance width="${+w + 7}"`
        );
        expect(changed).not.toBe(text);
        files.set(glif, new TextEncoder().encode(changed));

        await fontManager.handleExternalSourceChanges([glif]);

        expect(reloadSpy).not.toHaveBeenCalled();
        expect(committed.map((entry) => entry.path)).toEqual([
            expect.stringMatching(/^glyphs\.A:layers\..*:width$/)
        ]);
        expect(font.documentState.isUnsaved).toBe(false);
        reloadSpy.mockRestore();
    });

    test('a renamed station keeps its UFO', async () => {
        const { font, files, writes } = await openProject();
        // As a font from elsewhere, saved here with Save As
        const { masters, format_specific } = font.babelfontData;
        delete format_specific['norad.designspace.document'];
        for (const station of masters) {
            delete station.format_specific['norad.designspace.filename'];
            station.name = { dflt: 'Thin' };
        }
        font.folderSource.isOrigin = false;
        font.documentState.changes.requireFullSave();
        await font.save();
        const ufos = () => {
            const text = new TextDecoder().decode(
                files.get(`${ROOT}/${DOCUMENT}`)
            );
            const places = /filename="([^"]+)"[^]*?xvalue="(\d+)"/g;
            const sources = text.slice(0, text.indexOf('</sources>'));
            return [...sources.matchAll(places)].map((m) => [m[2], m[1]]);
        };
        const expected = [
            ['24', 'YanoneKaffeesatz-Thin.ufo'],
            ['112', 'YanoneKaffeesatz-Thin2.ufo']
        ];
        expect(ufos()).toEqual(expected);

        writes.length = 0;
        masters[0].name = { dflt: 'Thin 2' };
        font.documentState.noteChange([
            { path: 'masters.0.name', op: 'set', glyphRenames: [] }
        ]);
        await font.save();
        expect(writes).toContain(`${ROOT}/${DOCUMENT}`);
        expect(writes.filter((file) => file.endsWith('.glif'))).toEqual([]);
        expect(ufos()).toEqual(expected);
    });

    test('“Keep my changes” keeps a glyph that another app added to one UFO', async () => {
        const { font, files } = await openProject();
        const dir = `${ROOT}/YanoneKaffeesatz-Bold.ufo/glyphs`;
        const text = (file) => new TextDecoder().decode(files.get(file));
        const write = (file, content) =>
            files.set(file, new TextEncoder().encode(content));
        const glif = text(`${dir}/A_.glif`).replace('"A"', '"only.here"');
        const list = text(`${dir}/contents.plist`);
        const key = '<key>only.here</key><string>only.here.glif</string>';
        write(`${dir}/only.here.glif`, glif);
        write(
            `${dir}/contents.plist`,
            list.replace('</dict>', `${key}</dict>`)
        );
        font.documentState.noteChange(['A']);
        showProceedDialog.mockResolvedValue(false);
        await fontManager.handleExternalSourceChanges([
            `${dir}/contents.plist`,
            `${dir}/only.here.glif`
        ]);
        expect(showProceedDialog).toHaveBeenCalledTimes(1);
        await font.save();
        expect(text(`${dir}/only.here.glif`)).toBe(glif);
        expect(text(`${dir}/contents.plist`)).toContain('only.here');
    });

    /**
     * The project, with the font's data and its history in the engine as in the
     * app, and whole reloads that read the folder again.
     */
    async function openLiveProject(files = examplesFolder()) {
        const disk = memoryDisk(files);
        const read = async (snapshot = {}) => {
            const { entries, state } = await readFolderSource(
                disk.plugin.getAdapter(),
                `${ROOT}/${DOCUMENT}`,
                'designspace'
            );
            snapshot.folderSource = state;
            const decoded = Object.entries(entries).map(([file, bytes]) => [
                file,
                new TextDecoder().decode(bytes)
            ]);
            return open_font_file(
                DOCUMENT,
                JSON.stringify(Object.fromEntries(decoded))
            );
        };
        const snapshot = {};
        const json = await read(snapshot);
        await fontManager.loadFont(json, `${ROOT}/${DOCUMENT}`, disk.plugin);
        const font = fontManager.currentFont;
        font.folderSource = snapshot.folderSource;
        useEngine(
            font,
            canonicalizeImportedFontData(JSON.parse(json)).fontData
        );
        mocks = [
            jest
                .spyOn(fontManager, 'compileEditingFont')
                .mockResolvedValue(undefined),
            jest
                .spyOn(fontManager, 'awaitWorkerCacheUpdate')
                .mockResolvedValue(undefined),
            jest
                .spyOn(fontManager, 'loadBabelfontJsonFromSource')
                .mockImplementation((_font, into) => read(into))
        ];
        return { font, files, ...disk };
    }

    function useEngine(font, data) {
        bridge?.destroy();
        bridge = new ChangeBridge('folder-source-live');
        bridge.initFromJson(data);
        window.patchSyncEngine = bridge;
        font.babelfontData = bridge.getDocView();
    }

    async function saveWhole(font) {
        font.fontModel = Font.fromData(font.babelfontData);
        font.documentState.noteChange();
        await font.save();
    }

    const BOLD = `${ROOT}/YanoneKaffeesatz-Bold.ufo`;
    const readText = (files, file) => new TextDecoder().decode(files.get(file));

    /** Another app adds a glyph to the Bold UFO alone. Returns its files. */
    function addGlyphToBold(files) {
        const dir = `${BOLD}/glyphs`;
        const [glif, list] = ['only.here.glif', 'contents.plist'].map(
            (file) => `${dir}/${file}`
        );
        const drawing = readText(files, `${dir}/A_.glif`);
        const key = '<key>only.here</key><string>only.here.glif</string>';
        const contents = readText(files, list);
        const write = (file, text) =>
            files.set(file, new TextEncoder().encode(text));
        write(glif, drawing.replace('"A"', '"only.here"'));
        write(list, contents.replace('</dict>', `${key}</dict>`));
        return [glif, list];
    }

    test('CW-79: undoing a reload deletes no glyph that another app added', async () => {
        const { font, files } = await openLiveProject();
        const [glif, list] = addGlyphToBold(files);
        await fontManager.handleExternalSourceChanges([glif, list]);
        const added = readText(files, glif);
        const notes = () =>
            JSON.stringify(font.babelfontData.masters[1].format_specific);
        expect(notes()).toContain('only.here');

        const reload = bridge._changeLog.find(
            (entry) => entry.transactionLabel === 'Reload external source'
        );
        bridge.undoHistoryItem(reload.historyItemId);
        expect(notes()).not.toContain('only.here');
        await saveWhole(font);
        expect(readText(files, glif)).toBe(added);
        expect(readText(files, list)).toContain('only.here');
    });

    /** The width of “A” at each station, by weight, and where else it has any. */
    function widthsOfA(font) {
        const { masters, glyphs } = font.babelfontData;
        const { layers } = glyphs.find((glyph) => glyph.name === 'A');
        const own = layers.filter(
            ({ master }) => master?.type === 'DefaultForMaster'
        );
        return Object.fromEntries(
            own.map(({ master, width }) => {
                const station = masters.find(({ id }) => id === master.master);
                return [station?.location.wght ?? 'no station', width];
            })
        );
    }

    function renameStations(font, names) {
        names.forEach((name, ix) => {
            font.babelfontData.masters[ix].name = { dflt: name };
        });
        font.fontModel = Font.fromData(font.babelfontData);
        font.documentState.noteChange([
            { path: 'masters.0.name', op: 'set', glyphRenames: [] }
        ]);
    }

    /** Another app makes the “A” of a UFO wider by 7. */
    async function widenA(files, glif) {
        const text = readText(files, glif).replace(
            /<advance width="(\d+)"/,
            (_m, width) => `<advance width="${+width + 7}"`
        );
        files.set(glif, new TextEncoder().encode(text));
        await fontManager.handleExternalSourceChanges([glif]);
    }

    test.each([
        ['renamed', ['Thin', 'Heavy']],
        ['swapped', ['Yanone Kaffeesatz Bold', 'Yanone Kaffeesatz ExtraLight']]
    ])(
        'CW-80: a changed .glif reaches its station after the stations were %s',
        async (_how, names) => {
            const { font, files } = await openLiveProject();
            renameStations(font, names);
            await font.save();
            const before = widthsOfA(font);
            const expected = { ...before, 112: before[112] + 7 };
            const glif = `${BOLD}/glyphs/A_.glif`;
            await widenA(files, glif);
            expect(showProceedDialog).not.toHaveBeenCalled();
            expect(widthsOfA(font)).toEqual(expected);
            await saveWhole(font);
            expect(readText(files, glif)).toContain(
                `<advance width="${expected[112]}"`
            );
            expect(widthsOfA(font)).toEqual(expected);

            // Once reloaded, the font calls the stations what the document does.
            const reload = jest.spyOn(
                fontManager,
                'reloadCurrentFontFromSource'
            );
            await widenA(files, glif);
            expect(reload).not.toHaveBeenCalled();
            reload.mockRestore();
            expect(widthsOfA(font)).toEqual({
                ...before,
                112: before[112] + 14
            });
        }
    );

    test('CW-80: unsaved edits are asked about before such a reload', async () => {
        const { font, files } = await openLiveProject();
        renameStations(font, ['Thin', 'Heavy']);
        await font.save();
        editWidth(font, 'B', 10);
        const before = widthsOfA(font);
        showProceedDialog.mockResolvedValue(false);
        await widenA(files, `${BOLD}/glyphs/A_.glif`);
        expect(showProceedDialog).toHaveBeenCalledTimes(1);
        expect(showProceedDialog.mock.calls[0][0]).toBe('Font changed on disk');
        expect(widthsOfA(font)).toEqual(before);
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test('CW-80: a changed .glif reaches the font that was saved as a project', async () => {
        const { font, files } = await openLiveProject();
        const data = JSON.parse(JSON.stringify(font.babelfontData));
        delete data.format_specific['norad.designspace.document'];
        data.masters.forEach((station, ix) => {
            delete station.format_specific['norad.designspace.filename'];
            const was = station.id;
            station.id = `id-${ix}`;
            station.name = { dflt: ['Thin', 'Heavy'][ix] };
            for (const { layers } of data.glyphs)
                for (const { master } of layers)
                    if (master?.master === was) master.master = station.id;
        });
        useEngine(font, data);
        font.folderSource.isOrigin = false;
        await saveWhole(font);
        const before = widthsOfA(font);
        const glif = [...files.keys()].find((file) =>
            file.endsWith('-Heavy.ufo/glyphs/A_.glif')
        );
        await widenA(files, glif);
        expect(widthsOfA(font)).toEqual({ ...before, 112: before[112] + 7 });
    });

    /** Another font's UFO, and its files. */
    function addForeignUfo(files, ufo) {
        const own = ['metainfo.plist', 'glyphs/A_.glif'].map((file) => [
            `${ufo}/${file}`,
            new TextEncoder().encode(`another font’s ${file}`)
        ]);
        for (const [file, bytes] of own) files.set(file, bytes);
        return () => [...files].filter(([file]) => file.startsWith(`${ufo}/`));
    }

    const ufosIn = (files, folder) =>
        [...files.keys()]
            .filter((file) => file.startsWith(`${folder}/`))
            .filter((file) => file.endsWith('.ufo/metainfo.plist'))
            .map((file) => file.slice(folder.length + 1).split('/')[0])
            .sort();

    test('CW-84: a new station never takes the UFO of another font', async () => {
        const { font, files, writes } = await openLiveProject();
        const foreign = addForeignUfo(
            files,
            `${ROOT}/YanoneKaffeesatz-Medium.ufo`
        );
        const before = foreign();
        const ufos = ufosIn(files, ROOT);
        const data = JSON.parse(JSON.stringify(font.babelfontData));
        const station = JSON.parse(JSON.stringify(data.masters[1]));
        const copied = station.id;
        Object.assign(station, { id: 'added', name: { dflt: 'Medium' } });
        station.location.wght = 80;
        delete station.format_specific['norad.designspace.filename'];
        data.masters.push(station);
        for (const { layers } of data.glyphs) {
            const drawing = layers.find(
                ({ master }) =>
                    master?.type === 'DefaultForMaster' &&
                    master.master === copied
            );
            if (!drawing) continue;
            const copy = JSON.parse(JSON.stringify(drawing));
            copy.id = `${drawing.id}-added`;
            copy.master.master = 'added';
            layers.push(copy);
        }
        useEngine(font, data);
        await saveWhole(font);
        expect(foreign()).toEqual(before);
        const expected = [...ufos, 'YanoneKaffeesatz-Medium2.ufo'].sort();
        expect(ufosIn(files, ROOT)).toEqual(expected);

        // From now on that UFO is the station's.
        writes.length = 0;
        await saveWhole(font);
        expect(writes).toEqual([]);
        expect(ufosIn(files, ROOT)).toEqual(expected);
    });

    test.each(['Bold', 'ExtraLight'])(
        'CW-84: Save As leaves another font’s %s UFO alone',
        async (style) => {
            const ufo = `YanoneKaffeesatz-${style}.ufo`;
            const { saveCurrentFontAs } = require('../js/font-files');
            const { font, files, writes, deletions, plugin } =
                await openLiveProject();
            const foreign = addForeignUfo(files, `/others/${ufo}`);
            const before = foreign();
            const { fontManager: previousManager } = window;
            window.fontManager = fontManager;
            try {
                await saveCurrentFontAs(plugin, `/others/${DOCUMENT}`, {
                    exists: false
                });
            } finally {
                window.fontManager = previousManager;
            }
            expect(foreign()).toEqual(before);
            const ufos = ufosIn(files, '/others');
            expect(ufos).toHaveLength(3);
            const own = ufos.filter((name) => name !== ufo);
            const document = readText(files, `/others/${DOCUMENT}`);
            for (const name of own)
                expect(document).toContain(`filename="${name}"`);
            expect(document).not.toContain(`filename="${ufo}"`);

            writes.length = 0;
            editWidth(font, 'A', 10);
            font.fontModel = Font.fromData(font.babelfontData);
            await font.save();
            expect(writes).toHaveLength(1);
            expect(writes[0]).toMatch(/^\/others\/.*\.ufo\/glyphs\/A_\.glif$/);
            expect(foreign()).toEqual(before);
            expect(deletions).toEqual([]);
        }
    );

    test('files beside the project are not part of it', async () => {
        const { files, committed } = await openProject();
        const reloadSpy = jest.spyOn(
            fontManager,
            'reloadCurrentFontFromSource'
        );
        const other = `${ROOT}/YanoneKaffeesatz.glyphspackage/glyphs/A_.glyph`;
        files.set(other, new TextEncoder().encode('{}'));

        await fontManager.handleExternalSourceChanges([other]);

        expect(reloadSpy).not.toHaveBeenCalled();
        expect(committed).toEqual([]);
        reloadSpy.mockRestore();
    });
});

describe('saving in another Glyphs version', () => {
    const {
        glyphsFormatVersionOf,
        serializeFontForSourceSave
    } = require('../js/font-manager');
    const wasm = require('../wasm-dist/babelfont_fontc_web');
    const KEY = 'com.schriftgestalt.Glyphs.saveFormatVersion';

    test('a font knows the Glyphs version it was read in', () => {
        const of = (version) =>
            glyphsFormatVersionOf({
                format_specific: {
                    'com.schriftgestalt.Glyphs.formatVersion': version
                }
            });
        expect(of(4)).toBe(4);
        expect(of(3)).toBe(3);
        // Glyphs 2 is saved as the oldest version Counterpunch writes.
        expect(of(2)).toBe(3);
        expect(glyphsFormatVersionOf({ format_specific: {} })).toBeNull();
    });

    test('the chosen version reaches the Glyphs writer', async () => {
        const json = JSON.stringify({ glyphs: [], format_specific: {} });
        wasm.save_font_as_glyphs.mockClear();
        await serializeFontForSourceSave('/Font.glyphs', json, 3);
        const input = JSON.parse(wasm.save_font_as_glyphs.mock.calls[0][0]);
        expect(input.format_specific[KEY]).toBe(3);

        wasm.save_font_as_glyphs.mockClear();
        await serializeFontForSourceSave('/Font.glyphs', json);
        const asRead = JSON.parse(wasm.save_font_as_glyphs.mock.calls[0][0]);
        expect(asRead.format_specific[KEY]).toBeUndefined();
    });
});

describe('saves that meet other changes', () => {
    let originalOpenedFonts;
    let originalCurrentFontId;
    let showProceedDialog;

    beforeEach(() => {
        originalOpenedFonts = fontManager.openedFonts;
        originalCurrentFontId = fontManager.currentFontId;
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
        showProceedDialog = jest
            .spyOn(confirmDialog, 'showProceedDialog')
            .mockResolvedValue(true);
    });

    afterEach(() => {
        showProceedDialog.mockRestore();
        window.patchSyncEngine?.destroy();
        window.patchSyncEngine = undefined;
        fontManager.openedFonts = originalOpenedFonts;
        fontManager.currentFontId = originalCurrentFontId;
    });

    const openPackage = () =>
        openFolderSource('YanoneKaffeesatz.glyphspackage', 'glyphspackage');

    const textOf = (files, file) => new TextDecoder().decode(files.get(file));

    /** Run `action` once, right after the next file is written. */
    function onceAfterWrite(adapter, action) {
        const { writeFile } = adapter;
        adapter.writeFile = async (file, content) => {
            await writeFile(file, content);
            adapter.writeFile = writeFile;
            await action();
        };
    }

    /** A small single-file font on a disk plugin with a file handle. */
    async function openSingleFile() {
        const { font: source } = await openPackage();
        const file = '/fonts/Test.babelfont';
        const text = source.babelfontJson;
        const files = new Map([[file, new TextEncoder().encode(text)]]);
        const disk = memoryDisk(files);
        const written = [];
        const fileHandle = {
            queryPermission: async () => 'granted',
            getFile: async () => ({
                arrayBuffer: async () => files.get(file).slice().buffer
            }),
            createWritable: async () => ({
                write: async (content) => {
                    const bytes =
                        typeof content === 'string'
                            ? new TextEncoder().encode(content)
                            : content;
                    files.set(file, bytes);
                    written.push(bytes);
                },
                close: jest.fn(async () => {})
            })
        };
        await fontManager.loadFont(text, file, disk.plugin, fileHandle);
        const font = fontManager.currentFont;
        font.fileHandle = fileHandle;
        font.sourceFileHash = hashBytes(files.get(file));
        return { font, files, file, written, fileHandle, ...disk };
    }

    const savedWidth = (files, file, name) =>
        JSON.parse(textOf(files, file)).glyphs.find((g) => g.name === name)
            .layers[0].width;

    test('PM-14: an edit made while a folder save writes stays unsaved', async () => {
        const { font, files, root, plugin } = await openPackage();
        editWidth(font, 'A', 10);
        let width;
        onceAfterWrite(plugin.getAdapter(), () => {
            width = editWidth(font, 'B', 33);
        });

        await font.save();
        expect(font.documentState.isUnsaved).toBe(true);

        await font.save();
        expect(font.documentState.isUnsaved).toBe(false);
        expect(textOf(files, `${root}/glyphs/B_.glyph`)).toContain(
            `width = ${width};`
        );
    });

    test('PM-14: a failed folder save still knows what to write', async () => {
        const { font, files, root, plugin, writes } = await openPackage();
        const widthA = editWidth(font, 'A', 10);
        const adapter = plugin.getAdapter();
        const { writeFile } = adapter;
        adapter.writeFile = async () => {
            adapter.writeFile = writeFile;
            editWidth(font, 'B', 5);
            throw new Error('disk full');
        };
        await expect(font.save()).rejects.toThrow('disk full');
        expect(font.documentState.isUnsaved).toBe(true);

        await font.save();
        expect(writes.sort()).toEqual([
            `${root}/glyphs/A_.glyph`,
            `${root}/glyphs/B_.glyph`
        ]);
        expect(textOf(files, `${root}/glyphs/A_.glyph`)).toContain(
            `width = ${widthA};`
        );
    });

    test('PM-14: an edit made while a single file is written stays unsaved', async () => {
        const { font, files, file, plugin } = await openSingleFile();
        editWidth(font, 'A', 10);
        let width;
        plugin.afterSave.mockImplementationOnce(async () => {
            width = editWidth(font, 'B', 33);
        });
        await font.save();
        expect(font.documentState.isUnsaved).toBe(true);
        // The hash is of what was written, not of the newer font.
        expect(font.sourceFileHash).toBe(hashBytes(files.get(file)));

        await font.save();
        expect(font.documentState.isUnsaved).toBe(false);
        expect(savedWidth(files, file, 'B')).toBe(width);
    });

    test('PM-14: saves of one font run one after the other', async () => {
        const { font, files, file, written, fileHandle } =
            await openSingleFile();
        editWidth(font, 'A', 10);
        let finishFirst;
        const { createWritable } = fileHandle;
        let calls = 0;
        fileHandle.createWritable = async () => {
            calls += 1;
            const writable = await createWritable();
            if (calls > 1) return writable;
            return {
                ...writable,
                write: async (content) => {
                    await new Promise((resolve) => (finishFirst = resolve));
                    await writable.write(content);
                }
            };
        };
        const first = font.save();
        while (!finishFirst) await new Promise((r) => setTimeout(r, 5));
        const width = editWidth(font, 'A', 5);
        const second = font.save();
        await new Promise((r) => setTimeout(r, 50));
        finishFirst();
        await Promise.all([first, second]);

        expect(written).toHaveLength(2);
        expect(savedWidth(files, file, 'A')).toBe(width);
        expect(font.documentState.isUnsaved).toBe(false);
    });

    test('PM-14: Save As keeps an edit made while it writes', async () => {
        const { saveCurrentFontAs } = require('../js/font-files');
        const { font, plugin } = await openSingleFile();
        const target = {
            ...plugin,
            getId: () => 'memory',
            afterSave: jest.fn(async () => {
                editWidth(font, 'B', 33);
            })
        };
        const { fontManager: previousManager } = window;
        window.fontManager = fontManager;
        try {
            await saveCurrentFontAs(target, '/Copy.babelfont', {
                exists: false
            });
        } finally {
            window.fontManager = previousManager;
        }
        expect(font.path).toBe('/Copy.babelfont');
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test('PM-14: an edit made while a reload settles stays unsaved', async () => {
        const { font, files, file } = await openSingleFile();
        const bridge = new ChangeBridge('save-meets-reload');
        bridge.initFromJson(font.babelfontData);
        window.patchSyncEngine = bridge;
        files.set(
            file,
            new TextEncoder().encode(
                textOf(files, file).replace(/"upm": ?1000/, '"upm":2000')
            )
        );
        const settle = jest
            .spyOn(fontManager, 'awaitWorkerCacheUpdate')
            .mockImplementation(async () => {
                editWidth(font, 'B', 33);
            });
        const compile = jest
            .spyOn(fontManager, 'compileEditingFont')
            .mockResolvedValue(undefined);
        try {
            expect(await fontManager.reloadCurrentFontFromSource()).toBe(true);
            expect(settle).toHaveBeenCalled();
            expect(font.documentState.isUnsaved).toBe(true);
            expect(font.documentState.changes.isGlyphDirty('B')).toBe(true);
        } finally {
            settle.mockRestore();
            compile.mockRestore();
        }
    });

    describe('PM-19: a reload that meets an edit', () => {
        let compile;
        let cacheUpdate;

        beforeEach(() => {
            compile = jest
                .spyOn(fontManager, 'compileEditingFont')
                .mockResolvedValue(undefined);
            cacheUpdate = jest
                .spyOn(fontManager, 'awaitWorkerCacheUpdate')
                .mockResolvedValue(undefined);
        });

        afterEach(() => {
            compile.mockRestore();
            cacheUpdate.mockRestore();
        });

        const STAMP = {
            compileChangeSource: 'sidebearing-drag',
            compileEditType: 'sidebearing'
        };

        /** `editWidth`, recorded by the engine as an edit in the editor is. */
        function recordedEdit(font, name) {
            const { id, width } = font.babelfontData.glyphs.find(
                (g) => g.name === name
            ).layers[0];
            const edited = editWidth(font, name, 10);
            const bridge = window.patchSyncEngine;
            bridge.beginTransaction('Width', null, STAMP);
            bridge.recordChange(
                ['glyphs', name, 'layers', id],
                'width',
                width,
                edited
            );
            bridge.endTransaction();
            return edited;
        }

        /** A single-file font on a bridge, whose file now has 2000 units. */
        async function openChangedFile() {
            const opened = await openSingleFile();
            const { font, files, file } = opened;
            const bridge = new ChangeBridge('reload-meets-edit');
            bridge.initFromJson(font.babelfontData);
            font.babelfontData = bridge.getDocView();
            window.patchSyncEngine = bridge;
            files.set(
                file,
                new TextEncoder().encode(
                    textOf(files, file).replace(/"upm": ?1000/, '"upm":2000')
                )
            );
            return { ...opened, bridge };
        }

        const upm = () => window.patchSyncEngine.getFontJsonSnapshot().upm;

        async function until(condition) {
            for (let i = 0; i < 100 && !condition(); i++)
                await new Promise((resolve) => setTimeout(resolve, 50));
        }

        /** Run `action` while the changed source is being read. */
        function whileReading(action) {
            const read = fontManager.loadBabelfontJsonFromSource;
            jest.spyOn(
                fontManager,
                'loadBabelfontJsonFromSource'
            ).mockImplementationOnce(async (...args) => {
                const json = await read.apply(fontManager, args);
                action();
                return json;
            });
        }

        afterEach(() => {
            fontManager.loadBabelfontJsonFromSource.mockRestore?.();
        });

        test('runs once the edit is committed, not while it is open', async () => {
            const { file, bridge } = await openChangedFile();
            const read = jest.spyOn(fontManager, 'loadBabelfontJsonFromSource');
            bridge.beginTransaction('Drag', null, STAMP);
            await fontManager.handleExternalSourceChanges([file]);
            await new Promise((resolve) => setTimeout(resolve, 700));
            expect(upm()).toBe(1000);
            // The source is not read again and again during a long drag.
            expect(read).toHaveBeenCalledTimes(1);

            bridge.endTransaction();
            await until(() => upm() === 2000);
            expect(upm()).toBe(2000);
        });

        test('PM-30: waits for a drag that has no transaction yet', async () => {
            const { file } = await openChangedFile();
            const read = jest.spyOn(fontManager, 'loadBabelfontJsonFromSource');
            const { glyphCanvas } = window;
            const outlineEditor = { draggingSomething: true };
            window.glyphCanvas = { ...glyphCanvas, outlineEditor };
            try {
                await fontManager.handleExternalSourceChanges([file]);
                await new Promise((resolve) => setTimeout(resolve, 700));
                expect(upm()).toBe(1000);
                expect(read).toHaveBeenCalledTimes(1);

                outlineEditor.draggingSomething = false;
                await until(() => upm() === 2000);
                expect(upm()).toBe(2000);
            } finally {
                window.glyphCanvas = glyphCanvas;
            }
        });

        test('PM-30: a changed glyph file waits for a drag, too', async () => {
            const { font, files, root } = await openFolderSource(
                'YanoneKaffeesatz-Bold.ufo',
                'ufo'
            );
            const bridge = new ChangeBridge('drag-meets-glif');
            bridge.initFromJson(font.babelfontData);
            font.babelfontData = bridge.getDocView();
            window.patchSyncEngine = bridge;
            const file = `${root}/glyphs/A_.glif`;
            files.set(
                file,
                new TextEncoder().encode(
                    new TextDecoder()
                        .decode(files.get(file))
                        .replace('width="437"', 'width="555"')
                )
            );
            const width = () =>
                bridge.getDocView().glyphs.find((glyph) => glyph.name === 'A')
                    .layers[0].width;
            const { glyphCanvas } = window;
            const outlineEditor = { draggingSomething: true };
            window.glyphCanvas = { ...glyphCanvas, outlineEditor };
            try {
                await fontManager.handleExternalSourceChanges([file]);
                expect(width()).toBe(437);
                outlineEditor.draggingSomething = false;
                await until(() => width() === 555);
                expect(width()).toBe(555);
            } finally {
                window.glyphCanvas = glyphCanvas;
            }
        });

        test.each([
            ['keeps the edit', false],
            ['takes the disk version', true]
        ])('asks about the edit first: %s', async (_name, takeDisk) => {
            const { font, file, written } = await openChangedFile();
            showProceedDialog.mockResolvedValue(takeDisk);
            let edited;
            whileReading(() => (edited = recordedEdit(font, 'A')));
            await fontManager.handleExternalSourceChanges([file]);
            expect(showProceedDialog).not.toHaveBeenCalled();
            expect(upm()).toBe(1000);
            expect(font.documentState.isUnsaved).toBe(true);

            await until(() => showProceedDialog.mock.calls.length > 0);
            await until(() => fontManager.externalReloadState.kind === 'idle');
            expect(showProceedDialog).toHaveBeenCalledTimes(1);
            expect(upm()).toBe(takeDisk ? 2000 : 1000);
            expect(font.documentState.isUnsaved).toBe(!takeDisk);
            if (!takeDisk) {
                await font.save();
                expect(showProceedDialog).toHaveBeenCalledTimes(1);
                expect(written).toHaveLength(1);
                expect(
                    font.babelfontData.glyphs.find((g) => g.name === 'A')
                        .layers[0].width
                ).toBe(edited);
            }
        });

        test('a changed glyph file does not replace an edit made while it loads', async () => {
            const { font, files, root } = await openPackage();
            const bridge = new ChangeBridge('glyph-reload-meets-edit');
            bridge.initFromJson(font.babelfontData);
            font.babelfontData = bridge.getDocView();
            window.patchSyncEngine = bridge;
            const file = `${root}/glyphs/A_.glyph`;
            files.set(
                file,
                new TextEncoder().encode(
                    textOf(files, file).replace(
                        /width = (\d+);/,
                        (_m, w) => `width = ${+w + 7};`
                    )
                )
            );
            showProceedDialog.mockResolvedValue(false);
            let edited;
            const hydrate = jest
                .spyOn(fontManager, 'ensureLocalGlyphsHydrated')
                .mockImplementationOnce(async () => {
                    edited = recordedEdit(font, 'A');
                });
            try {
                await fontManager.handleExternalSourceChanges([file]);
                await until(() => showProceedDialog.mock.calls.length > 0);
                await until(
                    () => fontManager.externalReloadState.kind === 'idle'
                );
            } finally {
                hydrate.mockRestore();
            }
            expect(
                font.babelfontData.glyphs.find((g) => g.name === 'A').layers[0]
                    .width
            ).toBe(edited);
            expect(showProceedDialog).toHaveBeenCalledTimes(1);
            expect(font.documentState.changes.isGlyphDirty('A')).toBe(true);
        });
    });

    test('PM-16: a failed deletion does not block the next saves', async () => {
        const { font, files, root, plugin } = await openPackage();
        for (const name of ['zz1', 'zz2']) {
            font.folderSource.record(`glyphs/${name}.glyph`, 'x');
            files.set(`${root}/glyphs/${name}.glyph`, new Uint8Array([1]));
        }
        let fail = true;
        plugin.getAdapter().deleteItem = async (file) => {
            if (!files.has(file))
                throw new DOMException('gone', 'NotFoundError');
            if (file.endsWith('zz2.glyph') && fail) throw new Error('busy');
            files.delete(file);
        };
        font.documentState.changes.requireFullSave();
        font.markDirty();
        await expect(font.save()).rejects.toThrow('busy');
        expect(font.folderSource.has('glyphs/zz1.glyph')).toBe(false);

        fail = false;
        // Somebody else removes the other one first.
        files.delete(`${root}/glyphs/zz2.glyph`);
        await font.save();
        expect(font.documentState.isUnsaved).toBe(false);
        expect(font.folderSource.has('glyphs/zz2.glyph')).toBe(false);
    });

    test('PM-16: a failed write leaves no self-write mark behind', async () => {
        const {
            hasManagedFileInternalWrite
        } = require('../js/managed-file-events');
        const { font, root, plugin } = await openPackage();
        editWidth(font, 'A', 10);
        plugin.getAdapter().writeFile = async () => {
            throw new Error('disk full');
        };
        await expect(font.save()).rejects.toThrow('disk full');
        expect(
            hasManagedFileInternalWrite('disk', `${root}/glyphs/A_.glyph`)
        ).toBe(false);
    });

    test('PM-16: files staged for a commit that failed are written again', async () => {
        const { font, plugin, writes, root } = await openPackage();
        const adapter = plugin.getAdapter();
        adapter.discardPending = jest.fn();
        editWidth(font, 'A', 10);
        plugin.afterSave.mockRejectedValueOnce(new Error('offline'));
        await expect(font.save()).rejects.toThrow('offline');
        expect(adapter.discardPending).toHaveBeenCalledTimes(1);

        await font.save();
        expect(writes).toEqual([
            `${root}/glyphs/A_.glyph`,
            `${root}/glyphs/A_.glyph`
        ]);
    });

    test('PM-18: “Keep mine” still takes the changes to other glyphs', async () => {
        const { font, files, root } = await openPackage();
        const bridge = new ChangeBridge('keep-mine');
        bridge.initFromJson(font.babelfontData);
        window.patchSyncEngine = bridge;
        const widthOf = (name) =>
            font.babelfontData.glyphs.find((g) => g.name === name).layers[0]
                .width;
        const localWidth = editWidth(font, 'A', 10);
        const before = widthOf('B');
        const changed = ['A_', 'B_'].map((n) => `${root}/glyphs/${n}.glyph`);
        for (const file of changed) {
            files.set(
                file,
                new TextEncoder().encode(
                    textOf(files, file).replace(
                        /width = (\d+);/,
                        (_m, w) => `width = ${+w + 7};`
                    )
                )
            );
        }
        showProceedDialog.mockResolvedValue(false);
        await fontManager.handleExternalSourceChanges(changed);

        expect(widthOf('A')).toBe(localWidth);
        expect(widthOf('B')).toBe(before + 7);
        expect(font.documentState.changes.isGlyphDirty('A')).toBe(true);
        expect(font.documentState.changes.isGlyphDirty('B')).toBe(false);
        expect(font.documentState.isUnsaved).toBe(true);
    });

    test('PM-19: a save asks before it overwrites a file changed elsewhere', async () => {
        const { font, files, file, written } = await openSingleFile();
        editWidth(font, 'A', 10);
        const theirs = new TextEncoder().encode('changed elsewhere');
        files.set(file, theirs);

        showProceedDialog.mockResolvedValue(false);
        await expect(font.save()).rejects.toMatchObject({ name: 'AbortError' });
        expect(files.get(file)).toBe(theirs);
        expect(font.documentState.isUnsaved).toBe(true);

        showProceedDialog.mockResolvedValue(true);
        await font.save();
        expect(written).toHaveLength(1);
        expect(font.documentState.isUnsaved).toBe(false);

        // Counterpunch’s own file raises no question.
        showProceedDialog.mockClear();
        editWidth(font, 'A', 10);
        await font.save();
        expect(showProceedDialog).not.toHaveBeenCalled();
    });

    test('PM-19: a folder save asks before it overwrites a glyph file changed elsewhere', async () => {
        const { font, files, root, writes } = await openPackage();
        editWidth(font, 'A', 10);
        const file = `${root}/glyphs/A_.glyph`;
        files.set(file, new TextEncoder().encode('changed elsewhere'));
        showProceedDialog.mockResolvedValue(false);
        await expect(font.save()).rejects.toMatchObject({ name: 'AbortError' });
        expect(writes).toEqual([]);

        showProceedDialog.mockResolvedValue(true);
        await font.save();
        expect(writes).toEqual([file]);
    });

    test('PM-19: “Keep my changes” is not asked again by the save', async () => {
        const { font, files, file, written } = await openSingleFile();
        editWidth(font, 'A', 10);
        files.set(file, new TextEncoder().encode('changed elsewhere'));
        showProceedDialog.mockResolvedValue(false);
        await fontManager.handleExternalSourceChanges([file]);
        expect(showProceedDialog).toHaveBeenCalledTimes(1);
        await font.save();
        expect(showProceedDialog).toHaveBeenCalledTimes(1);
        expect(written).toHaveLength(1);
    });

    test('CW-36: “Keep my changes” keeps a new glyph file nobody lists', async () => {
        const { font, files, root, deletions } = await openPackage();
        editWidth(font, 'A', 10);
        const orphan = `${root}/glyphs/orphan.glyph`;
        const content = new TextEncoder().encode('{ glyphname = orphan; }');
        files.set(orphan, content);
        showProceedDialog.mockResolvedValue(false);
        await fontManager.handleExternalSourceChanges([orphan]);
        expect(showProceedDialog).toHaveBeenCalledTimes(1);
        await font.save();
        expect(deletions).toEqual([]);
        expect(files.get(orphan)).toBe(content);

        // Once a save writes the file, it is a glyph of the font.
        const state = font.folderSource;
        expect(state.managedPaths()).not.toContain('glyphs/orphan.glyph');
        state.record('glyphs/orphan.glyph', '{ glyphname = orphan; }');
        expect(state.managedPaths()).toContain('glyphs/orphan.glyph');
    });
});
