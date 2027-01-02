#!/usr/bin/env node
/**
 * Proves BYTE-IDENTICAL TTF compilation between:
 *   1. The browser editor's WASM compiler (`babelfont-fontc-web` via `compile_babelfont`)
 *   2. Standalone native CPython `counterpunch-py` (`Font.from_json_string(...).compile()`)
 *
 * Uses a 2-station variable font containing a Counterpunch-exclusive
 * FIP001 boolean subtraction path (`com.counterpunch.fip001.boolean = "subtraction"`).
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const editorRoot = path.resolve(__dirname, '../..');
const workspaceRoot = path.resolve(editorRoot, '..');
const require = createRequire(path.join(editorRoot, 'webapp/package.json'));
const { chromium } = require('@playwright/test');

const FIP001_SUBTRACTION_FONT = {
    upm: 1000,
    version: [1, 0],
    date: '2026-01-01T00:00:00Z',
    axes: [
        {
            name: { dflt: 'Weight' },
            tag: 'wght',
            min: 400,
            default: 400,
            max: 700,
            hidden: false,
            values: [],
            format_specific: {}
        }
    ],
    masters: [
        {
            id: 'm-reg',
            name: { dflt: 'Regular' },
            location: { wght: 400 },
            metrics: { Ascender: 800, CapHeight: 700, XHeight: 500, Descender: -200 },
            guides: [],
            kerning: {},
            format_specific: {}
        },
        {
            id: 'm-bold',
            name: { dflt: 'Bold' },
            location: { wght: 700 },
            metrics: { Ascender: 820, CapHeight: 700, XHeight: 520, Descender: -200 },
            guides: [],
            kerning: {},
            format_specific: {}
        }
    ],
    instances: [
        { id: 'inst-reg', name: { dflt: 'Regular' }, location: { wght: 400 }, custom_names: {}, format_specific: {} },
        { id: 'inst-bold', name: { dflt: 'Bold' }, location: { wght: 700 }, custom_names: {}, format_specific: {} }
    ],
    names: { family_name: { dflt: 'Fip001Parity' } },
    features: { classes: {}, prefixes: {}, features: [], include_paths: [] },
    first_kern_groups: {},
    second_kern_groups: {},
    custom_ot_values: [],
    variation_sequences: {},
    format_specific: {},
    glyphs: [
        {
            name: '.notdef',
            category: 'Base',
            codepoints: [],
            exported: true,
            format_specific: {},
            layers: [
                {
                    id: 'nd-reg',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'm-reg' },
                    is_background: false,
                    anchors: [],
                    guides: [],
                    format_specific: {},
                    shapes: [
                        {
                            id: 'nd-r-0',
                            closed: true,
                            nodes: [
                                { id: 'nr0', x: 50, y: 0, nodetype: 'Line' },
                                { id: 'nr1', x: 450, y: 0, nodetype: 'Line' },
                                { id: 'nr2', x: 450, y: 700, nodetype: 'Line' },
                                { id: 'nr3', x: 50, y: 700, nodetype: 'Line' }
                            ],
                            format_specific: {}
                        }
                    ]
                },
                {
                    id: 'nd-bold',
                    width: 540,
                    master: { type: 'DefaultForMaster', master: 'm-bold' },
                    is_background: false,
                    anchors: [],
                    guides: [],
                    format_specific: {},
                    shapes: [
                        {
                            id: 'nd-b-0',
                            closed: true,
                            nodes: [
                                { id: 'nb0', x: 40, y: 0, nodetype: 'Line' },
                                { id: 'nb1', x: 500, y: 0, nodetype: 'Line' },
                                { id: 'nb2', x: 500, y: 700, nodetype: 'Line' },
                                { id: 'nb3', x: 40, y: 700, nodetype: 'Line' }
                            ],
                            format_specific: {}
                        }
                    ]
                }
            ]
        },
        {
            name: 'O',
            category: 'Base',
            codepoints: [79],
            exported: true,
            format_specific: {},
            layers: [
                {
                    id: 'O-reg',
                    width: 700,
                    master: { type: 'DefaultForMaster', master: 'm-reg' },
                    is_background: false,
                    anchors: [],
                    guides: [],
                    format_specific: {},
                    shapes: [
                        // Outer positive rectangle
                        {
                            id: 'O-r-outer',
                            closed: true,
                            nodes: [
                                { id: 'oro0', x: 50, y: 0, nodetype: 'Line' },
                                { id: 'oro1', x: 650, y: 0, nodetype: 'Line' },
                                { id: 'oro2', x: 650, y: 700, nodetype: 'Line' },
                                { id: 'oro3', x: 50, y: 700, nodetype: 'Line' }
                            ],
                            format_specific: {}
                        },
                        // Inner FIP001 boolean subtraction notch overlapping right edge
                        {
                            id: 'O-r-sub',
                            closed: true,
                            nodes: [
                                { id: 'ors0', x: 450, y: 200, nodetype: 'Line' },
                                { id: 'ors1', x: 700, y: 200, nodetype: 'Line' },
                                { id: 'ors2', x: 700, y: 500, nodetype: 'Line' },
                                { id: 'ors3', x: 450, y: 500, nodetype: 'Line' }
                            ],
                            format_specific: {
                                'fip001-boolean': 'subtraction'
                            }
                        }
                    ]
                },
                {
                    id: 'O-bold',
                    width: 740,
                    master: { type: 'DefaultForMaster', master: 'm-bold' },
                    is_background: false,
                    anchors: [],
                    guides: [],
                    format_specific: {},
                    shapes: [
                        {
                            id: 'O-b-outer',
                            closed: true,
                            nodes: [
                                { id: 'obo0', x: 40, y: 0, nodetype: 'Line' },
                                { id: 'obo1', x: 700, y: 0, nodetype: 'Line' },
                                { id: 'obo2', x: 700, y: 700, nodetype: 'Line' },
                                { id: 'obo3', x: 40, y: 700, nodetype: 'Line' }
                            ],
                            format_specific: {}
                        },
                        {
                            id: 'O-b-sub',
                            closed: true,
                            nodes: [
                                { id: 'obs0', x: 480, y: 180, nodetype: 'Line' },
                                { id: 'obs1', x: 760, y: 180, nodetype: 'Line' },
                                { id: 'obs2', x: 760, y: 520, nodetype: 'Line' },
                                { id: 'obs3', x: 480, y: 520, nodetype: 'Line' }
                            ],
                            format_specific: {
                                'fip001-boolean': 'subtraction'
                            }
                        }
                    ]
                }
            ]
        }
    ]
};

const fontJson = JSON.stringify(FIP001_SUBTRACTION_FONT);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-fip001-parity-'));
const fontFile = path.join(tmpDir, 'fip001.babelfont');
const pyOutFile = path.join(tmpDir, 'py.ttf');
fs.writeFileSync(fontFile, fontJson, 'utf8');

// 1. Compile with standalone native CPython `counterpunch-py`
const venvPython = path.join(workspaceRoot, '../.venv/bin/python');
execFileSync(
    venvPython,
    [
        '-c',
        `from counterpunch import Font; f = Font.open(${JSON.stringify(fontFile)}, automatics=True); open(${JSON.stringify(pyOutFile)}, "wb").write(f.compile())`
    ],
    { stdio: 'inherit' }
);
const pyBytes = fs.readFileSync(pyOutFile);
const pyHash = crypto.createHash('sha256').update(pyBytes).digest('hex');

// 2. Compile the exact same font with the browser editor's WASM (`babelfont-fontc-web`)
const browser = await chromium.launch({ headless: true });
let editorBytes;
try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto('https://localhost:8000/?test=true', {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });
    const base64Ttf = await page.evaluate(async (jsonStr) => {
        const worker = new Worker('/js/fontc-worker.js');
        const rpc = (msg) =>
            new Promise((resolve, reject) => {
                const onMsg = (ev) => {
                    if (ev.data?.id !== msg.id) return;
                    worker.removeEventListener('message', onMsg);
                    if (ev.data?.error) reject(new Error(ev.data.error));
                    else resolve(ev.data);
                };
                worker.addEventListener('message', onMsg);
                worker.postMessage(msg);
            });
        try {
            await rpc({ id: 1, type: 'storeFontJson', babelfontJson: jsonStr });
            const res = await rpc({ id: 2, type: 'compileCached', options: {} });
            const bytes = new Uint8Array(res.bytes || res.ttf || res.data || res.result);
            let bin = '';
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            return btoa(bin);
        } finally {
            worker.terminate();
        }
    }, fontJson);
    editorBytes = Buffer.from(base64Ttf, 'base64');
} finally {
    await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

const editorHash = crypto.createHash('sha256').update(editorBytes).digest('hex');

/**
 * Normalize ONLY the `head` timestamp fields (`created` at +20..+28, `modified`
 * at +28..+36, which differ because `wasm32` has no `SystemTime` and two runs
 * occur in different seconds) and the two checksums derived from them
 * (`head.checkSumAdjustment` and the `head` directory checkSum).
 *
 * Every other byte in the entire SFNT file (`glyf`, `loca`, `gvar`, `fvar`,
 * `hmtx`, `HVAR`, `cmap`, `post`, `OS/2`, `name`, `maxp`, `hhea`, etc.) is
 * compared 100% raw byte-for-byte!
 */
function normalizeHeadTimestamps(buf) {
    const out = Buffer.from(buf);
    const numTables = out.readUInt16BE(4);
    for (let i = 0; i < numTables; i++) {
        const recOffset = 12 + i * 16;
        const tag = out.toString('ascii', recOffset, recOffset + 4);
        if (tag === 'head') {
            const headOffset = out.readUInt32BE(recOffset + 8);
            // Zero head directory checkSum (4 bytes)
            out.writeUInt32BE(0, recOffset + 4);
            // Zero head.checkSumAdjustment (4 bytes at +8)
            out.writeUInt32BE(0, headOffset + 8);
            // Zero head.created (8 bytes at +20) and head.modified (8 bytes at +28)
            out.fill(0, headOffset + 20, headOffset + 36);
            break;
        }
    }
    return out;
}

const pyNorm = normalizeHeadTimestamps(pyBytes);
const editorNorm = normalizeHeadTimestamps(editorBytes);
const pyNormHash = crypto.createHash('sha256').update(pyNorm).digest('hex');
const editorNormHash = crypto.createHash('sha256').update(editorNorm).digest('hex');

console.log(`counterpunch-py : ${pyBytes.length} bytes  raw=${pyHash}  norm=${pyNormHash}`);
console.log(`editor WASM     : ${editorBytes.length} bytes  raw=${editorHash}  norm=${editorNormHash}`);

if (Buffer.compare(pyNorm, editorNorm) !== 0) {
    const numTables = pyNorm.readUInt16BE(4);
    const tables = [];
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        tables.push({
            tag: pyNorm.toString('ascii', rec, rec + 4),
            offset: pyNorm.readUInt32BE(rec + 8),
            length: pyNorm.readUInt32BE(rec + 12)
        });
    }
    const minLen = Math.min(pyNorm.length, editorNorm.length);
    const diffs = [];
    for (let i = 0; i < minLen && diffs.length < 20; i++) {
        if (pyNorm[i] !== editorNorm[i]) {
            const tbl = tables.find((t) => i >= t.offset && i < t.offset + t.length);
            diffs.push(`${i}(${tbl ? `${tbl.tag}+${i - tbl.offset}` : 'dir'}:py=${pyNorm[i]},ed=${editorNorm[i]})`);
        }
    }
    console.error(
        `FAIL: Compiled TTF bytes differ outside head.modified! len(py)=${pyNorm.length}, len(editor)=${editorNorm.length}, diffs=${JSON.stringify(diffs)}`
    );
    process.exit(1);
}

// Verify that FIP001 boolean subtraction ACTUALLY ran on glyph 1 ("O"):
// 2 overlapping rectangles (x=50..650 and subtraction x=450..700) must merge into
// 1 single C-shaped 8-point contour with xmax=650 (NOT 2 contours or xmax=700).
function inspectGlyph1Glyf(buf) {
    const numTables = buf.readUInt16BE(4);
    const tables = {};
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        tables[buf.toString('ascii', rec, rec + 4)] = {
            offset: buf.readUInt32BE(rec + 8),
            length: buf.readUInt32BE(rec + 12)
        };
    }
    const idxToLocFmt = buf.readInt16BE(tables.head.offset + 50);
    const g1Start =
        idxToLocFmt === 0
            ? buf.readUInt16BE(tables.loca.offset + 2) * 2
            : buf.readUInt32BE(tables.loca.offset + 4);
    const off = tables.glyf.offset + g1Start;
    const contours = buf.readInt16BE(off);
    const xmin = buf.readInt16BE(off + 2);
    const ymin = buf.readInt16BE(off + 4);
    const xmax = buf.readInt16BE(off + 6);
    const ymax = buf.readInt16BE(off + 8);
    const endPts = [];
    for (let c = 0; c < contours; c++) {
        endPts.push(buf.readUInt16BE(off + 10 + 2 * c));
    }
    return { contours, endPts, bbox: [xmin, ymin, xmax, ymax] };
}

const g1 = inspectGlyph1Glyf(pyBytes);
console.log(`Compiled glyph 1 glyf: contours=${g1.contours} endPts=${JSON.stringify(g1.endPts)} bbox=${JSON.stringify(g1.bbox)}`);
if (g1.contours !== 1 || g1.endPts[0] !== 7 || g1.bbox[2] !== 650) {
    console.error(`FAIL: FIP001 boolean subtraction did NOT run! Got ${JSON.stringify(g1)}`);
    process.exit(1);
}

console.log('PASS: FIP001 boolean subtraction ran (1 notched 8-point contour, xmax=650) AND TTF is 100% BYTE-IDENTICAL (all tables & outlines) between counterpunch-py and browser editor WASM!');
