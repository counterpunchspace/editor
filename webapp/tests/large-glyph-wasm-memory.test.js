/**
 * WebAssembly memory never shrinks, so a glyph of megabytes must cross between
 * JavaScript and the font module without whole copies of it in the module.
 *
 * Runs in a Node process of its own, because the memory of a module that other
 * tests used says nothing.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Y = require('yjs');
const { box, glyph } = require('./helpers/canvas-with-peer');
const { fillGlyphYMap } = require('../js/change-bridge-ydoc');

jest.setTimeout(60000);

const RUNNER = `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [jsPath, wasmPath, ...statePaths] = process.argv.slice(1);
const wasm = await import(pathToFileURL(jsPath).href);
const { memory } = await wasm.default({ module_or_path: readFileSync(wasmPath) });

const id = 'glyph:id-big';
const states = statePaths.map((path) => new Uint8Array(readFileSync(path)));
const start = memory.buffer.byteLength;
const steps = {};
const reads = [];
const handle = wasm.yrs_doc_create(undefined, false);
states.forEach((state, n) => {
    const step = (name, run) => {
        const before = memory.buffer.byteLength;
        const result = run();
        steps[n + ' ' + name] = memory.buffer.byteLength - before;
        return result;
    };
    step('complete', () => wasm.yjs_assert_complete_glyph_state(state, id));
    step('no-op', () => wasm.yrs_doc_is_update_noop(handle, state));
    step('structures', () => wasm.yjs_structures_in_update_json(state));
    step('apply', () => wasm.yrs_doc_apply_update_with_integrity(handle, state, id));
    const map = wasm.yrs_doc_get_map_ref(handle, 'glyph');
    const read = step('read', () => wasm.yrs_map_from_ytype(handle, map, undefined, false, undefined));
    const encoded = step('encode', () => wasm.yrs_doc_encode_state_v1(handle));
    reads.push({ read: JSON.parse(read), encodedSame: Buffer.compare(encoded, state) === 0 });
});
process.stdout.write(JSON.stringify({ steps, reads, grew: memory.buffer.byteLength - start }));
`;

test('a large glyph is loaded, read and sent without whole copies in the module', () => {
    // The second state holds the first and as much again.
    const doc = new Y.Doc();
    const map = doc.getMap('glyph');
    const extra = Object.fromEntries(
        Array.from({ length: 1200 }, (_, i) => [
            `k${i}`,
            `${i}: é${'x'.repeat(2048)}`
        ])
    );
    const entries = Object.entries(extra);
    doc.transact(() =>
        fillGlyphYMap(
            glyph('big', 0xe000, {
                shapes: [box(0, 0, 100, 100)],
                format_specific: Object.fromEntries(entries.slice(0, 600))
            }),
            map
        )
    );
    const state = () => ({
        bytes: Y.encodeStateAsUpdate(doc),
        extra: JSON.parse(
            JSON.stringify(map.toJSON().layers.M1.format_specific)
        )
    });
    const first = state();
    doc.transact(() => {
        const specific = map.get('layers').get('M1').get('format_specific');
        for (const [key, value] of entries.slice(600)) specific.set(key, value);
    });
    const states = [first, state()];
    expect(states[1].extra).toEqual(extra);
    const size = states[1].bytes.byteLength;
    expect(size).toBeGreaterThan(2_400_000);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'large-glyph-'));
    let result;
    try {
        const files = states.map(({ bytes }, n) => {
            const file = path.join(dir, `${n}.bin`);
            fs.writeFileSync(file, bytes);
            return file;
        });
        const dist = path.join(__dirname, '../wasm-dist');
        result = JSON.parse(
            execFileSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    RUNNER,
                    path.join(dist, 'babelfont_fontc_web.js'),
                    path.join(dist, 'babelfont_fontc_web_bg.wasm'),
                    ...files
                ],
                { encoding: 'utf8', maxBuffer: 1 << 24 }
            )
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    result.reads.forEach(({ read, encodedSame }, n) => {
        expect(read.layers[0].format_specific).toEqual(states[n].extra);
        expect(encodedSame).toBe(true);
    });
    // The document itself, and a little to read and write it with.
    const allowed = 1.5 * size;
    if (result.grew > allowed) console.error(size, result.grew, result.steps);
    expect(result.grew).toBeLessThan(allowed);
});
