/**
 * Mega-Round 34 compile-pipeline & worker audit regression tests.
 */

const fs = require('fs');
const path = require('path');

describe('Mega-Round 34 compile-pipeline audit fixes', () => {
    test('M34.7a: FontCompilation.sendMessage does not mutate caller payload when attaching featureOverlay', async () => {
        const { FontCompilation } = require('../js/font-compilation');
        const fc = new FontCompilation({ connectInterpolation: false });
        const posted = [];
        fc.worker = {
            postMessage(msg) {
                posted.push(msg);
                fc.handleWorkerMessage({
                    data: {
                        id: msg.id,
                        type: 'compiled',
                        result: new Uint8Array([1, 2])
                    }
                });
            }
        };

        const compilePayload = { type: 'compileCached', options: {} };
        fc.setCompileFeatureOverlay('feature mkmk { pos a 10; } mkmk;');
        await fc.sendMessage(compilePayload);
        expect('featureOverlay' in compilePayload).toBe(false);
        expect(posted[0].featureOverlay).toBe(
            'feature mkmk { pos a 10; } mkmk;'
        );

        fc.setCompileFeatureOverlay('');
        await fc.sendMessage(compilePayload);
        expect(posted[1].featureOverlay).toBe('');

        const fusedPayload = {
            type: 'previewOverlayAndCompile',
            overlayLayers: { layerUpdates: [] },
            compileRequest: { babelfontJson: '__incremental_drawing__' }
        };
        fc.setCompileFeatureOverlay('feature mkmk { pos b 20; } mkmk;');
        await fc.sendMessage(fusedPayload);
        expect('featureOverlay' in fusedPayload.compileRequest).toBe(false);
        expect(posted[2].compileRequest.featureOverlay).toBe(
            'feature mkmk { pos b 20; } mkmk;'
        );

        fc.setCompileFeatureOverlay('');
        await fc.sendMessage(fusedPayload);
        expect(posted[3].compileRequest.featureOverlay).toBe('');
    });

    test('M34.7b & M34.8c: fontc-worker openFontSparse delegates to handleOpenFontMessage which defers Rust Y.Doc reset until after wasmOpen (CW-255) and uses postTypedWorkerError', () => {
        const workerSrc = fs.readFileSync(
            path.join(__dirname, '../js/fontc-worker.ts'),
            'utf8'
        );
        const helperStart = workerSrc.indexOf(
            'function handleOpenFontMessage('
        );
        const helperEnd = workerSrc.indexOf(
            'function handleDebugFontQuery(',
            helperStart
        );
        expect(helperStart).toBeGreaterThan(-1);
        expect(helperEnd).toBeGreaterThan(helperStart);
        const helperBlock = workerSrc.slice(helperStart, helperEnd);

        const prepareIdx = helperBlock.indexOf('prepareOpenFontWasmInput(');
        const wasmOpenIdx = helperBlock.indexOf('config.wasmOpen(');
        const resetIdx = helperBlock.indexOf('reset_ydoc_set();');
        expect(prepareIdx).toBeGreaterThan(-1);
        expect(wasmOpenIdx).toBeGreaterThan(prepareIdx);
        expect(resetIdx).toBeGreaterThan(wasmOpenIdx);
        expect(helperBlock).toContain(
            'postTypedWorkerError(id, config.messageType, e)'
        );

        const sparseStart = workerSrc.indexOf('openFontSparse: (ctx) =>');
        const sparseEnd = workerSrc.indexOf(
            'getGlyphsJsonBatch: typedWorkerHandler(',
            sparseStart
        );
        expect(sparseStart).toBeGreaterThan(-1);
        expect(sparseEnd).toBeGreaterThan(sparseStart);
        const sparseBlock = workerSrc.slice(sparseStart, sparseEnd);
        expect(sparseBlock).toContain('handleOpenFontMessage(');
        expect(sparseBlock).toContain("messageType: 'openFontSparse'");
        expect(sparseBlock).toContain('wasmOpen: open_font_file_sparse');
        expect(sparseBlock).toContain("resultField: 'envelopeJson'");

        expect(workerSrc).toContain(
            "getGlyphsJsonBatch: typedWorkerHandler(\n        'getGlyphsJsonBatch',"
        );
        expect(workerSrc).toContain(
            "sourceWasmOp: typedWorkerHandler(\n        'sourceWasmOp',"
        );
        const typedHelperStart = workerSrc.indexOf(
            'function typedWorkerHandler('
        );
        expect(typedHelperStart).toBeGreaterThan(-1);
        expect(
            workerSrc.slice(typedHelperStart, typedHelperStart + 600)
        ).toContain("errorMode: 'typed'");
        expect(workerSrc).toContain(
            'postTypedWorkerError(\n                data.id,\n                messageType,\n                error,'
        );
    });
});
