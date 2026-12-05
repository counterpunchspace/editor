/**
 * Cycle 58 Compile Pipeline Audit Fixes (CM-2):
 * - CM-2: Local sparse Save As to `.glyphs` (`saveCurrentFontAs` →
 *   `saveCurrentFontAsIn`) must forward `currentFont.glyphsSaveVersion` to
 *   `serializeCachedLocalFontForSourceSave(path, currentFont.glyphsSaveVersion)`
 *   so Glyphs 3/4 format version selection is honored instead of dropped.
 */

const { OpenedFont } = require('../js/font-manager');
const { saveCurrentFontAs } = require('../js/font-files');
const { fontCompilation } = require('../js/font-compilation');

function makeSourcePluginStub(id = 'memory') {
    const writes = [];
    return {
        writes,
        getId: () => id,
        getAdapter: () => ({
            writeFile: jest.fn(async (path, content) => {
                writes.push({ path, content });
            })
        }),
        afterSave: jest.fn(async () => undefined)
    };
}

describe('Cycle 58 Compile Pipeline Audit Fixes (CM-2)', () => {
    let origFontManager;
    let origFontCompilation;
    let origWorker;
    let origSendMessage;
    let origAwaitReady;

    beforeEach(() => {
        origFontManager = window.fontManager;
        origFontCompilation = window.fontCompilation;
        origWorker = fontCompilation.worker;
        origSendMessage = fontCompilation.sendMessage;
        origAwaitReady = fontCompilation.awaitWorkerDocumentReadyForCompile;
        window.fontCompilation = fontCompilation;
    });

    afterEach(() => {
        window.fontManager = origFontManager;
        window.fontCompilation = origFontCompilation;
        fontCompilation.worker = origWorker;
        fontCompilation.sendMessage = origSendMessage;
        fontCompilation.awaitWorkerDocumentReadyForCompile = origAwaitReady;
    });

    test('CM-2: saveCurrentFontAs forwards glyphsVersion on local sparse .glyphs Save As', async () => {
        fontCompilation.worker = {};
        fontCompilation.awaitWorkerDocumentReadyForCompile = jest.fn(
            async () => undefined
        );
        fontCompilation.sendMessage = jest.fn(async () => ({
            result: '{\n.formatVersion = 4;\n}\n'
        }));

        const sourcePlugin = makeSourcePluginStub('memory');
        const targetPlugin = makeSourcePluginStub('memory');
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            '/original.glyphs',
            sourcePlugin
        );

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => true,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(targetPlugin, '/out.glyphs', {
            exists: false,
            glyphsVersion: 4
        });

        expect(fontCompilation.sendMessage).toHaveBeenCalledWith({
            type: 'sourceWasmOp',
            op: 'save_cached_font_as_glyphs_with_version',
            args: ['4']
        });
        expect(targetPlugin.writes).toEqual([
            {
                path: '/out.glyphs',
                content: '{\n.formatVersion = 4;\n}\n'
            }
        ]);
    });
});
