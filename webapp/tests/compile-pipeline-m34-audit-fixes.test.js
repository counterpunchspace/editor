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

    test('M34.7b & M34.8c: fontc-worker openFontSparse delegates to handleOpenFontMessage which resets Rust Y.Doc up front and uses postTypedWorkerError', () => {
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

        const resetIdx = helperBlock.indexOf('reset_ydoc_set();');
        const prepareIdx = helperBlock.indexOf('prepareOpenFontWasmInput(');
        expect(resetIdx).toBeGreaterThan(-1);
        expect(prepareIdx).toBeGreaterThan(resetIdx);
        expect(helperBlock).toContain(
            'postTypedWorkerError(id, config.messageType, e)'
        );

        const sparseStart = workerSrc.indexOf('openFontSparse: (ctx) =>');
        const sparseEnd = workerSrc.indexOf(
            'getGlyphsJsonBatch: (ctx) =>',
            sparseStart
        );
        expect(sparseStart).toBeGreaterThan(-1);
        expect(sparseEnd).toBeGreaterThan(sparseStart);
        const sparseBlock = workerSrc.slice(sparseStart, sparseEnd);
        expect(sparseBlock).toContain('handleOpenFontMessage(');
        expect(sparseBlock).toContain("messageType: 'openFontSparse'");
        expect(sparseBlock).toContain('wasmOpen: open_font_file_sparse');
        expect(sparseBlock).toContain("resultField: 'envelopeJson'");

        const batchStart = workerSrc.indexOf('getGlyphsJsonBatch: (ctx) =>');
        const batchEnd = workerSrc.indexOf(
            'getGlyphOutlines: (ctx) =>',
            batchStart
        );
        expect(batchStart).toBeGreaterThan(-1);
        expect(batchEnd).toBeGreaterThan(batchStart);
        expect(workerSrc.slice(batchStart, batchEnd)).toContain(
            "errorMode: 'typed'"
        );

        const sourceOpStart = workerSrc.indexOf('sourceWasmOp: (ctx) =>');
        expect(sourceOpStart).toBeGreaterThan(-1);
        expect(workerSrc.slice(sourceOpStart, sourceOpStart + 400)).toContain(
            "errorMode: 'typed'"
        );
        expect(workerSrc).toContain(
            'postTypedWorkerError(\n                data.id,\n                messageType,\n                error,'
        );
    });
});
